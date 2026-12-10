// CRM: el pedido de WhatsApp se carga con chat + primer mensaje y la referencia viaja hasta la cotización.
// El MCP de Sabre (con las claves) se reemplaza por un CRM falso que respeta la identidad del contrato.

import Anthropic from "@anthropic-ai/sdk";
import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AUTH_HEADER, signHandshake, type GatewayFrame, type InboundMessage, type WorkerFrame } from "../../shared/protocol";
import { classifierOverride, type Classification } from "../src/classifier";
import { SIMULATED_CRM_CHAT, SIMULATED_CRM_CLIENT, crmOverride, splitName } from "../src/crm";
import { SIMULATED_CHAT } from "../src/bridge";
import { chatStub } from "../src/env";
import { runQuote, type QuoteInput, type SabreTools, type VoucherSegment } from "../src/quote/agent";
import { quoteOverrides, quotesStub } from "../src/quote/runner";
import { chatHash } from "../src/util";
import { defaultCrm } from "./apply-migrations";

const SELF = "5491100000000:7@s.whatsapp.net";
const BASE = "https://wa.test";
const worker = () => (exports as unknown as { default: Fetcher }).default;

/** CRM falso detrás del MCP: un negocio por chat + primer mensaje; registra cada llamada. */
function fakeCrm() {
  const calls: { name: string; args: Record<string, any> }[] = [];
  const negocios = new Map<string, string>();
  crmOverride.call = async (name, args) => {
    calls.push({ name, args });
    if (name === "crm_registrar_pedido") {
      const key = `${args.chat_id}|${args.primer_mensaje_id}`;
      const creado = !negocios.has(key);
      if (creado) negocios.set(key, `ref-${negocios.size + 1}`);
      return { text: JSON.stringify({ estado: "registrado", creado, referencia: negocios.get(key), codigo: `NG-27-00000${negocios.size}`, etapa: "INQUIRY" }), isError: false };
    }
    return { text: JSON.stringify({ estado: "error", error: { codigo: "X", mensaje: "?" } }), isError: true };
  };
  return { calls, negocios };
}

afterEach(() => {
  crmOverride.call = defaultCrm;
  delete classifierOverride.fn;
  delete quoteOverrides.run;
});

function classification(p: Partial<Classification> = {}): Classification {
  return {
    category: "pedido_nuevo",
    confidence: 0.9,
    relates_to_open_request: false,
    summary: "Cotizar BUE-MAD 10/03-25/03, 2 ADT",
    trip: { origin: "BUE", destinations: ["MAD"], depart_date: "2027-03-10", return_date: "2027-03-25", flexible_dates: false, adults: 2, children: null, infants: null, cabin: "economica", budget: null, preferences: ["directo"] },
    missing_info: [],
    needs_human_reason: null,
    ...p,
  };
}

let n = 0;
function msg(p: Partial<InboundMessage> = {}): InboundMessage {
  n++;
  return { id: `M${n}-${crypto.randomUUID().slice(0, 6)}`, chatJid: "5491155559000@s.whatsapp.net", isGroup: false, senderJid: "5491155559000@s.whatsapp.net", senderName: "Laura Gómez", fromMe: false, timestamp: Math.floor(Date.now() / 1000), kind: "text", text: "Quiero cotizar Madrid", source: "notify", ...p };
}

