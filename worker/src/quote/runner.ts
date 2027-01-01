// Durable Object QuoteRunner (una sola instancia): cola de cotizaciones, de a una por vez,
// porque el asistente tiene una sola área de trabajo en Sabre.
//
// Por cada pedido: Claude busca y cotiza en Sabre (modo consulta), el cotizador arma la imagen de
// cada alternativa y se manda al grupo privado:
//   1. resumen interno (para vos, puede tener datos técnicos)
//   2. una imagen por alternativa (lista para reenviar)
//   3. el borrador para el cliente, solo (para reenviar tal cual)

import Anthropic from "@anthropic-ai/sdk";
import { registerRequestInCrm, type CrmOverrides } from "../crm";
import { DurableObject } from "cloudflare:workers";
import { todayAR } from "../chat";
import { bridgeStub, chatStub, type Env } from "../env";
import { requestCode } from "../notify";
import { McpClient } from "../sabre/mcp-client";
import { SIMULATED_CHAT } from "../bridge";
import { asPromptData, audit, chatHash } from "../util";
import { runQuote, type QuoteInput, type QuoteOption, type QuoteResult, type SabreTools } from "./agent";
import { availabilityArgs, parseAvailability, type AvailabilityQuery } from "./availability";
import { runAssistant, shrinkExchange, type AssistantInput, type AssistantResult, type AssistantTurn, type OwnerActions } from "./assistant";
import { formatPrice, salePrice, screenshots, signedMediaUrl, voucherHtml } from "./image";

const MEDIA_TTL_MS = 7 * 24 * 3600_000;
const PAUSED_RETRY_MS = 15 * 60_000;

/** Puntos de reemplazo para pruebas (no se usan en producción). */
export const quoteOverrides: {
  run?: (input: QuoteInput) => Promise<QuoteResult>;
  image?: (option: QuoteOption) => Promise<Uint8Array>;
  availability?: (text: string) => Promise<AvailabilityQuery>;
  sabre?: SabreTools;
  assistant?: (input: AssistantInput, actions: OwnerActions) => Promise<AssistantResult>;
} = {};

/** Cuánto recuerda el asistente del grupo (para seguir una charla). */
const ASSISTANT_MEMORY_MS = 6 * 3600_000;
const ASSISTANT_MEMORY_TURNS = 12;
/** Intercambios completos (con pantallas de Sabre) que el asistente recuerda. */
const ASSISTANT_MEMORY_EXCHANGES = 8;
/**
 * Tiempo máximo de una cotización o de una respuesta del asistente. Cloudflare corta la alarma del Durable Object
 * a los 15 minutos: si se pasa, la corrida muere a mitad de camino sin avisar nada (queda "trabada").
 */
const RUN_BUDGET_MS = 9 * 60_000;
/** Después de este tiempo sin mensajes, el área de trabajo de Sabre se limpia antes de seguir. */
const ASSISTANT_WORKAREA_MS = 30 * 60_000;

export function quotesStub(env: Env): DurableObjectStub<QuoteRunner> {
  return env.QUOTES.get(env.QUOTES.idFromName("quotes"));
}

export type QuoteOutcome = "empty" | "paused" | "limit" | "skipped" | "done" | "no_options" | "error";

