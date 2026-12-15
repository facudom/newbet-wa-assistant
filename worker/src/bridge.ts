// Durable Object WaBridge: punto único de contacto con el gateway de WhatsApp.
//
// - Acepta UNA conexión del gateway (WebSocket con hibernación); si llega otra, cierra la anterior.
// - Deduplica mensajes por ID (el gateway reenvía lo no confirmado).
// - Recuerda los IDs que envió el asistente para no procesarse a sí mismo.
// - Guarda los envíos pendientes si el gateway está desconectado y los reintenta.
// - Pausa general: con la pausa activa no se procesa ni se envía nada (salvo prueba forzada).
// - El ÚNICO destino posible es PRIVATE_GROUP_JID de la configuración del Worker.

import { DurableObject } from "cloudflare:workers";
import { HEARTBEAT, HEARTBEAT_ACK, parseGatewayFrame, type GatewayStatus, type InboundMessage, type TranscribeMeta, type WorkerFrame } from "../../shared/protocol";
import { canonicalChatJid, chatStub, list, type Env } from "./env";
import { quotesStub } from "./quote/runner";
import { routeMessage, type Route } from "./routing";
import { audit, chatHash } from "./util";

const SEEN_TTL_MS = 14 * 24 * 3600_000;
const COMMAND_RETRY_MS = 60_000;
const COMMAND_EXPIRE_MS = 24 * 3600_000;
const MAX_ATTEMPTS = 5;
/** Chat ficticio para "simular" (no es un número real). */
export const SIMULATED_CHAT = "cliente-de-prueba@s.whatsapp.net";
const YES = new Set(["si", "dale", "agregalo", "agregala", "si agregalo", "si, agregalo"]);
const NO = new Set(["no", "no agregues", "dejalo"]);

export interface SendRequest {
  text?: string;
  image?: { url: string; caption?: string };
  quotedId?: string;
  /** Para pruebas: envía aunque el asistente esté en pausa. */
  force?: boolean;
}

export interface BridgeStatus {
  gatewayConnected: boolean;
  whatsapp: GatewayStatus | "unknown";
  paused: boolean;
  privateGroupConfigured: boolean;
  pendingCommands: number;
  lastSeenAt?: string;
  gatewayVersion?: string;
}

export type InboundHandler = (m: InboundMessage, route: Route, chatHash: string) => Promise<void>;