async function connectGateway() {
  const res = await worker().fetch(`${BASE}/bridge`, { headers: { upgrade: "websocket", [AUTH_HEADER]: await signHandshake("b".repeat(64)) } });
  const ws = res.webSocket!;
  ws.accept();
  const inbox: WorkerFrame[] = [];
  const send = (f: GatewayFrame) => ws.send(JSON.stringify(f));
  ws.addEventListener("message", (e) => {
    if (typeof e.data !== "string" || e.data.includes('"hb_ack"')) return;
    const f = JSON.parse(e.data) as WorkerFrame;
    inbox.push(f);
    if (f.t === "send") send({ t: "sent", cmdId: f.cmdId, waMessageId: `W-${f.cmdId}` });
  });
  send({ t: "hello", v: 1, gatewayVersion: "test", status: "open", selfJid: SELF });
  const waitAck = async () => {
    for (let i = 0; i < 100; i++) {
      const k = inbox.findIndex((f) => f.t === "ack");
      if (k >= 0) return inbox.splice(k, 1);
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error("sin ack");
  };
  const deliver = async (m: InboundMessage) => {
    send({ t: "msg", eid: `e-${m.id}`, message: m });
    await waitAck();
  };
  return { deliver, inbox };
}

const chatOf = async (jid: string) => chatStub(env, await chatHash(env.HASH_KEY, jid));
const row = (id: number) => env.DB.prepare("SELECT * FROM requests WHERE id = ?").bind(id).first<Record<string, unknown>>();

describe("pedido de WhatsApp → CRM", () => {
  beforeEach(() => {
    // El clasificador devuelve lo que diga cada prueba.
  });

  it("abre el negocio con chat + primer mensaje, lo continúa con la misma clave y un pedido nuevo del chat es otro negocio", async () => {
    const crm = fakeCrm();
    let next = classification();
    classifierOverride.fn = async () => ({ result: next, inputTokens: 1, outputTokens: 1 });
    const gw = await connectGateway();
    const jid = "5491155559001@s.whatsapp.net";
    const m1 = msg({ chatJid: jid, senderJid: jid, text: "Hola!" });
    await gw.deliver(m1);
    await gw.deliver(msg({ chatJid: jid, senderJid: jid, text: "Quiero cotizar Madrid para 2 del 10 al 25 de marzo" }));
    const first = (await (await chatOf(jid)).processBatch()) as { requestId: number };

    expect(crm.calls).toHaveLength(1);
    expect(crm.calls[0]).toEqual({
      name: "crm_registrar_pedido",
      args: {
        chat_id: jid,
        primer_mensaje_id: m1.id,
        cliente: { nombre: "Laura", apellido: "Gómez", telefono: "+5491155559001" },
        destino: "MAD",
        desde: "2027-03-10",
        hasta: "2027-03-25",
        resumen: "Cotizar BUE-MAD 10/03-25/03, 2 ADT Preferencias: directo.",
      },
    });
    const r1 = await row(first.requestId);
    expect(r1).toMatchObject({ crm_first_msg: m1.id, crm_ref: "ref-1", crm_status: "registrado" });
    // En D1 sigue sin haber teléfonos.
    expect(JSON.stringify(r1)).not.toContain("1155559001");

    // Continúa el mismo pedido: misma clave, sin pisar el resumen.
    next = classification({ category: "seguimiento_cotizacion", relates_to_open_request: true, summary: "Ahora son 3" });
    await gw.deliver(msg({ chatJid: jid, senderJid: jid, text: "Ah, somos 3" }));
    const second = (await (await chatOf(jid)).processBatch()) as { requestId: number };
    expect(second.requestId).toBe(first.requestId);
    expect(crm.calls[1]!.args).toMatchObject({ chat_id: jid, primer_mensaje_id: m1.id });
    expect(crm.calls[1]!.args).not.toHaveProperty("resumen");
    expect((await row(first.requestId))!.crm_ref).toBe("ref-1");

    // Un pedido distinto en el mismo chat: otro negocio, con su primer mensaje.
    next = classification({ summary: "Ahora Cancún en julio", trip: { ...classification().trip, destinations: ["CUN"] } });
    const m9 = msg({ chatJid: jid, senderJid: jid, text: "Otra cosa: Cancún en julio" });
    await gw.deliver(m9);
    const third = (await (await chatOf(jid)).processBatch()) as { requestId: number };
    expect(third.requestId).not.toBe(first.requestId);
    expect(crm.calls[2]!.args).toMatchObject({ chat_id: jid, primer_mensaje_id: m9.id, destino: "CUN" });
    expect((await row(third.requestId))!.crm_ref).toBe("ref-2");
  });

  it("simular: el cliente de prueba entra al CRM con datos fijos", async () => {
    expect(SIMULATED_CRM_CHAT).toBe(SIMULATED_CHAT);
    const crm = fakeCrm();
    classifierOverride.fn = async () => ({ result: classification(), inputTokens: 1, outputTokens: 1 });
    const gw = await connectGateway();
    await gw.deliver(msg({ chatJid: SIMULATED_CHAT, senderJid: SIMULATED_CHAT, senderName: "🧪 Cliente de prueba" }));
    await (await chatOf(SIMULATED_CHAT)).processBatch();
    expect(crm.calls[0]!.args).toMatchObject({ chat_id: SIMULATED_CHAT, cliente: SIMULATED_CRM_CLIENT });
  });

  it("chat con LID: la clave usa el JID canónico (teléfono)", async () => {
    const crm = fakeCrm();
    classifierOverride.fn = async () => ({ result: classification(), inputTokens: 1, outputTokens: 1 });
    const gw = await connectGateway();
    const pn = "5491155559002@s.whatsapp.net";
    const m = msg({ chatJid: "1234567890@lid", chatJidAlt: pn, senderJid: "1234567890@lid" });
    await gw.deliver(m);
    await (await chatOf(pn)).processBatch();
    expect(crm.calls[0]!.args.chat_id).toBe(pn);
  });

  it("grupos, consultas sin pedido y CRM caído no cargan nada ni frenan el pedido", async () => {
    const crm = fakeCrm();
    classifierOverride.fn = async () => ({ result: classification({ category: "consulta_comercial" }), inputTokens: 1, outputTokens: 1 });
    const gw = await connectGateway();
    const jid = "5491155559003@s.whatsapp.net";
    await gw.deliver(msg({ chatJid: jid, senderJid: jid, text: "¿Qué documentación necesito para viajar?" }));
    const r = (await (await chatOf(jid)).processBatch()) as { requestId: number };
    expect(r.requestId).toBeGreaterThan(0);
    expect(crm.calls).toHaveLength(0);

    crmOverride.call = async () => {
      throw new Error("service binding caído");
    };
    classifierOverride.fn = async () => ({ result: classification(), inputTokens: 1, outputTokens: 1 });
    const jid2 = "5491155559004@s.whatsapp.net";
    const m = msg({ chatJid: jid2, senderJid: jid2 });
    await gw.deliver(m);
    const r2 = (await (await chatOf(jid2)).processBatch()) as { status: string; requestId: number };
    expect(r2.status).toBe("classified");
    expect(await row(r2.requestId)).toMatchObject({ crm_first_msg: m.id, crm_ref: null, crm_status: "error" });
  });
});

describe("referencia del CRM → cotización", () => {
  it("la cotización recibe la referencia del pedido; si faltaba, reintenta el pedido con la misma clave", async () => {
    const crm = fakeCrm();
    const seen: QuoteInput[] = [];
    quoteOverrides.run = async (i) => {
      seen.push(i);
      return { options: [], internalSummary: "", clientDraft: "", missingForQuote: [], steps: 1, inputTokens: 1, outputTokens: 1 };
    };
    await connectGateway();
    // a) Pedido con referencia.
    const a = await env.DB.prepare("INSERT INTO requests (chat_hash, category, client_name, summary, data, crm_first_msg, crm_ref) VALUES (?, 'pedido_nuevo', 'Juan', 'BUE-MAD', '{}', 'M-a', 'ref-xyz') RETURNING id")
      .bind(crypto.randomUUID())
      .first<{ id: number }>();
    await quotesStub(env).enqueue(a!.id);
    await quotesStub(env).processNext();
    expect(seen[0]!.crmRef).toBe("ref-xyz");

    // b) Pedido cuyo registro falló al clasificar: se reintenta antes de cotizar.
    const jid = "5491155559005@s.whatsapp.net";
    const gw = await connectGateway();
    classifierOverride.fn = async () => ({ result: classification(), inputTokens: 1, outputTokens: 1 });
    crmOverride.call = async () => {
      throw new Error("caído");
    };
    const m = msg({ chatJid: jid, senderJid: jid });
    await gw.deliver(m);
    const b = (await (await chatOf(jid)).processBatch()) as { requestId: number };
    fakeCrm();
    await quotesStub(env).enqueue(b.requestId);
    await quotesStub(env).processNext();
    expect(seen[1]!.crmRef).toBe("ref-1");
    expect(await row(b.requestId)).toMatchObject({ crm_ref: "ref-1", crm_status: "registrado" });
    void crm;

    // c) Pedido directo (sin pedido de origen en el CRM): no lleva referencia.
    const c = await env.DB.prepare("INSERT INTO requests (chat_hash, category, client_name, summary, data) VALUES ('pedido-directo', 'pedido_nuevo', 'Pedido directo', 'x', '{}') RETURNING id").first<{ id: number }>();
    await quotesStub(env).enqueue(c!.id);
    await quotesStub(env).processNext();
    expect(seen[2]!.crmRef).toBeUndefined();
  });
});

// ------------------------------------------------------------------ agente: registra cada alternativa

const SEGMENTS: VoucherSegment[] = [
  { airline: "Aerolíneas Argentinas", flightNumber: "AR 1132", origin: { code: "EZE" }, destination: { code: "MAD" }, departureDate: "2027-03-10", departureTime: "13:55", arrivalDate: "2027-03-11", arrivalTime: "06:00" },
];

function scriptedClaude(turns: Record<string, unknown>[][]) {
  let i = 0;
  const f = (async (_u: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    const content = turns[i++] ?? [{ type: "text", text: "fin" }];
    return Response.json({ id: `m${i}`, type: "message", role: "assistant", model: body.model, content, stop_reason: content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } });
  }) as typeof fetch;
  return new Anthropic({ apiKey: "sk-test", fetch: f, maxRetries: 0 });
}
const tool = (id: string, name: string, input: Record<string, unknown> = {}) => ({ type: "tool_use", id, name, input });
const reg = (id: string) => tool(id, "registrar_opcion", { etiqueta: "AR", precio_por_adulto: 100, moneda: "USD", equipaje_despachado: "sin valija" });

