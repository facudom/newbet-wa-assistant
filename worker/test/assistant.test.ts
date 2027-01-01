import Anthropic from "@anthropic-ai/sdk";
import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { AUTH_HEADER, signHandshake, type GatewayFrame, type WorkerFrame } from "../../shared/protocol";
import type { SabreTools } from "../src/quote/agent";
import { runAssistant, type AssistantInput, type OwnerActions } from "../src/quote/assistant";
import { quoteOverrides, quotesStub, splitMessage } from "../src/quote/runner";

const SELF = "5491100000000:7@s.whatsapp.net";
const GROUP = "120363000000000001@g.us";
const BASE = "https://wa.test";
const worker = () => (exports as unknown as { default: Fetcher }).default;

afterEach(() => {
  delete quoteOverrides.assistant;
  delete quoteOverrides.sabre;
});

type Block = Record<string, unknown>;
function scriptedClaude(turns: Block[][]) {
  const bodies: Record<string, any>[] = [];
  const fakeFetch = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    const content = turns[bodies.length - 1] ?? [{ type: "text", text: "fin" }];
    return new Response(
      JSON.stringify({
        id: `msg_${bodies.length}`, type: "message", role: "assistant", model: body.model, content,
        stop_reason: content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn", stop_sequence: null,
        usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  return { client: new Anthropic({ apiKey: "sk-test", fetch: fakeFetch, maxRetries: 0 }), bodies };
}
const tool = (id: string, name: string, input: Record<string, unknown> = {}) => ({ type: "tool_use", id, name, input });

function fakeSabre(): SabreTools & { calls: { name: string; args: Record<string, unknown> }[] } {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const names = ["sabre_disponibilidad", "sabre_ver_pnr", "sabre_ignorar", "sabre_comando", "sabre_crear_reserva", "sabre_confirmar", "sabre_emitir", "sabre_cancelar_reserva"];
  return {
    calls,
    list: async () => names.map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {} } })),
    call: async (name, args) => {
      calls.push({ name, args });
      if (name === "sabre_comando" && args.comando === "ER") return { text: "Vista previa: cerrar transacción\nCódigo de confirmación: er777", isError: false };
      if (name === "sabre_itinerario_datos") return { text: JSON.stringify({ segments: [{ flightNumber: "AA 900", origin: { code: "EZE" }, destination: { code: "MIA" }, departureDate: "2026-12-20", departureTime: "21:35", arrivalDate: "2026-12-21", arrivalTime: "05:25" }] }), isError: false };
      if (name === "sabre_crear_reserva") return { text: "Vista previa…\nCódigo de confirmación: abc123", isError: false };
      if (name === "sabre_confirmar") return { text: "OK 0512 XYZABC", isError: false };
      return { text: `ok ${name}`, isError: false };
    },
  };
}

const actions: OwnerActions = {
  listRequests: async () => "NB-0007 · Juan · cotizado · BUE-MAD",
  getRequest: async (c) => `detalle ${c}`,
  quoteRequest: async (c) => `${c} en cola`,
  newQuote: async () => "NB-0009 creado",
  registerInCrm: async (c) => `${c} registrado en el CRM. Referencia: crm-1`,
  sendItineraryImage: async (segs, caption) => (images.push({ n: segs.length, caption }), "Imagen enviada al grupo."),
};
const images: { n: number; caption: string }[] = [];
const INPUT: AssistantInput = { text: "qué vuelos hay a Miami el 20/12?", history: [], today: "2026-12-08", agencyPhone: "541100000000" };

