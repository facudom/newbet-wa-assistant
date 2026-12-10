// Durable Object ChatSession: uno por chat (seudónimo HMAC). Agrupa los mensajes y los clasifica.
//
// - Cada mensaje de un tercero reinicia la ventana (BATCH_WINDOW_SECONDS, 90 s por defecto):
//   se clasifica todo junto cuando el cliente deja de escribir.
// - Tus mensajes en ese chat quedan como contexto (no disparan nada).
// - Contexto limitado: últimos CONTEXT_MAX_MESSAGES mensajes de las últimas CONTEXT_HOURS horas.
// - Filtro previo sin LLM: tandas triviales ("ok", "gracias", emojis) no se clasifican, y un chat
//   marcado como personal no se vuelve a clasificar por PERSONAL_COOLDOWN_HOURS salvo que hable de viajes.
// - Si la tanda es personal, se borra el texto guardado de ese chat.
// - Límite diario de clasificaciones (CLASSIFIER_DAILY_LIMIT).

import { DurableObject } from "cloudflare:workers";
import type { InboundMessage } from "../../shared/protocol";
import { AGENCY_CATEGORIES, CLASSIFIER_MODEL, getClassifier, type ChatLine, type Classification } from "./classifier";
import { bridgeStub, canonicalChatJid, type Env } from "./env";
import { crmEnabled, registrarPedido } from "./crm";
import { phoneFromJid, requestCard, requestCode } from "./notify";
import { isTrivial, looksTravelRelated, redactPii } from "./redact";
import { quotesStub } from "./quote/runner";
import { audit } from "./util";

const CONTEXT_MAX_MESSAGES = 30;
const CONTEXT_HOURS = 72;
const PERSONAL_COOLDOWN_HOURS = 12;
const RETRY_DELAY_MS = 2 * 60_000;
const MAX_ATTEMPTS = 3;
const OPEN_REQUEST_DAYS = 14;

export interface ChatInbound {
  message: InboundMessage;
  route: "candidate" | "own_context";
  chatHash: string;
}

export type BatchOutcome =
  | { status: "empty" | "paused" | "trivial" | "personal_cooldown" | "limit" | "no_classifier" | "retry" | "failed" }
  | { status: "classified"; category: string; requestId?: number };

function describe(m: InboundMessage): string {
  if (m.kind === "audio" && m.transcribed && m.text?.trim()) return `[audio${m.forwarded ? " reenviado" : ""}, transcripción] ${m.text.trim()}`;
  const body = m.text?.trim() || `[${m.kind === "image" ? "imagen" : m.kind === "audio" ? "audio" : m.kind === "document" ? "documento" : m.kind}]`;
  const quoted = m.quotedText?.trim() ? ` (respondiendo a: "${m.quotedText.trim().slice(0, 300)}")` : "";
  return body + quoted;
}

export function todayAR(now = new Date()): string {
  return now.toLocaleDateString("en-CA", { timeZone: "America/Argentina/Buenos_Aires" });
}