function sabre(crmReply: (args: Record<string, unknown>) => { text: string; isError: boolean }): SabreTools & { calls: { name: string; args: Record<string, unknown> }[] } {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  return {
    calls,
    list: async () => ["sabre_vender", "sabre_cotizar", "sabre_itinerario_datos", "sabre_ignorar", "crm_registrar_cotizacion", "crm_registrar_pedido"].map((name) => ({ name, inputSchema: { type: "object", properties: {} } })),
    call: async (name, args) => {
      calls.push({ name, args });
      if (name === "sabre_itinerario_datos") return { text: JSON.stringify({ segments: SEGMENTS }), isError: false };
      if (name === "crm_registrar_cotizacion") return crmReply(args);
      if (name === "sabre_crear_reserva") return { text: "Código de confirmación: C0DE01", isError: false };
      if (name === "sabre_confirmar") return { text: "OK 0512 QWERTY", isError: false };
      return { text: `ok ${name}`, isError: false };
    },
  };
}

const BASE_INPUT: QuoteInput = { code: "NB-0001", clientName: "Juan", summary: "BUE-MAD", trip: {}, missingInfo: [], conversation: "cliente: Somos Juan Pérez", today: "2026-12-10" };
const ok = (args: Record<string, unknown>) => ({ text: JSON.stringify({ estado: "registrado", opcion: "SABRE:AR1132@20270310", importe: "2900.00", moneda: "USD", referencia: args.referencia }), isError: false });

