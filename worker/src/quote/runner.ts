// Durable Object QuoteRunner (una sola instancia): cola de cotizaciones, de a una por vez,
// porque el asistente tiene una sola área de trabajo en Sabre.
//
// Por cada pedido: Claude busca y cotiza en Sabre (modo consulta), el cotizador arma la imagen de
// cada alternativa y se manda al grupo privado:
//   1. resumen interno (para vos, puede tener datos técnicos)
//   2. una imagen por alternativa (lista para reenviar)
//   3. el borrador para el cliente, solo (para reenviar tal cual)

import Anthropic from "@anthropic-ai/sdk";
import { DurableObject } from "cloudflare:workers";
import { todayAR } from "../chat";
import { bridgeStub, chatStub, type Env } from "../env";
import { requestCode } from "../notify";
import { McpClient } from "../sabre/mcp-client";
import { SIMULATED_CHAT } from "../bridge";
import { audit, chatHash } from "../util";
import { runQuote, type QuoteInput, type QuoteOption, type QuoteResult, type SabreTools } from "./agent";
import { availabilityArgs, parseAvailability, type AvailabilityQuery } from "./availability";
import { formatPrice, salePrice, screenshots, signedMediaUrl, voucherHtml } from "./image";

const MEDIA_TTL_MS = 7 * 24 * 3600_000;
const PAUSED_RETRY_MS = 15 * 60_000;

/** Puntos de reemplazo para pruebas (no se usan en producción). */
export const quoteOverrides: {
  run?: (input: QuoteInput) => Promise<QuoteResult>;
  image?: (option: QuoteOption) => Promise<Uint8Array>;
  availability?: (text: string) => Promise<AvailabilityQuery>;
  sabre?: SabreTools;
} = {};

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

  async alarm(): Promise<void> {
    await this.processNext();
  }

  /** Procesa el próximo pedido de la cola. Público para pruebas. */
  async processNext(): Promise<QuoteOutcome> {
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
    const convo = await chatStub(this.env, req.chat_hash).conversationForQuote();
    const input: QuoteInput = {
      code,
      clientName: req.client_name ?? convo.clientName ?? "Cliente",
      summary: req.summary,
      trip: data.trip ?? {},
      missingInfo: data.missing_info ?? [],
      conversation: convo.text || "(sin mensajes guardados)",
      ...(instruction ? { instruction } : {}),
      today: day,
      // Reservas reales: solo con AUTO_BOOK y nunca para el cliente de prueba de "simular".
      booking: {
        allowed: this.env.AUTO_BOOK === "1" && req.chat_hash !== (await chatHash(this.env.HASH_KEY, SIMULATED_CHAT)),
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
        client: new Anthropic({ apiKey: this.env.ANTHROPIC_API_KEY, maxRetries: 2, timeout: 5 * 60_000 }),
        sabre: { list: () => mcp.listTools(), call: (n, a) => mcp.callTool(n, a) },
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
    return { list: () => mcp.listTools(), call: (n, a) => mcp.callTool(n, a) };
  }

  /** Imagen guardada (la pide el gateway con un enlace firmado). */
  async media(id: string): Promise<ArrayBuffer | undefined> {
    const row = this.sql.exec<{ png: ArrayBuffer }>("SELECT png FROM media WHERE id = ?", id).toArray()[0];
    return row?.png;
  }
}