export class ChatSession extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS msgs (
          id TEXT PRIMARY KEY, at INTEGER NOT NULL, from_me INTEGER NOT NULL,
          who TEXT NOT NULL, text TEXT NOT NULL, processed INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      `);
    });
  }

  private get(key: string): string | undefined {
    return this.sql.exec<{ value: string }>("SELECT value FROM state WHERE key = ?", key).toArray()[0]?.value;
  }

  private set(key: string, value: string): void {
    this.sql.exec("INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
  }

  private windowMs(): number {
    const s = Number(this.env.BATCH_WINDOW_SECONDS ?? 90);
    return (Number.isFinite(s) && s >= 5 ? Math.min(s, 3600) : 90) * 1000;
  }

  /** Recibe un mensaje (lo llama WaBridge). No llama de vuelta al puente: evita bloqueos. */
  async add(input: ChatInbound): Promise<void> {
    const m = input.message;
    this.set("chat_hash", input.chatHash);
    this.set("chat_jid", canonicalChatJid(m));
    this.set("is_group", m.isGroup ? "1" : "0");
    if (m.groupName) this.set("group_name", m.groupName);
    const phone = phoneFromJid(m.chatJid) ?? phoneFromJid(m.chatJidAlt);
    if (phone && !m.isGroup) this.set("phone", phone);
    if (!m.fromMe && !m.isGroup && m.senderName) this.set("client_name", m.senderName);

    const who = m.fromMe ? "agente" : m.isGroup ? m.senderName || "participante" : "cliente";
    this.sql.exec(
      "INSERT OR IGNORE INTO msgs (id, at, from_me, who, text, processed) VALUES (?, ?, ?, ?, ?, ?)",
      m.id,
      Math.floor(m.timestamp),
      m.fromMe ? 1 : 0,
      who,
      describe(m),
      m.fromMe ? 1 : 0,
    );
    this.prune();
    if (input.route === "candidate") {
      this.set("attempts", "0");
      await this.ctx.storage.setAlarm(Date.now() + this.windowMs());
    }
  }

  private prune(): void {
    const cutoff = Math.floor(Date.now() / 1000) - CONTEXT_HOURS * 3600;
    this.sql.exec("DELETE FROM msgs WHERE at < ? AND processed = 1", cutoff);
    this.sql.exec(
      "DELETE FROM msgs WHERE processed = 1 AND id NOT IN (SELECT id FROM msgs ORDER BY at DESC LIMIT ?)",
      CONTEXT_MAX_MESSAGES,
    );
  }

  async alarm(): Promise<void> {
    await this.processBatch();
  }

  /** Procesa la tanda pendiente. Público para pruebas y para reprocesar a mano. */
  async processBatch(): Promise<BatchOutcome> {
    const pending = this.sql
      .exec<{ id: string; at: number; who: string; text: string }>("SELECT id, at, who, text FROM msgs WHERE processed = 0 ORDER BY at")
      .toArray();
    if (!pending.length) return { status: "empty" };
    const markDone = () => this.sql.exec("UPDATE msgs SET processed = 1 WHERE processed = 0");
    const chatHash = this.get("chat_hash") ?? "";
    const bridge = bridgeStub(this.env);

    if (await bridge.isPaused()) {
      markDone();
      return { status: "paused" };
    }

    // Filtro previo sin LLM.
    if (pending.every((p) => isTrivial(p.text))) {
      markDone();
      return { status: "trivial" };
    }
    const personalUntil = Number(this.get("personal_until") ?? 0);
    if (personalUntil > Date.now() && !pending.some((p) => looksTravelRelated(p.text))) {
      this.sql.exec("DELETE FROM msgs");
      return { status: "personal_cooldown" };
    }

    const classify = getClassifier(this.env.ANTHROPIC_API_KEY);
    if (!classify) {
      markDone();
      await audit(this.env.DB, "system", "classifier_missing");
      return { status: "no_classifier" };
    }

    const day = todayAR();
    if (!(await this.reserveQuota(day))) {
      markDone();
      return { status: "limit" };
    }

    const open = await this.env.DB.prepare(
      `SELECT id, category, summary, crm_first_msg FROM requests
       WHERE chat_hash = ? AND status NOT IN ('descartado', 'cerrado')
         AND updated_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?)
       ORDER BY updated_at DESC LIMIT 1`,
    )
      .bind(chatHash, `-${OPEN_REQUEST_DAYS} days`)
      .first<{ id: number; category: string; summary: string; crm_first_msg: string | null }>();

    const pendingIds = new Set(pending.map((p) => p.id));
    const lines: ChatLine[] = this.sql
      .exec<{ id: string; at: number; who: string; text: string }>("SELECT id, at, who, text FROM msgs ORDER BY at")
      .toArray()
      .map((r) => ({ who: r.who, at: r.at, text: r.text, isNew: pendingIds.has(r.id) }));

    let result: Classification;
    let usage = { input: 0, output: 0 };
    try {
      const r = await classify({
        lines,
        isGroup: this.get("is_group") === "1",
        today: day,
        ...(open ? { openRequest: { code: requestCode(open.id), summary: open.summary, category: open.category } } : {}),
      });
      result = r.result;
      usage = { input: r.inputTokens, output: r.outputTokens };
    } catch (err) {
      const attempts = Number(this.get("attempts") ?? 0) + 1;
      this.set("attempts", String(attempts));
      const final = attempts >= MAX_ATTEMPTS;
      await audit(this.env.DB, "system", "classifier_error", { attempts, final, error: String(err).slice(0, 200) });
      if (final) {
        markDone();
        await bridge.sendToPrivateGroup({ text: `⚠️ No pude clasificar mensajes nuevos de un chat después de ${attempts} intentos. Revisá WhatsApp.` });
        return { status: "failed" };
      }
      await this.ctx.storage.setAlarm(Date.now() + RETRY_DELAY_MS);
      return { status: "retry" };
    }
    await this.env.DB.prepare("UPDATE usage_daily SET input_tokens = input_tokens + ?, output_tokens = output_tokens + ? WHERE day = ?")
      .bind(usage.input, usage.output, day)
      .run();

    let requestId: number | undefined;
    if (result.category === "personal" || result.category === "otro") {
      // No se guarda texto de conversaciones personales.
      if (result.category === "personal") {
        this.sql.exec("DELETE FROM msgs");
        this.set("personal_until", String(Date.now() + PERSONAL_COOLDOWN_HOURS * 3600_000));
        await this.suggestBlacklist(chatHash);
      } else {
        this.sql.exec("DELETE FROM msgs WHERE processed = 0");
      }
    } else if (AGENCY_CATEGORIES.has(result.category)) {
      this.set("personal_until", "0");
      requestId = await this.upsertRequest(chatHash, result, open ?? undefined, pending[0]!.id);
      markDone();
    } else {
      markDone();
    }

    await this.env.DB.prepare(
      "INSERT INTO classifications (chat_hash, category, confidence, messages, request_id, input_tokens, output_tokens) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
      .bind(chatHash, result.category, result.confidence, pending.length, requestId ?? null, usage.input, usage.output)
      .run();
    return { status: "classified", category: result.category, ...(requestId ? { requestId } : {}) };
  }

  /** Pregunta en el grupo si este chat va a la lista negra (una sola vez por chat). */
  private async suggestBlacklist(chatHash: string): Promise<void> {
    const label = [this.get("client_name") ?? "Contacto sin nombre", this.get("phone")].filter(Boolean).join(" · ");
    const inserted = await this.env.DB.prepare("INSERT OR IGNORE INTO blacklist_suggestions (chat_hash, label) VALUES (?, ?) RETURNING chat_hash")
      .bind(chatHash, label.slice(0, 120))
      .first();
    if (!inserted) return;
    const sent = await bridgeStub(this.env).sendToPrivateGroup({
      text: `🙈 Este chat parece personal: *${label}*\n¿Lo agrego a la lista negra para no revisarlo más? Respondé citando este mensaje con *sí* o *no*.`,
    });
    if (sent.ok && sent.cmdId) {
      await this.env.DB.prepare("UPDATE blacklist_suggestions SET cmd_id = ? WHERE chat_hash = ?").bind(sent.cmdId, chatHash).run();
    }
  }

  /** Conversación reciente para cotizar (sin teléfonos ni documentos). */
  async conversationForQuote(maxLines = 25): Promise<{ text: string; clientName?: string }> {
    const rows = this.sql
      .exec<{ at: number; who: string; text: string }>("SELECT at, who, text FROM msgs ORDER BY at DESC LIMIT ?", maxLines)
      .toArray()
      .reverse();
    const fmt = (s: number) =>
      new Date(s * 1000).toLocaleString("es-AR", { timeZone: "America/Argentina/Buenos_Aires", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
    const clientName = this.get("client_name");
    return {
      text: rows.map((r) => `[${fmt(r.at)}] ${r.who}: ${redactPii(r.text).slice(0, 1500)}`).join("\n"),
      ...(clientName ? { clientName } : {}),
    };
  }

  /** Datos del chat para el CRM (no se guardan en D1). */
  async crmIdentity(): Promise<{ chatJid?: string; clientName?: string; phone?: string; isGroup: boolean }> {
    const [chatJid, clientName, phone] = [this.get("chat_jid"), this.get("client_name"), this.get("phone")];
    return { ...(chatJid ? { chatJid } : {}), ...(clientName ? { clientName } : {}), ...(phone ? { phone } : {}), isGroup: this.get("is_group") === "1" };
  }

  /** Borra todo lo guardado de este chat (al pasar a la lista negra). */
  async forget(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  /** Suma una llamada al consumo del día; false si se pasó el límite (avisa una vez por día). */
  private async reserveQuota(day: string): Promise<boolean> {
    const limit = Number(this.env.CLASSIFIER_DAILY_LIMIT ?? 300) || 300;
    await this.env.DB.prepare("INSERT OR IGNORE INTO usage_daily (day) VALUES (?)").bind(day).run();
    const row = await this.env.DB.prepare("UPDATE usage_daily SET calls = calls + 1 WHERE day = ? AND calls < ? RETURNING calls")
      .bind(day, limit)
      .first<{ calls: number }>();
    if (row) return true;
    const notify = await this.env.DB.prepare("UPDATE usage_daily SET limit_notified = 1 WHERE day = ? AND limit_notified = 0 RETURNING day")
      .bind(day)
      .first();
    if (notify) {
      await audit(this.env.DB, "system", "classifier_limit", { day, limit });
      await bridgeStub(this.env).sendToPrivateGroup({
        text: `⏸️ Se alcanzó el límite diario de ${limit} clasificaciones (${CLASSIFIER_MODEL}). Los mensajes nuevos no se analizan hasta mañana.`,
      });
    }
    return false;
  }

  private async upsertRequest(
    chatHash: string,
    c: Classification,
    open: { id: number; category: string; summary: string; crm_first_msg: string | null } | undefined,
    firstPendingId: string,
  ): Promise<number> {
    const continues = open && (c.relates_to_open_request || c.category !== "pedido_nuevo");
    const data = JSON.stringify({ trip: c.trip, missing_info: c.missing_info });
    const needsHuman = c.category === "requiere_humano" ? 1 : 0;
    const client = this.get("client_name") ?? (this.get("is_group") === "1" ? (this.get("group_name") ?? "Grupo") : "Cliente");

    let id: number;
    if (continues && open) {
      id = open.id;
      await this.env.DB.prepare(
        `UPDATE requests SET data = ?, needs_human = MAX(needs_human, ?), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`,
      )
        .bind(data, needsHuman, id)
        .run();
    } else {
      const row = await this.env.DB.prepare(
        "INSERT INTO requests (chat_hash, category, client_name, summary, data, needs_human) VALUES (?, ?, ?, ?, ?, ?) RETURNING id",
      )
        .bind(chatHash, c.category, client, c.summary.slice(0, 500), data, needsHuman)
        .first<{ id: number }>();
      id = row!.id;
    }
    await audit(this.env.DB, "system", continues ? "request_update" : "request_new", { request: requestCode(id), category: c.category });

    // CRM: un pedido nuevo abre su negocio con la clave chat + primer mensaje de ese pedido; lo que
    // continúa un pedido ya cargado completa el mismo negocio (misma clave). Antes de encolar la cotización,
    // para que la referencia viaje con el pedido. Si el CRM falla, el pedido sigue igual.
    const crmKey = continues ? open?.crm_first_msg : c.category === "pedido_nuevo" ? firstPendingId : undefined;
    const chatJid = this.get("chat_jid");
    if (crmKey && chatJid && crmEnabled(this.env) && this.get("is_group") !== "1") {
      try {
        const phone = this.get("phone");
        const r = await registrarPedido(this.env, { chatJid, primerMensajeId: crmKey, clientName: this.get("client_name"), ...(phone ? { phone } : {}), c, continuation: Boolean(continues) });
        await this.env.DB.prepare(
          "UPDATE requests SET crm_first_msg = ?, crm_ref = COALESCE(?, crm_ref), crm_code = COALESCE(?, crm_code), crm_status = ?, crm_error = ? WHERE id = ?",
        )
          .bind(crmKey, r.referencia ?? null, r.codigo ?? null, r.estado, r.error ?? null, id)
          .run();
        await audit(this.env.DB, "system", "crm_pedido", { request: requestCode(id), estado: r.estado, ...(r.error ? { error: r.error } : {}) });
      } catch (err) {
        await this.env.DB.prepare("UPDATE requests SET crm_first_msg = ?, crm_status = 'error', crm_error = ? WHERE id = ?")
          .bind(crmKey, String(err).slice(0, 300), id)
          .run();
        await audit(this.env.DB, "system", "crm_pedido", { request: requestCode(id), estado: "error", error: String(err).slice(0, 200) });
      }
    }

    const phone = this.get("phone");
    const groupName = this.get("is_group") === "1" ? this.get("group_name") : undefined;
    const text = requestCard({
      code: requestCode(id),
      isUpdate: Boolean(continues),
      client,
      ...(phone ? { phone } : {}),
      ...(groupName ? { groupName } : {}),
      classification: c,
    });
    const sent = await bridgeStub(this.env).sendToPrivateGroup({ text });
    if (sent.ok && sent.cmdId) {
      await this.env.DB.prepare("INSERT OR IGNORE INTO request_notifications (cmd_id, request_id) VALUES (?, ?)").bind(sent.cmdId, id).run();
    }
    // Cotización automática de pedidos nuevos con destino y fecha (AUTO_QUOTE=1).
    if (!continues && c.category === "pedido_nuevo" && c.trip.destinations.length && c.trip.depart_date && this.env.AUTO_QUOTE === "1") {
      await quotesStub(this.env).enqueue(id);
    }
    return id;
  }
}