describe("agente de cotización → CRM", () => {
  it("registra cada alternativa con la referencia del pedido (el modelo no ve las herramientas del CRM)", async () => {
    const client = scriptedClaude([[tool("a", "sabre_itinerario_datos")], [reg("b")], [tool("c", "finalizar", { resumen_interno: "", borrador_cliente: "Hola", faltantes: [] })]]);
    const s = sabre(ok);
    const r = await runQuote({ client, sabre: s }, { ...BASE_INPUT, crmRef: "ref-77" });
    expect(s.calls.filter((c) => c.name === "crm_registrar_cotizacion")).toEqual([{ name: "crm_registrar_cotizacion", args: { referencia: "ref-77", fuente: "ultima_cotizacion" } }]);
    // Se registra con los vuelos todavía vendidos (antes de sabre_ignorar).
    const names = s.calls.map((c) => c.name);
    expect(names.indexOf("crm_registrar_cotizacion")).toBeLessThan(names.lastIndexOf("sabre_ignorar"));
    expect(r.options[0]!.crm).toEqual({ estado: "registrado", opcion: "SABRE:AR1132@20270310", importe: "2900.00", moneda: "USD" });
  });

  it("después de reservar, la misma opción se actualiza con el PNR (no se vuelve a reservar)", async () => {
    const client = scriptedClaude([[tool("a", "sabre_itinerario_datos")], [reg("b")], [tool("c", "reservar_opcion", { pasajeros: [{ apellido: "Perez", nombre: "Juan" }] })], [tool("d", "finalizar", { resumen_interno: "", borrador_cliente: "", faltantes: [] })]]);
    const s = sabre(ok);
    await runQuote({ client, sabre: s }, { ...BASE_INPUT, crmRef: "ref-77", booking: { allowed: true, phone: "541152747500" } });
    const crmCalls = s.calls.filter((c) => c.name === "crm_registrar_cotizacion").map((c) => c.args);
    expect(crmCalls).toEqual([
      { referencia: "ref-77", fuente: "ultima_cotizacion" },
      { referencia: "ref-77", fuente: "reserva", localizador: "QWERTY" },
    ]);
    expect(s.calls.filter((c) => c.name === "sabre_crear_reserva")).toHaveLength(1);
  });

  it("sin referencia (cotización manual) no toca el CRM; un error del CRM no corta la cotización", async () => {
    const s1 = sabre(ok);
    await runQuote({ client: scriptedClaude([[tool("a", "sabre_itinerario_datos")], [reg("b")], [tool("c", "finalizar", { resumen_interno: "", borrador_cliente: "", faltantes: [] })]]), sabre: s1 }, BASE_INPUT);
    expect(s1.calls.map((c) => c.name)).not.toContain("crm_registrar_cotizacion");

    const s2 = sabre(() => ({ text: JSON.stringify({ estado: "error", error: { codigo: "REFERENCIA_DESCONOCIDA", mensaje: "no" } }), isError: true }));
    const r = await runQuote({ client: scriptedClaude([[tool("a", "sabre_itinerario_datos")], [reg("b")], [tool("c", "finalizar", { resumen_interno: "", borrador_cliente: "Hola", faltantes: [] })]]), sabre: s2 }, { ...BASE_INPUT, crmRef: "ref-x" });
    expect(r.options).toHaveLength(1);
    expect(r.options[0]!.crm).toMatchObject({ estado: "error", error: "REFERENCIA_DESCONOCIDA: no" });
    expect(r.clientDraft).toBe("Hola");
  });

  it("nombre visible → nombre y apellido sin inventar", () => {
    expect(splitName("Laura Gómez")).toEqual({ nombre: "Laura", apellido: "Gómez" });
    expect(splitName("María José De la Torre 🌴")).toEqual({ nombre: "María José De la", apellido: "Torre" });
    expect(splitName("Laura")).toEqual({ nombre: "Laura" });
    expect(splitName(undefined)).toEqual({});
  });
});