describe("asistente del grupo", () => {
  it("consulta Sabre y contesta dejando el área como está (sigue en el próximo mensaje); no ofrece emitir", async () => {
    const { client, bodies } = scriptedClaude([
      [tool("t1", "sabre_disponibilidad", { origen: "BUE", destino: "MIA", fecha: "2026-12-20" })],
      [tool("t2", "sabre_emitir", {})],
      [{ type: "text", text: "Hay AA 900 a las 21:35." }],
    ]);
    const sabre = fakeSabre();
    const r = await runAssistant({ client, sabre, actions }, INPUT);
    const offered = (bodies[0]!.tools as { name: string }[]).map((t) => t.name);
    expect(offered).not.toContain("sabre_emitir");
    expect(offered).toContain("sabre_cancelar_reserva");
    expect(offered).toEqual(expect.arrayContaining(["sabre_disponibilidad", "sabre_ver_pnr", "listar_pedidos", "cotizar_pedido"]));
    expect(sabre.calls.map((c) => c.name)).toEqual(["sabre_disponibilidad"]);
    expect(r.transcript.at(-1)!.role).toBe("assistant");
    expect(r.reply).toBe("Hay AA 900 a las 21:35.");
  });

  it("solo confirma la reserva nueva que preparó en esta consulta", async () => {
    const { client } = scriptedClaude([
      [tool("t1", "sabre_confirmar", { codigo: "otro" })],
      [tool("t2", "sabre_crear_reserva", { pasajeros: [{ apellido: "PEREZ", nombre: "JUAN" }] })],
      [tool("t3", "sabre_confirmar", { codigo: "abc123" })],
      [{ type: "text", text: "Reservado XYZABC" }],
    ]);
    const sabre = fakeSabre();
    const r = await runAssistant({ client, sabre, actions }, INPUT);
    expect(sabre.calls.filter((c) => c.name === "sabre_confirmar").map((c) => c.args.codigo)).toEqual(["abc123"]);
    expect(r.bookings).toEqual(["XYZABC"]);
  });

  it("modifica una reserva existente: edita por terminal y confirma el ER de esta consulta", async () => {
    const { client } = scriptedClaude([
      [tool("t1", "sabre_comando", { comando: "*ABCDEF" })],
      [tool("t2", "sabre_comando", { comando: "91152747500-A" }), tool("t3", "sabre_comando", { comando: "6AW" })],
      [tool("t4", "sabre_comando", { comando: "ER" })],
      [tool("t5", "sabre_confirmar", { codigo: "er777" })],
      [{ type: "text", text: "Listo, agregué el teléfono a ABCDEF." }],
    ]);
    const sabre = fakeSabre();
    const r = await runAssistant({ client, sabre, actions }, { ...INPUT, text: "agregale el teléfono 1152747500 a ABCDEF" });
    expect(sabre.calls.map((c) => c.name)).toEqual(["sabre_comando", "sabre_comando", "sabre_comando", "sabre_comando", "sabre_confirmar"]);
    expect(r.reply).toContain("ABCDEF");
  });

  it("cancela solo una reserva cuyo localizador escribió Facundo", async () => {
    const { client } = scriptedClaude([
      [tool("t1", "sabre_cancelar_reserva", { localizador: "ZZZZZZ" })],
      [tool("t2", "sabre_cancelar_reserva", { localizador: "cugzkk" })],
      [tool("t3", "sabre_confirmar", { codigo: "cx1" })],
      [{ type: "text", text: "Cancelada CUGZKK." }],
    ]);
    const sabre = fakeSabre();
    const base = sabre.call;
    sabre.call = async (name, args) => (name === "sabre_cancelar_reserva" ? (sabre.calls.push({ name, args }), { text: "Código de confirmación: cx1", isError: false }) : base(name, args));
    const r = await runAssistant({ client, sabre, actions }, { ...INPUT, text: "cancelá la CUGZKK" });
    expect(sabre.calls.filter((c) => c.name === "sabre_cancelar_reserva").map((c) => c.args.localizador)).toEqual(["cugzkk"]);
    expect(sabre.calls.map((c) => c.name)).toContain("sabre_confirmar");
    expect(r.reply).toContain("CUGZKK");
  });

  it("si se corta la conexión con Claude, avisa lo que ya quedó grabado", async () => {
    let n = 0;
    const flaky = new Anthropic({
      apiKey: "x",
      maxRetries: 0,
      fetch: (async (_u: unknown, init?: RequestInit) => {
        n++;
        if (n > 3) throw new TypeError("network down");
        const content = [
          [tool("t1", "sabre_crear_reserva", { pasajeros: [{ apellido: "PEREZ", nombre: "JUAN" }] })],
          [tool("t2", "sabre_confirmar", { codigo: "abc123" })],
          [tool("t3", "sabre_disponibilidad", {})],
        ][n - 1];
        const body = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ id: "m", type: "message", role: "assistant", model: body.model, content, stop_reason: "tool_use", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }), { headers: { "content-type": "application/json" } });
      }) as typeof fetch,
    });
    const sabre = fakeSabre();
    const r = await runAssistant({ client: flaky, sabre, actions, deadline: Date.now() + 20_000 }, INPUT);
    expect(r.interrupted).toBe(true);
    expect(r.reply).toContain("XYZABC");
    // El área queda como estaba para poder seguir; la memoria guarda el intercambio terminado en respuesta.
    expect(sabre.calls.map((c) => c.name)).not.toContain("sabre_ignorar");
    expect(r.transcript.at(-1)).toMatchObject({ role: "assistant" });
  });

  it("recuerda las pantallas de Sabre del mensaje anterior (como la charla en Claude)", async () => {
    const first = scriptedClaude([
      [tool("t1", "sabre_disponibilidad", { origen: "PDP", destino: "AEP", fecha: "2026-12-27" })],
      [{ type: "text", text: "Opción 2: G3 7223 16:15." }],
    ]);
    const sabre = fakeSabre();
    const r1 = await runAssistant({ client: first.client, sabre, actions }, INPUT);
    const second = scriptedClaude([[{ type: "text", text: "Vendido." }]]);
    await runAssistant({ client: second.client, sabre, actions }, { ...INPUT, text: "reservá la 2", transcript: r1.transcript });
    const msgs = second.bodies[0]!.messages as { role: string; content: unknown }[];
    expect(msgs.length).toBe(5);
    expect(JSON.stringify(msgs[2]!.content)).toContain("tool_result");
    expect(JSON.stringify(msgs.at(-1)!.content)).toContain("reservá la 2");
  });

  it("manda la imagen del itinerario del área de trabajo o de una reserva", async () => {
    images.length = 0;
    const { client, bodies } = scriptedClaude([
      [tool("t1", "enviar_imagen", { localizador: "", titulo: "Opcion 1 · American directo" })],
      [tool("t2", "enviar_imagen", { localizador: "abcdef", titulo: "Reserva ABCDEF" })],
      [{ type: "text", text: "Te mandé las imágenes." }],
    ]);
    const sabre = fakeSabre();
    await runAssistant({ client, sabre, actions }, INPUT);
    expect((bodies[0]!.tools as { name: string }[]).map((t) => t.name)).toContain("enviar_imagen");
    expect(sabre.calls.filter((c) => c.name === "sabre_itinerario_datos").map((c) => c.args)).toEqual([{}, { localizador: "ABCDEF" }]);
    expect(images).toEqual([{ n: 1, caption: "Opcion 1 · American directo" }, { n: 1, caption: "Reserva ABCDEF" }]);
  });

  it("parte los mensajes largos", () => {
    const parts = splitMessage(`${"a".repeat(3000)}\n\n${"b".repeat(3000)}`);
    expect(parts).toHaveLength(2);
    expect(parts.every((p) => p.length <= 3500)).toBe(true);
  });

  it("un mensaje libre en el grupo llega al asistente y la respuesta vuelve al grupo, con memoria", async () => {
    const gw = await connectGateway();
    const seen: AssistantInput[] = [];
    quoteOverrides.assistant = async (i, a) => {
      seen.push(i);
      return { reply: `Respuesta ${seen.length}: ${await a.listRequests()}`.slice(0, 40), steps: 1, inputTokens: 1, outputTokens: 1, bookings: [], transcript: [] };
    };
    const msg = (id: string, text: string) =>
      gw.send({ t: "msg", eid: `e-${id}`, message: { id, chatJid: GROUP, isGroup: true, senderJid: SELF, fromMe: true, timestamp: Math.floor(Date.now() / 1000), kind: "text", text, source: "notify" } });

    msg("A1", "fijate el PNR ABCDEF y decime los horarios");
    const [ack] = await gw.sends(1);
    expect(ack!.text).toContain("Lo veo");
    expect(await quotesStub(env).pendingAsks()).toBe(1);
    await quotesStub(env).processNext();
    const [reply] = await gw.sends(1);
    expect(reply!.to).toBe(GROUP);
    expect(reply!.text).toContain("Respuesta 1");
    expect(seen[0]!.text).toBe("fijate el PNR ABCDEF y decime los horarios");

    // "dale" sin pregunta de lista negra pendiente también va al asistente, con lo anterior como memoria.
    msg("A2", "dale");
    await gw.sends(1);
    await quotesStub(env).processNext();
    await gw.sends(1);
    expect(seen[1]!.text).toBe("dale");
    expect(seen[1]!.history.map((h) => h.role)).toEqual(["user", "assistant"]);
  });
});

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
  const sends = async (count: number, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const got = inbox.filter((f) => f.t === "send");
      if (got.length >= count) {
        for (const f of got) inbox.splice(inbox.indexOf(f), 1);
        return got as Extract<WorkerFrame, { t: "send" }>[];
      }
      if (Date.now() > deadline) throw new Error(`esperaba ${count} envíos, llegaron ${got.length}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  return { send, sends };
}