export class WaBridge extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS sent (wa_id TEXT PRIMARY KEY, cmd_id TEXT NOT NULL, at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS commands (
          cmd_id TEXT PRIMARY KEY, frame TEXT NOT NULL, status TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, last_try INTEGER
        );
        CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      `);
    });
    // Latido respondido por el runtime sin despertar al DO.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(HEARTBEAT, HEARTBEAT_ACK));
  }

  // ---------------------------------------------------------------- estado

  private getState(key: string): string | undefined {
    return this.sql.exec<{ value: string }>("SELECT value FROM state WHERE key = ?", key).toArray()[0]?.value;
  }

  private setState(key: string, value: string): void {
    this.sql.exec("INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
  }

  private gateway(): WebSocket | undefined {
    return this.ctx.getWebSockets("gateway")[0];
  }

  isPaused(): boolean {
    return this.getState("paused") === "1";
  }

  async setPaused(paused: boolean, actor: string): Promise<void> {
    this.setState("paused", paused ? "1" : "0");
    await audit(this.env.DB, actor, paused ? "pause" : "resume");
  }

  async status(): Promise<BridgeStatus> {
    const pending = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM commands WHERE status = 'pending'").one().n;
    return {
      gatewayConnected: Boolean(this.gateway()),
      whatsapp: (this.getState("wa_status") as GatewayStatus | undefined) ?? "unknown",
      paused: this.isPaused(),
      privateGroupConfigured: Boolean(this.env.PRIVATE_GROUP_JID),
      pendingCommands: pending,
      lastSeenAt: this.getState("last_seen_at"),
      gatewayVersion: this.getState("gateway_version"),
    };
  }

  /** Cuentas que pueden dar instrucciones: OWNER_JIDS o, si está vacío, la cuenta vinculada. */
  private ownerJids(): string[] {
    const configured = list(this.env.OWNER_JIDS);
    if (configured.length) return configured;
    return [this.getState("self_jid"), this.getState("self_lid")].filter((x): x is string => Boolean(x));
  }

  // ---------------------------------------------------------------- conexión del gateway

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("Se esperaba WebSocket", { status: 426 });
    for (const old of this.ctx.getWebSockets("gateway")) {
      try {
        old.close(1012, "reemplazado por una conexión nueva");
      } catch {
        /* ya cerrado */
      }
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server, ["gateway"]);
    await audit(this.env.DB, "gateway", "connect");
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    if (typeof raw !== "string") return;
    const frame = parseGatewayFrame(raw);
    if (!frame) {
      await audit(this.env.DB, "gateway", "invalid_frame");
      return;
    }
    this.setState("last_seen_at", new Date().toISOString());

    switch (frame.t) {
      case "hello":
      case "status": {
        const prev = this.getState("wa_status");
        this.setState("wa_status", frame.status);
        if (frame.selfJid) this.setState("self_jid", frame.selfJid);
        if (frame.selfLid) this.setState("self_lid", frame.selfLid);
        if (frame.t === "hello") this.setState("gateway_version", frame.gatewayVersion);
        // Solo se auditan los cambios relevantes (no cada reintento connecting/closed).
        const relevant = frame.status === "open" || frame.status === "qr" || frame.status === "logged_out" || prev === "open";
        if (relevant && prev !== frame.status) await audit(this.env.DB, "gateway", "status", { status: frame.status });
        // En una conexión nueva se reenvía todo lo pendiente (pudo perderse con el socket anterior).
        if (frame.status === "open") await this.flushCommands(frame.t === "hello");
        return;
      }
      case "msg": {
        try {
          await this.receive(frame.message, (m, route, hash) => this.dispatch(m, route, hash));
        } catch {
          // Sin ack: el gateway lo reintenta.
          return;
        }
        this.send(ws, { t: "ack", eids: [frame.eid] });
        return;
      }
      case "sent": {
        this.sql.exec("UPDATE commands SET status = 'sent' WHERE cmd_id = ?", frame.cmdId);
        this.sql.exec("INSERT OR IGNORE INTO sent (wa_id, cmd_id, at) VALUES (?, ?, ?)", frame.waMessageId, frame.cmdId, Date.now());
        await audit(this.env.DB, "gateway", "sent", { cmdId: frame.cmdId });
        return;
      }
      case "send_failed": {
        const row = this.sql.exec<{ attempts: number }>("SELECT attempts FROM commands WHERE cmd_id = ?", frame.cmdId).toArray()[0];
        const final = !row || row.attempts >= MAX_ATTEMPTS || frame.reason === "destino no autorizado";
        this.sql.exec("UPDATE commands SET status = ? WHERE cmd_id = ?", final ? "failed" : "pending", frame.cmdId);
        await audit(this.env.DB, "gateway", "send_failed", { cmdId: frame.cmdId, reason: frame.reason, final });
        if (!final) await this.ensureAlarm();
        return;
      }
      case "pong":
        return;
    }
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code, "cerrado");
    } catch {
      /* ya cerrado */
    }
    if (!this.gateway()) await audit(this.env.DB, "gateway", "disconnect", { code });
  }

  async webSocketError(): Promise<void> {
    await audit(this.env.DB, "gateway", "socket_error");
  }

  private send(ws: WebSocket | undefined, frame: WorkerFrame): boolean {
    if (!ws) return false;
    try {
      ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  // ---------------------------------------------------------------- entrantes

  /** Devuelve la ruta asignada, o "duplicate" si ya se había recibido. */
  async receive(m: InboundMessage, handler?: InboundHandler): Promise<Route | "duplicate" | "excluded" | "paused" | "group_skipped"> {
    const now = Date.now();
    const inserted = this.sql.exec("INSERT OR IGNORE INTO seen (id, at) VALUES (?, ?)", m.id, now).rowsWritten;
    if (!inserted) return "duplicate";
    if (m.fromMe && this.sql.exec("SELECT 1 FROM sent WHERE wa_id = ?", m.id).toArray().length) return "duplicate";

    try {
      return await this.classifyAndLog(m, handler, now);
    } catch (err) {
      // Si algo falla, se olvida el ID para que el reenvío del gateway lo vuelva a procesar.
      this.sql.exec("DELETE FROM seen WHERE id = ?", m.id);
      throw err;
    }
  }

  /** Ruta de un mensaje: la de routing.ts más lista negra, grupos no incluidos y pausa. */
  private async decideRoute(m: TranscribeMeta): Promise<{ route: Route | "excluded" | "paused" | "group_skipped"; hash: string }> {
    let route: Route | "excluded" | "paused" | "group_skipped" = routeMessage(m as InboundMessage, {
      privateGroupJid: this.env.PRIVATE_GROUP_JID ?? "",
      ownerJids: this.ownerJids(),
    });
    const hash = await chatHash(this.env.HASH_KEY, canonicalChatJid(m as InboundMessage));
    if (route === "candidate" || route === "own_context") {
      const excluded = await this.env.DB.prepare("SELECT 1 FROM exclusions WHERE chat_hash = ?").bind(hash).first();
      if (excluded) route = "excluded";
      // Los grupos se ignoran salvo que los incluyas (/admin/groups).
      else if (m.isGroup && !(await this.env.DB.prepare("SELECT 1 FROM included_groups WHERE chat_hash = ?").bind(hash).first())) {
        route = "group_skipped";
      }
    }
    // La pausa frena todo salvo tus instrucciones (para poder reanudar desde el grupo).
    if (this.isPaused() && route !== "owner_command") route = "paused";
    return { route, hash };
  }

  /** ¿Se transcribe este audio? Solo si el mensaje se va a procesar (nunca lista negra, grupos ajenos ni pausa). */
  async transcribeAllowed(meta: TranscribeMeta): Promise<"ok" | "skipped" | "limit"> {
    const { route } = await this.decideRoute(meta);
    if (route !== "candidate" && route !== "own_context" && route !== "owner_command") return "skipped";
    const day = new Date().toLocaleDateString("en-CA", { timeZone: "America/Argentina/Buenos_Aires" });
    const key = `transcribed:${day}`;
    const used = Number(this.getState(key) ?? 0);
    if (used >= (Number(this.env.TRANSCRIBE_DAILY_LIMIT ?? 300) || 300)) return "limit";
    this.setState(key, String(used + 1));
    return "ok";
  }

  private async classifyAndLog(
    m: InboundMessage,
    handler: InboundHandler | undefined,
    now: number,
  ): Promise<Route | "excluded" | "paused" | "group_skipped"> {
    const { route, hash } = await this.decideRoute(m);

    await this.env.DB.prepare(
      "INSERT OR IGNORE INTO inbound_log (message_id, chat_hash, is_group, from_me, kind, route, source, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
      .bind(m.id, hash, m.isGroup ? 1 : 0, m.fromMe ? 1 : 0, m.kind, route, m.source, Math.floor(m.timestamp))
      .run();

    // Diagnóstico sin datos sensibles (ni texto ni números): solo qué ruta tomó cada mensaje.
    console.log(JSON.stringify({ evt: "inbound", route, kind: m.kind, fromMe: m.fromMe, isGroup: m.isGroup, source: m.source, hasText: Boolean(m.text?.trim()) }));
    if (handler && (route === "candidate" || route === "owner_command" || route === "own_context")) await handler(m, route, hash);

    if (Math.random() < 0.01) this.sql.exec("DELETE FROM seen WHERE at < ?", now - SEEN_TTL_MS);
    return route;
  }

  /** Destino de cada mensaje aceptado: el chat correspondiente o tus instrucciones. */
  private async dispatch(m: InboundMessage, route: Route, hash: string): Promise<void> {
    if (route === "candidate" || route === "own_context") {
      await chatStub(this.env, hash).add({ message: m, route, chatHash: hash });
      return;
    }
    if (route === "owner_command") await this.ownerCommand(m);
  }

  /**
   * Instrucciones desde el grupo privado: comandos fijos y, para todo lo demás, el asistente
   * (Claude con Sabre), que entiende texto libre.
   */
  private async ownerCommand(m: InboundMessage): Promise<void> {
    // Audios en el grupo: reenviados → solo la transcripción; grabados por vos → transcripción + asistente.
    if (m.kind === "audio") {
      const text = m.transcribed ? m.text?.trim() : undefined;
      if (!text) {
        await this.sendToPrivateGroup({ text: "🎤 No pude transcribir ese audio.", force: true }, "owner");
        return;
      }
      await this.sendToPrivateGroup({ text: `🎤 *Transcripción:*\n${text}`, force: true }, "owner");
      if (!m.forwarded) await this.askAssistant(m);
      return;
    }
    const cmd = (m.text ?? "")
      .trim()
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[.!¡¿?]/g, "")
      .trim();
    const simulated = /^simular\s+([\s\S]+)$/i.exec((m.text ?? "").trim());
    const quoteCmd = /^cotiz[aá]r?\s+NB-?0*(\d+)\s*([\s\S]*)$/i.exec((m.text ?? "").trim());
    // "cotizar BUE MIA 20/12 economy con American": pedido escrito directo en el grupo.
    const directQuote = quoteCmd ? null : /^cotiz(?:a|á|ar|ame|ámelo|amelo)?\s+([\s\S]{6,})$/i.exec((m.text ?? "").trim());
    const availability = /^dispo(?:nibilidad)?\s+([\s\S]{4,})$/i.exec((m.text ?? "").trim());
    // "lista negra +54 9 11 5349-5987" / "sacá de la lista negra 11 5349 5987": por número.
    const blNumber = /lista\s+negra/i.test(m.text ?? "") ? blacklistPhone(m.text ?? "") : undefined;
    if (blNumber) {
      await this.blacklistByNumber(blNumber, /\b(sac|quit|borr|elimin|remov)/i.test(m.text ?? ""));
    } else if (availability) {
      // No bloquea la conexión con el gateway mientras consulta Sabre.
      this.ctx.waitUntil(quotesStub(this.env).availability(availability[1]!.trim()));
    } else if (quoteCmd) {
      const id = Number(quoteCmd[1]);
      const exists = await this.env.DB.prepare("SELECT 1 FROM requests WHERE id = ?").bind(id).first();
      if (!exists) {
        await this.sendToPrivateGroup({ text: `No encuentro el pedido NB-${String(id).padStart(4, "0")}.`, force: true }, "owner");
        return;
      }
      const instruction = quoteCmd[2]?.trim() || undefined;
      const { position } = await quotesStub(this.env).enqueue(id, instruction);
      await audit(this.env.DB, "owner", "quote_request", { request: id });
      if (position > 1) await this.sendToPrivateGroup({ text: `⏳ En cola (posición ${position}).`, force: true }, "owner");
    } else if (directQuote) {
      await this.directQuote(directQuote[1]!.trim());
    } else if (simulated) {
      await this.simulateClient(m, simulated[1]!.trim());
    } else if (YES.has(cmd) || NO.has(cmd)) {
      // "sí"/"no" sin pregunta de lista negra pendiente: es una respuesta para el asistente.
      if (!(await this.answerBlacklist(m, YES.has(cmd)))) await this.askAssistant(m);
    } else if (cmd === "lista negra") {
      const { results } = await this.env.DB.prepare("SELECT label FROM exclusions ORDER BY created_at DESC LIMIT 50").all<{ label: string }>();
      const text = results.length ? `🚫 Lista negra (${results.length}):\n${results.map((r) => `• ${r.label}`).join("\n")}` : "🚫 La lista negra está vacía.";
      await this.sendToPrivateGroup({ text, force: true }, "owner");
    } else if (cmd === "pausa" || cmd === "pausar") {
      await this.setPaused(true, "owner");
      await this.sendToPrivateGroup({ text: "⏸️ Asistente en pausa. Escribí *reanudar* para volver.", force: true }, "owner");
    } else if (cmd === "reanudar" || cmd === "seguir") {
      await this.setPaused(false, "owner");
      await this.sendToPrivateGroup({ text: "▶️ Asistente activo.", force: true }, "owner");
    } else if (cmd === "estado") {
      const s = await this.status();
      const day = new Date().toLocaleDateString("en-CA", { timeZone: "America/Argentina/Buenos_Aires" });
      const u = await this.env.DB.prepare("SELECT calls FROM usage_daily WHERE day = ?").bind(day).first<{ calls: number }>();
      const open = await this.env.DB.prepare("SELECT COUNT(*) AS n FROM requests WHERE status NOT IN ('descartado', 'cerrado')").first<{ n: number }>();
      const text = [
        `${s.paused ? "⏸️ En pausa" : "▶️ Activo"} · WhatsApp ${s.whatsapp}`,
        `Clasificaciones hoy: ${u?.calls ?? 0}`,
        `Pedidos abiertos: ${open?.n ?? 0}`,
        `Clasificador: ${this.env.ANTHROPIC_API_KEY ? "configurado" : "sin clave"}`,
      ].join("\n");
      await this.sendToPrivateGroup({ text, force: true }, "owner");
    } else if ((m.text ?? "").trim()) {
      await this.askAssistant(m);
    }
  }

  /** Agrega (o saca) un número de la lista negra. Se guarda solo el hash del chat y el número como etiqueta. */
  private async blacklistByNumber(phone: string, remove: boolean): Promise<void> {
    const hash = await chatHash(this.env.HASH_KEY, `${phone}@s.whatsapp.net`);
    const label = `+${phone}`;
    if (remove) {
      await this.env.DB.prepare("DELETE FROM exclusions WHERE chat_hash = ?").bind(hash).run();
      await audit(this.env.DB, "owner", "exclusion_remove", { source: "numero" });
      await this.sendToPrivateGroup({ text: `✅ Listo, *${label}* salió de la lista negra.`, force: true }, "owner");
      return;
    }
    await this.env.DB.prepare("INSERT INTO exclusions (chat_hash, label) VALUES (?, ?) ON CONFLICT(chat_hash) DO UPDATE SET label = excluded.label")
      .bind(hash, label)
      .run();
    await chatStub(this.env, hash).forget();
    await audit(this.env.DB, "owner", "exclusion_add", { source: "numero" });
    await this.sendToPrivateGroup({ text: `🚫 Listo, *${label}* quedó en la lista negra. No leo más ese chat.`, force: true }, "owner");
  }

  /** Cualquier otra cosa: la atiende el asistente (Claude + Sabre) y contesta en el grupo. */
  private async askAssistant(m: InboundMessage): Promise<void> {
    console.log(JSON.stringify({ evt: "owner_ask" }));
    const { busy } = await quotesStub(this.env).ask((m.text ?? "").trim(), m.quotedText);
    await audit(this.env.DB, "owner", "assistant_ask");
    await this.sendToPrivateGroup({ text: busy ? "👀 Lo veo apenas termine lo que está en curso." : "👀 Lo veo…", force: true }, "owner");
  }

  /**
   * "simular <texto>": procesa el texto como si lo mandara un cliente de prueba (siempre el mismo
   * chat ficticio, así se pueden probar seguimientos). Pasa por la agrupación y la clasificación reales.
   */
  private async simulateClient(m: InboundMessage, text: string): Promise<void> {
    const fake: InboundMessage = {
      id: `SIM-${m.id}`,
      chatJid: SIMULATED_CHAT,
      isGroup: false,
      senderJid: SIMULATED_CHAT,
      senderName: "🧪 Cliente de prueba",
      fromMe: false,
      timestamp: m.timestamp,
      kind: "text",
      text: text.slice(0, 4000),
      source: "notify",
    };
    const hash = await chatHash(this.env.HASH_KEY, SIMULATED_CHAT);
    await chatStub(this.env, hash).add({ message: fake, route: "candidate", chatHash: hash });
    await audit(this.env.DB, "owner", "simulate");
    const secs = Number(this.env.BATCH_WINDOW_SECONDS ?? 90) || 90;
    await this.sendToPrivateGroup({ text: `🧪 Recibido como cliente de prueba. Lo analizo en ${secs} s si no mandás más.`, force: true }, "owner");
  }

  /**
   * Respuesta a "¿lo agrego a la lista negra?". Vale citando la pregunta o, si hay una sola
   * pendiente de las últimas 24 h, sin citar.
   */
  /** Pedido escrito por vos en el grupo: se crea el pedido y se cotiza con tu texto como instrucción. */
  private async directQuote(text: string): Promise<void> {
    const body = text.slice(0, 500);
    const row = await this.env.DB.prepare(
      "INSERT INTO requests (chat_hash, category, client_name, summary, data) VALUES ('pedido-directo', 'pedido_nuevo', 'Pedido directo', ?, '{}') RETURNING id",
    )
      .bind(body.slice(0, 300))
      .first<{ id: number }>();
    const id = row!.id;
    await audit(this.env.DB, "owner", "quote_direct", { request: id });
    await this.sendToPrivateGroup({ text: `📝 Pedido *NB-${String(id).padStart(4, "0")}* creado.`, force: true }, "owner");
    const { position } = await quotesStub(this.env).enqueue(id, `Pedido de Facundo (no hay chat con cliente): ${body}`);
    if (position > 1) await this.sendToPrivateGroup({ text: `⏳ En cola (posición ${position}).`, force: true }, "owner");
  }

  private async answerBlacklist(m: InboundMessage, yes: boolean): Promise<boolean> {
    type Row = { chat_hash: string; label: string };
    let row: Row | null = null;
    if (m.quotedId) {
      const cmd = this.sql.exec<{ cmd_id: string }>("SELECT cmd_id FROM sent WHERE wa_id = ?", m.quotedId).toArray()[0]?.cmd_id;
      if (cmd) {
        row = await this.env.DB.prepare("SELECT chat_hash, label FROM blacklist_suggestions WHERE cmd_id = ? AND status = 'pendiente'").bind(cmd).first<Row>();
      }
      if (!row) return false; // citó otro mensaje: no es para esto
    } else {
      const { results } = await this.env.DB.prepare(
        "SELECT chat_hash, label, created_at FROM blacklist_suggestions WHERE status = 'pendiente' AND created_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day') LIMIT 2",
      ).all<Row & { created_at: string }>();
      // Si el asistente te contestó después de la pregunta, el "sí"/"no" es para el asistente.
      const lastReply = await quotesStub(this.env).lastReplyAt();
      if (results.length === 1 && lastReply > Date.parse(results[0]!.created_at)) return false;
      if (results.length !== 1) {
        if (results.length > 1) {
          await this.sendToPrivateGroup({ text: "Hay varias preguntas pendientes: respondé citando la que corresponde.", force: true }, "owner");
          return true;
        }
        return false;
      }
      row = results[0]!;
    }

    await this.env.DB.prepare(
      "UPDATE blacklist_suggestions SET status = ?, answered_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE chat_hash = ?",
    )
      .bind(yes ? "aceptada" : "rechazada", row.chat_hash)
      .run();
    if (yes) {
      await this.env.DB.prepare("INSERT INTO exclusions (chat_hash, label) VALUES (?, ?) ON CONFLICT(chat_hash) DO UPDATE SET label = excluded.label")
        .bind(row.chat_hash, row.label)
        .run();
      await chatStub(this.env, row.chat_hash).forget();
      await audit(this.env.DB, "owner", "exclusion_add", { source: "sugerencia" });
      await this.sendToPrivateGroup({ text: `🚫 Listo, *${row.label}* quedó en la lista negra.`, force: true }, "owner");
    } else {
      await audit(this.env.DB, "owner", "exclusion_rejected");
      await this.sendToPrivateGroup({ text: `👍 Ok, sigo revisando *${row.label}*.`, force: true }, "owner");
    }
    return true;
  }

  // ---------------------------------------------------------------- envíos

  /** Único método de envío. El destino es siempre PRIVATE_GROUP_JID; no se recibe por parámetro. */
  async sendToPrivateGroup(req: SendRequest, actor = "system"): Promise<{ ok: boolean; cmdId?: string; error?: string }> {
    const to = this.env.PRIVATE_GROUP_JID;
    if (!to || !to.endsWith("@g.us")) return { ok: false, error: "PRIVATE_GROUP_JID no está configurado" };
    if (this.isPaused() && !req.force) return { ok: false, error: "El asistente está en pausa" };
    if (!req.text && !req.image) return { ok: false, error: "Mensaje vacío" };

    const cmdId = crypto.randomUUID();
    const frame: WorkerFrame = {
      t: "send",
      cmdId,
      to,
      ...(req.text ? { text: req.text.slice(0, 20_000) } : {}),
      ...(req.image ? { image: req.image } : {}),
      ...(req.quotedId ? { quotedId: req.quotedId } : {}),
    };
    this.sql.exec("INSERT INTO commands (cmd_id, frame, status, created_at) VALUES (?, ?, 'pending', ?)", cmdId, JSON.stringify(frame), Date.now());
    await audit(this.env.DB, actor, "send_queued", { cmdId, image: Boolean(req.image) });
    await this.flushCommands();
    await this.ensureAlarm();
    return { ok: true, cmdId };
  }

  private async flushCommands(force = false): Promise<void> {
    const ws = this.gateway();
    if (!ws || this.getState("wa_status") !== "open") return;
    const now = Date.now();
    const rows = this.sql
      .exec<{ cmd_id: string; frame: string; created_at: number; last_try: number | null }>(
        "SELECT cmd_id, frame, created_at, last_try FROM commands WHERE status = 'pending' ORDER BY created_at LIMIT 50",
      )
      .toArray();
    for (const r of rows) {
      if (now - r.created_at > COMMAND_EXPIRE_MS) {
        this.sql.exec("UPDATE commands SET status = 'expired' WHERE cmd_id = ?", r.cmd_id);
        continue;
      }
      if (!force && r.last_try && now - r.last_try < COMMAND_RETRY_MS) continue;
      if (this.send(ws, JSON.parse(r.frame) as WorkerFrame)) {
        this.sql.exec("UPDATE commands SET attempts = attempts + 1, last_try = ? WHERE cmd_id = ?", now, r.cmd_id);
      }
    }
  }

  private async ensureAlarm(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + COMMAND_RETRY_MS);
  }

  async alarm(): Promise<void> {
    await this.flushCommands();
    const pending = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM commands WHERE status = 'pending'").one().n;
    if (pending) await this.ctx.storage.setAlarm(Date.now() + COMMAND_RETRY_MS);
    // Limpieza de envíos viejos.
    this.sql.exec("DELETE FROM commands WHERE status != 'pending' AND created_at < ?", Date.now() - 7 * 24 * 3600_000);
  }

  /** Para la ruta de administración: comandos recientes (sin contenido). */
  async recentCommands(limit = 20): Promise<{ cmdId: string; status: string; attempts: number; createdAt: string }[]> {
    return this.sql
      .exec<{ cmd_id: string; status: string; attempts: number; created_at: number }>(
        "SELECT cmd_id, status, attempts, created_at FROM commands ORDER BY created_at DESC LIMIT ?",
        limit,
      )
      .toArray()
      .map((r) => ({ cmdId: r.cmd_id, status: r.status, attempts: r.attempts, createdAt: new Date(r.created_at).toISOString() }));
  }
}

/**
 * Número de WhatsApp (solo dígitos, con código de país) escrito en un mensaje: "+54 9 11 5349-5987",
 * "11 5349 5987" (se asume Argentina, celular). undefined si no hay un número claro.
 */
export function blacklistPhone(text: string): string | undefined {
  const m = /\+?\d[\d\s().-]{7,}\d/.exec(text);
  if (!m) return undefined;
  let d = m[0].replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.length === 10) d = `549${d}`; // 11 5349 5987
  else if (d.length === 12 && d.startsWith("54") && !d.startsWith("549")) d = `549${d.slice(2)}`; // 54 11 5349 5987
  return d.length >= 11 && d.length <= 15 ? d : undefined;
}