export class QuoteRunner extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS queue (
          request_id INTEGER PRIMARY KEY, instruction TEXT, status TEXT NOT NULL, enqueued_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS media (id TEXT PRIMARY KEY, png BLOB NOT NULL, created_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS asks (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL, quoted TEXT, enqueued_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS owner_chat (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS ask_usage (day TEXT PRIMARY KEY, n INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS deliveries (id INTEGER PRIMARY KEY AUTOINCREMENT, request_id INTEGER NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS owner_exchanges (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, json TEXT NOT NULL);
      `);
    });
  }

  /** Agrega (o vuelve a poner) un pedido en la cola. */
  async enqueue(requestId: number, instruction?: string): Promise<{ position: number }> {
    this.sql.exec(
      `INSERT INTO queue (request_id, instruction, status, enqueued_at) VALUES (?, ?, 'pendiente', ?)
       ON CONFLICT(request_id) DO UPDATE SET instruction = excluded.instruction, status = 'pendiente', enqueued_at = excluded.enqueued_at`,
      requestId,
      instruction ?? null,
      Date.now(),
    );
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + 500);
    const position = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM queue WHERE status = 'pendiente'").one().n;
    return { position };
  }

  /** Cantidad de pedidos esperando. */
  async pending(): Promise<number> {
    return this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM queue WHERE status = 'pendiente'").one().n;
  }

  /** Mensaje libre tuyo en el grupo: lo atiende el asistente (antes que las cotizaciones en cola). */
  async ask(text: string, quoted?: string): Promise<{ busy: boolean }> {
    const busy = (await this.ctx.storage.getAlarm()) !== null || this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM asks").one().n > 0;
    this.sql.exec("INSERT INTO asks (text, quoted, enqueued_at) VALUES (?, ?, ?)", text.slice(0, 4000), quoted?.slice(0, 2000) ?? null, Date.now());
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + 200);
    return { busy };
  }

  /** Cuándo contestó el asistente por última vez (ms; 0 si nunca). */
  async lastReplyAt(): Promise<number> {
    return this.sql.exec<{ at: number | null }>("SELECT MAX(at) AS at FROM owner_chat WHERE role = 'assistant'").one().at ?? 0;
  }

  /** Cantidad de mensajes esperando al asistente. */
  async pendingAsks(): Promise<number> {
    return this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM asks").one().n;
  }

  async alarm(): Promise<void> {
    await this.processNext();
  }

  /** Procesa lo próximo: primero tus mensajes al asistente, después la cola de cotizaciones. Público para pruebas. */
  async processNext(): Promise<QuoteOutcome> {
    // Una fila "en_curso" al empezar es de una corrida que se cortó (DO reiniciado, tope de tiempo de la alarma):
    // no se reintenta sola (pudo haber reservado), se avisa para que no se pierda sin aviso.
    const stale = this.sql.exec<{ request_id: number }>("SELECT request_id FROM queue WHERE status = 'en_curso'").toArray();
    if (stale.length) {
      this.sql.exec("DELETE FROM queue WHERE status = 'en_curso'");
      for (const s of stale) {
        await audit(this.env.DB, "system", "quote_interrupted", { request: requestCode(s.request_id) });
        await bridgeStub(this.env).sendToPrivateGroup({
          text: `⚠️ Se interrumpió la cotización de *${requestCode(s.request_id)}*. Si llegó a reservar, revisá Sabre; pedila de nuevo si hace falta.`,
        });
      }
    }
    // Imágenes y borrador de una cotización recién terminada: van en su propia invocación, porque Cloudflare
    // limita las subrequests por invocación y la cotización ya gastó las suyas (Claude, Sabre).
    const delivery = this.sql.exec<{ id: number; request_id: number; payload: string }>("SELECT id, request_id, payload FROM deliveries ORDER BY id LIMIT 1").toArray()[0];
    if (delivery) {
      this.sql.exec("DELETE FROM deliveries WHERE id = ?", delivery.id);
      try {
        const p = JSON.parse(delivery.payload) as { options: QuoteOption[]; clientDraft: string };
        await this.deliverImages(delivery.request_id, p.options, p.clientDraft);
      } catch (err) {
        await bridgeStub(this.env).sendToPrivateGroup({ text: `⚠️ No pude mandar las imágenes de *${requestCode(delivery.request_id)}*: ${String(err).slice(0, 200)}` });
      }
      await this.ctx.storage.setAlarm(Date.now() + 200);
      return "done";
    }
    const ask = this.sql.exec<{ id: number; text: string; quoted: string | null }>("SELECT id, text, quoted FROM asks ORDER BY id LIMIT 1").toArray()[0];
    if (ask) {
      this.sql.exec("DELETE FROM asks WHERE id = ?", ask.id);
      await this.answer(ask.text, ask.quoted ?? undefined);
      await this.ctx.storage.setAlarm(Date.now() + 200);
      return "done";
    }
    const row = this.sql
      .exec<{ request_id: number; instruction: string | null }>("SELECT request_id, instruction FROM queue WHERE status = 'pendiente' ORDER BY enqueued_at LIMIT 1")
      .toArray()[0];
    this.sql.exec("DELETE FROM media WHERE created_at < ?", Date.now() - MEDIA_TTL_MS);
    if (!row) return "empty";

    const bridge = bridgeStub(this.env);
    if (await bridge.isPaused()) {
      await this.ctx.storage.setAlarm(Date.now() + PAUSED_RETRY_MS);
      return "paused";
    }
    this.sql.exec("UPDATE queue SET status = 'en_curso' WHERE request_id = ?", row.request_id);
    let outcome: QuoteOutcome;
    try {
      outcome = await this.quote(row.request_id, row.instruction ?? undefined);
    } catch (err) {
      outcome = "error";
      await audit(this.env.DB, "system", "quote_error", { request: requestCode(row.request_id), error: String(err).slice(0, 200) });
      await bridge.sendToPrivateGroup({ text: `⚠️ No pude terminar la cotización de *${requestCode(row.request_id)}*: ${String(err).slice(0, 200)}` });
    }
    this.sql.exec("DELETE FROM queue WHERE request_id = ? AND status = 'en_curso'", row.request_id);
    const more = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM queue WHERE status = 'pendiente'").one().n;
    if (more) await this.ctx.storage.setAlarm(Date.now() + 1000);
    return outcome;
  }

  private async reserveQuota(day: string): Promise<boolean> {
    const limit = Number(this.env.QUOTE_DAILY_LIMIT ?? 20) || 20;
    await this.env.DB.prepare("INSERT OR IGNORE INTO usage_daily (day) VALUES (?)").bind(day).run();
    const ok = await this.env.DB.prepare("UPDATE usage_daily SET quotes = quotes + 1 WHERE day = ? AND quotes < ? RETURNING quotes").bind(day, limit).first();
    return Boolean(ok);
  }

  private async quote(requestId: number, instruction?: string): Promise<QuoteOutcome> {
    const code = requestCode(requestId);
    const bridge = bridgeStub(this.env);
    const req = await this.env.DB.prepare("SELECT chat_hash, status, client_name, summary, data FROM requests WHERE id = ?")
      .bind(requestId)
      .first<{ chat_hash: string; status: string; client_name: string | null; summary: string; data: string | null }>();
    if (!req || req.status === "descartado" || req.status === "cerrado") return "skipped";

    const day = todayAR();
    if (!(await this.reserveQuota(day))) {
      await bridge.sendToPrivateGroup({ text: `⏸️ *${code}*: se alcanzó el límite diario de cotizaciones automáticas. Pedila mañana o subí QUOTE_DAILY_LIMIT.` });
      return "limit";
    }

    const data = (req.data ? JSON.parse(req.data) : {}) as { trip?: unknown; missing_info?: string[] };
    const convo = await chatStub(this.env, req.chat_hash).conversationForQuote(60);
    const input: QuoteInput = {
      code,
      clientName: req.client_name ?? convo.clientName ?? "Cliente",
      summary: req.summary,
      trip: data.trip ?? {},
      missingInfo: data.missing_info ?? [],
      conversation: convo.text || "(sin mensajes guardados)",
      ...(instruction ? { instruction } : {}),
      today: day,
      // Reservas reales: solo con AUTO_BOOK y nunca para el cliente de prueba de "simular". Un pedido que ya tiene
      // reserva no vuelve a reservar solo al recotizarse (duplicados); con una instrucción de Facundo, sí.
      booking: {
        allowed:
          this.env.AUTO_BOOK === "1" &&
          (req.status !== "reservado" || Boolean(instruction)) &&
          req.chat_hash !== (await chatHash(this.env.HASH_KEY, SIMULATED_CHAT)),
        phone: this.env.AGENCY_PHONE ?? "541152747500",
      },
    };

    await bridge.sendToPrivateGroup({ text: `🔎 Cotizando *${code}* en Sabre (solo consulta)…${instruction ? `\n_Instrucción: ${instruction}_` : ""}` });
    const quoteRow = await this.env.DB.prepare("INSERT INTO quotes (request_id, status, instruction) VALUES (?, 'en_curso', ?) RETURNING id")
      .bind(requestId, instruction ?? null)
      .first<{ id: number }>();
    await audit(this.env.DB, "system", "quote_start", { request: code });

    const result = await (quoteOverrides.run ?? ((i: QuoteInput) => this.runAgent(i)))(input);

    const status = result.options.length ? "lista" : "sin_opciones";
    await this.env.DB.prepare(
      `UPDATE quotes SET status = ?, options = ?, internal_summary = ?, client_draft = ?, steps = ?, input_tokens = ?, output_tokens = ?,
       error = ?, finished_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`,
    )
      .bind(
        status,
        JSON.stringify(result.options),
        result.internalSummary.slice(0, 8000),
        result.clientDraft.slice(0, 8000),
        result.steps,
        result.inputTokens,
        result.outputTokens,
        result.stoppedEarly ?? null,
        quoteRow!.id,
      )
      .run();
    if (result.options.length) {
      const status = result.options.some((o) => o.booking) ? "reservado" : "cotizado";
      await this.env.DB.prepare("UPDATE requests SET status = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").bind(status, requestId).run();
    }
    await audit(this.env.DB, "system", "quote_done", { request: code, options: result.options.length, steps: result.steps, tokens: result.inputTokens + result.outputTokens });

    await this.deliver(requestId, result);
    return result.options.length ? "done" : "no_options";
  }

  private async runAgent(input: QuoteInput): Promise<QuoteResult> {
    if (!this.env.ANTHROPIC_API_KEY) throw new Error("falta ANTHROPIC_API_KEY");
    const mcp = new McpClient(this.env.SABRE);
    return runQuote(
      {
        client: new Anthropic({ apiKey: this.env.ANTHROPIC_API_KEY, maxRetries: 0, timeout: 2 * 60_000 }),
        sabre: { list: () => mcp.listTools(), call: (n, a) => mcp.callTool(n, a) },
        deadline: Date.now() + RUN_BUDGET_MS,
      },
      input,
    );
  }

  /** Manda al grupo: resumen interno, una imagen por alternativa y el borrador solo. */
  private async deliver(requestId: number, r: QuoteResult): Promise<void> {
    const code = requestCode(requestId);
    const bridge = bridgeStub(this.env);
    const link = async (cmd: { ok: boolean; cmdId?: string }) => {
      if (cmd.ok && cmd.cmdId) await this.env.DB.prepare("INSERT OR IGNORE INTO request_notifications (cmd_id, request_id) VALUES (?, ?)").bind(cmd.cmdId, requestId).run();
    };

    const lines = [`📋 *${code}* · ${r.options.length ? `${r.options.length} alternativa${r.options.length === 1 ? "" : "s"}` : "sin alternativas"}`];
    r.options.forEach((o, i) => {
      const sale = salePrice(this.env, o.pricePerAdult);
      const net = sale !== o.pricePerAdult ? ` (neto ${formatPrice(o.pricePerAdult, o.currency)})` : "";
      const withBag =
        o.pricePerAdultWithBag && o.pricePerAdultWithBag !== o.pricePerAdult
          ? ` · con valija ${formatPrice(salePrice(this.env, o.pricePerAdultWithBag), o.currency)}`
          : "";
      lines.push(`${i + 1}. ${o.label} · ${formatPrice(sale, o.currency)} por adulto${net} (${o.checkedBaggage})${withBag}${o.internalNotes ? `\n   _${o.internalNotes}_` : ""}${
          o.booking ? `\n   🧾 Reservada${o.booking.locator ? ` *${o.booking.locator}*` : ` (revisá en Sabre: ${o.booking.raw ?? ""})`} · ${o.booking.passengers.join(", ")}` : ""
        }`);
    });
    if (r.internalSummary) lines.push("", r.internalSummary.slice(0, 2500));
    if (r.missingForQuote.length) lines.push("", `❓ Falta: ${r.missingForQuote.join(", ")}`);
    if (r.stoppedEarly) lines.push("", `⚠️ ${r.stoppedEarly}`);
    await link(await bridge.sendToPrivateGroup({ text: lines.join("\n") }));
    if (!r.options.length && !r.clientDraft.trim()) return;
    this.sql.exec(
      "INSERT INTO deliveries (request_id, payload, created_at) VALUES (?, ?, ?)",
      requestId,
      JSON.stringify({ options: r.options, clientDraft: r.clientDraft }),
      Date.now(),
    );
    await this.ctx.storage.setAlarm(Date.now() + 200);
  }

  /** Segunda parte de la entrega (otra invocación): una imagen por alternativa y el borrador. */
  private async deliverImages(requestId: number, options: QuoteOption[], clientDraft: string): Promise<void> {
    const code = requestCode(requestId);
    const bridge = bridgeStub(this.env);
    const link = async (cmd: { ok: boolean; cmdId?: string }) => {
      if (cmd.ok && cmd.cmdId) await this.env.DB.prepare("INSERT OR IGNORE INTO request_notifications (cmd_id, request_id) VALUES (?, ?)").bind(cmd.cmdId, requestId).run();
    };
    const r = { options, clientDraft };
    const images = await this.renderImages(r.options);
    for (const [i, o] of r.options.entries()) {
      // Sin precio: la imagen y su texto se reenvían tal cual al cliente.
      const caption = `Opción ${i + 1} · ${o.label}`;
      const png = images[i];
      try {
        if (!png || png instanceof Error) throw png ?? new Error("sin imagen");
        const id = crypto.randomUUID();
        this.sql.exec("INSERT INTO media (id, png, created_at) VALUES (?, ?, ?)", id, png, Date.now());
        await link(await bridge.sendToPrivateGroup({ image: { url: await signedMediaUrl(this.env, id), caption } }));
      } catch (err) {
        await audit(this.env.DB, "system", "quote_image_error", { request: code, error: String(err).slice(0, 200) });
        await bridge.sendToPrivateGroup({ text: `${caption}\n_(no pude generar la imagen: ${String(err).slice(0, 120)})_` });
      }
    }

    if (r.clientDraft.trim()) {
      await bridge.sendToPrivateGroup({ text: `✉️ Borrador para el cliente de *${code}* (abajo, para reenviar):` });
      await link(await bridge.sendToPrivateGroup({ text: r.clientDraft.trim() }));
    }
  }

  /** Una imagen por alternativa, con un solo navegador para toda la cotización. */
  private async renderImages(options: QuoteOption[]): Promise<(Uint8Array | Error)[]> {
    if (quoteOverrides.image) {
      const render = quoteOverrides.image;
      return Promise.all(options.map((o) => render(o).catch((e: unknown) => (e instanceof Error ? e : new Error(String(e))))));
    }
    const htmls: (string | Error)[] = await Promise.all(options.map((o) => voucherHtml(this.env, o).catch((e: unknown) => (e instanceof Error ? e : new Error(String(e))))));
    const ok = htmls.filter((h): h is string => typeof h === "string");
    let shots: (Uint8Array | Error)[];
    try {
      shots = await screenshots(this.env.BROWSER, ok);
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      shots = ok.map(() => e);
    }
    let k = 0;
    return htmls.map((h) => (typeof h === "string" ? shots[k++]! : h));
  }

  /** Atiende un mensaje libre tuyo: Claude con Sabre y tus pedidos; contesta en el grupo. */
  private async answer(text: string, quoted?: string): Promise<void> {
    const bridge = bridgeStub(this.env);
    const day = todayAR();
    const limit = Number(this.env.ASSISTANT_DAILY_LIMIT ?? 100) || 100;
    this.sql.exec("INSERT INTO ask_usage (day, n) VALUES (?, 0) ON CONFLICT(day) DO NOTHING", day);
    const used = this.sql.exec<{ n: number }>("SELECT n FROM ask_usage WHERE day = ?", day).one().n;
    if (used >= limit) {
      await bridge.sendToPrivateGroup({ text: `⏸️ Llegué al límite diario de consultas al asistente (${limit}). Subí ASSISTANT_DAILY_LIMIT si hace falta.`, force: true });
      return;
    }
    this.sql.exec("UPDATE ask_usage SET n = n + 1 WHERE day = ?", day);
    this.sql.exec("DELETE FROM owner_chat WHERE at < ?", Date.now() - ASSISTANT_MEMORY_MS);
    const history = this.sql
      .exec<{ role: string; text: string }>("SELECT role, text FROM owner_chat ORDER BY id DESC LIMIT ?", ASSISTANT_MEMORY_TURNS)
      .toArray()
      .reverse()
      .map((r): AssistantTurn => ({ role: r.role === "assistant" ? "assistant" : "user", text: r.text }));
    this.sql.exec("DELETE FROM owner_exchanges WHERE at < ?", Date.now() - ASSISTANT_MEMORY_MS);
    const exchanges = this.sql
      .exec<{ at: number; json: string }>("SELECT at, json FROM owner_exchanges ORDER BY id DESC LIMIT ?", ASSISTANT_MEMORY_EXCHANGES)
      .toArray()
      .reverse();
    const transcript = exchanges.flatMap((e, i) => {
      try {
        const msgs = JSON.parse(e.json) as Anthropic.Beta.BetaMessageParam[];
        // Los dos últimos intercambios van con las pantallas completas; los anteriores, recortadas.
        return i >= exchanges.length - 2 ? msgs : shrinkExchange(msgs, 1_500);
      } catch {
        return [];
      }
    });
    // Si pasó mucho desde el último mensaje, se arranca con el área de trabajo vacía (como cerrar la terminal).
    const lastAt = exchanges.at(-1)?.at ?? 0;
    if (Date.now() - lastAt > ASSISTANT_WORKAREA_MS) await (quoteOverrides.sabre ?? this.sabreTools()).call("sabre_ignorar", {}).catch(() => undefined);
    const input: AssistantInput = {
      text,
      ...(transcript.length ? { transcript } : {}),
      ...(quoted ? { quotedText: quoted } : {}),
      history,
      today: day,
      agencyPhone: this.env.AGENCY_PHONE ?? "541152747500",
    };
    let reply: string;
    try {
      const run = quoteOverrides.assistant ?? ((i: AssistantInput, a: OwnerActions) => this.runAssistantAgent(i, a));
      const r = await run(input, this.ownerActions());
      reply = r.reply.trim() || "Listo.";
      let json = JSON.stringify(r.transcript ?? []);
      if (json.length > 1_500_000) json = JSON.stringify(shrinkExchange(r.transcript ?? [], 1_500));
      this.sql.exec("INSERT INTO owner_exchanges (at, json) VALUES (?, ?)", Date.now(), json);
      console.log(JSON.stringify({ evt: "assistant_done", steps: r.steps, tokens: r.inputTokens + r.outputTokens }));
      await audit(this.env.DB, "owner", "assistant", { steps: r.steps, tokens: r.inputTokens + r.outputTokens, bookings: r.bookings });
    } catch (err) {
      reply = `⚠️ No pude resolverlo: ${String(err).slice(0, 200)}`;
      console.log(JSON.stringify({ evt: "assistant_error", error: String(err).slice(0, 300) }));
      await audit(this.env.DB, "system", "assistant_error", { error: String(err).slice(0, 200) });
    }
    const now = Date.now();
    this.sql.exec("INSERT INTO owner_chat (at, role, text) VALUES (?, 'user', ?)", now, text.slice(0, 2000));
    this.sql.exec("INSERT INTO owner_chat (at, role, text) VALUES (?, 'assistant', ?)", now, reply.slice(0, 3000));
    for (const part of splitMessage(reply)) await bridge.sendToPrivateGroup({ text: part, force: true });
  }

  private async runAssistantAgent(input: AssistantInput, actions: OwnerActions): Promise<AssistantResult> {
    if (!this.env.ANTHROPIC_API_KEY) throw new Error("falta ANTHROPIC_API_KEY");
    return runAssistant(
      { client: new Anthropic({ apiKey: this.env.ANTHROPIC_API_KEY, maxRetries: 0, timeout: 2 * 60_000 }), sabre: quoteOverrides.sabre ?? this.sabreTools(), actions, deadline: Date.now() + RUN_BUDGET_MS, ...(this.env.ASSISTANT_MODEL ? { model: this.env.ASSISTANT_MODEL } : {}) },
      input,
    );
  }

  /** Lo que el asistente puede hacer con tus pedidos. */
  private ownerActions(): OwnerActions {
    const db = this.env.DB;
    const idOf = (code: string) => Number(/(\d+)/.exec(code)?.[1] ?? NaN);
    return {
      listRequests: async () => {
        const { results } = await db
          .prepare("SELECT id, client_name, summary, status, updated_at FROM requests ORDER BY updated_at DESC LIMIT 20")
          .all<{ id: number; client_name: string | null; summary: string; status: string; updated_at: string }>();
        return results.length
          ? results.map((r) => `${requestCode(r.id)} · ${r.client_name ?? "Cliente"} · ${r.status} · ${r.updated_at.slice(0, 16)} · ${r.summary.slice(0, 200)}`).join("\n")
          : "No hay pedidos.";
      },
      getRequest: async (code) => {
        const id = idOf(code);
        const req = await db.prepare("SELECT chat_hash, client_name, summary, status, data, crm_ref, crm_status FROM requests WHERE id = ?").bind(id).first<{
          chat_hash: string; client_name: string | null; summary: string; status: string; data: string | null; crm_ref: string | null; crm_status: string | null;
        }>();
        if (!req) return `No existe ${code}.`;
        const q = await db
          .prepare("SELECT status, options, internal_summary, instruction, created_at FROM quotes WHERE request_id = ? ORDER BY id DESC LIMIT 1")
          .bind(id)
          .first<{ status: string; options: string | null; internal_summary: string | null; instruction: string | null; created_at: string }>();
        const convo = req.chat_hash === "pedido-directo" ? { text: "(pedido escrito por Facundo, sin chat)" } : await chatStub(this.env, req.chat_hash).conversationForQuote();
        return [
          `${requestCode(id)} · ${req.client_name ?? "Cliente"} · estado ${req.status}`,
          `Resumen: ${req.summary}`,
          `Datos: ${req.data ?? "{}"}`,
          req.crm_ref ? `CRM: referencia ${req.crm_ref} (${req.crm_status ?? "registrado"})` : "CRM: todavía no registrado (registrar_en_crm).",
          q ? `Última cotización (${q.created_at.slice(0, 16)}, ${q.status})${q.instruction ? ` con instrucción "${q.instruction}"` : ""}:\n${(q.internal_summary ?? "").slice(0, 2000)}\nAlternativas: ${(q.options ?? "[]").slice(0, 4000)}` : "Sin cotizaciones.",
          "<conversacion>",
          asPromptData(convo.text || "(sin mensajes guardados)"),
          "</conversacion>",
        ].join("\n");
      },
      registerInCrm: async (code, overrides) => {
        const id = idOf(code);
        if (!Number.isFinite(id)) return `Código inválido: ${code}.`;
        await audit(db, "owner", "crm_request", { request: id, via: "asistente" });
        return registerRequestInCrm(this.env, id, overrides as CrmOverrides, quoteOverrides.sabre ? (n, a) => quoteOverrides.sabre!.call(n, a) : undefined);
      },
      quoteRequest: async (code, instruction) => {
        const id = idOf(code);
        if (!(await db.prepare("SELECT 1 FROM requests WHERE id = ?").bind(id).first())) return `No existe ${code}.`;
        const { position } = await this.enqueue(id, instruction);
        await audit(db, "owner", "quote_request", { request: id, via: "asistente" });
        return `${requestCode(id)} quedó en cola de cotización (posición ${position}). El resultado llega al grupo aparte, cuando termines de contestar.`;
      },
      sendItineraryImage: async (segments, caption) => {
        const option: QuoteOption = { label: caption, segments, pricePerAdult: 0, currency: "USD", checkedBaggage: "" };
        const [png] = await this.renderImages([option]);
        if (!png || png instanceof Error) throw png ?? new Error("sin imagen");
        const id = crypto.randomUUID();
        this.sql.exec("INSERT INTO media (id, png, created_at) VALUES (?, ?, ?)", id, png, Date.now());
        const sent = await bridgeStub(this.env).sendToPrivateGroup({ image: { url: await signedMediaUrl(this.env, id), caption: caption.slice(0, 200) }, force: true });
        return sent.ok ? "Imagen enviada al grupo." : `No se pudo enviar la imagen: ${sent.error ?? "error"}`;
      },
      newQuote: async (text) => {
        const body = text.slice(0, 500);
        const row = await db
          .prepare("INSERT INTO requests (chat_hash, category, client_name, summary, data) VALUES ('pedido-directo', 'pedido_nuevo', 'Pedido directo', ?, '{}') RETURNING id")
          .bind(body.slice(0, 300))
          .first<{ id: number }>();
        const { position } = await this.enqueue(row!.id, `Pedido de Facundo (no hay chat con cliente): ${body}`);
        await audit(db, "owner", "quote_direct", { request: row!.id, via: "asistente" });
        return `Pedido ${requestCode(row!.id)} creado y en cola de cotización (posición ${position}). El resultado llega al grupo aparte.`;
      },
    };
  }

  /** "disponibilidad Buenos Aires–Miami 20/12": muestra la pantalla de Sabre en el grupo (solo consulta). */
  async availability(text: string): Promise<void> {
    const bridge = bridgeStub(this.env);
    try {
      if (!this.env.ANTHROPIC_API_KEY && !quoteOverrides.availability) throw new Error("falta ANTHROPIC_API_KEY");
      const q = await (quoteOverrides.availability ?? ((t: string) => parseAvailability(this.env.ANTHROPIC_API_KEY!, t, todayAR())))(text);
      const args = availabilityArgs(q);
      if (typeof args === "string") {
        await bridge.sendToPrivateGroup({ text: `🤔 ${args}. Probá así: _disponibilidad BUE MIA 20/12 AA_` });
        return;
      }
      const sabre = quoteOverrides.sabre ?? this.sabreTools();
      const r = await sabre.call("sabre_disponibilidad", args);
      const title = `✈️ Disponibilidad ${args.origen} → ${args.destino} · ${args.fecha}${args.aerolinea ? ` · ${args.aerolinea}` : ""}${args.hora ? ` · ${args.hora}` : ""}`;
      const screen = r.text.length > 3500 ? `${r.text.slice(0, 3500)}\n…` : r.text;
      await bridge.sendToPrivateGroup({ text: `${title}\n\`\`\`${screen}\`\`\`` });
      await audit(this.env.DB, "owner", "availability", { route: `${args.origen}-${args.destino}`, ok: !r.isError });
    } catch (err) {
      await bridge.sendToPrivateGroup({ text: `⚠️ No pude buscar la disponibilidad: ${String(err).slice(0, 200)}` });
    }
  }

  private sabreTools(): SabreTools {
    const mcp = new McpClient(this.env.SABRE);
    return { list: () => mcp.listTools(), call: (n, a) => mcp.callTool(n, a), instructions: () => mcp.instructions() };
  }

  /** Imagen guardada (la pide el gateway con un enlace firmado). */
  async media(id: string): Promise<ArrayBuffer | undefined> {
    const row = this.sql.exec<{ png: ArrayBuffer }>("SELECT png FROM media WHERE id = ?", id).toArray()[0];
    return row?.png;
  }
}

/** WhatsApp corta mensajes muy largos: se parte en trozos por párrafo. */
export function splitMessage(text: string, max = 3500): string[] {
  const parts: string[] = [];
  let cur = "";
  for (const para of text.split(/\n(?=\n)/)) {
    if ((cur + para).length > max && cur) {
      parts.push(cur.trim());
      cur = "";
    }
    cur += para;
    while (cur.length > max) {
      parts.push(cur.slice(0, max));
      cur = cur.slice(max);
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}
