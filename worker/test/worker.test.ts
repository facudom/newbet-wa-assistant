import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { AUTH_HEADER, signHandshake, type GatewayFrame, type InboundMessage, type WorkerFrame } from "../../shared/protocol";
import { routeMessage } from "../src/routing";

const GROUP = "120363000000000001@g.us";
const SELF = "5491100000000:7@s.whatsapp.net";
const ADMIN = { authorization: `Bearer ${"a".repeat(64)}` };
const BASE = "https://wa.test";

const worker = () => (exports as unknown as { default: Fetcher }).default;

function msg(p: Partial<InboundMessage> = {}): InboundMessage {
  return {
    id: `M${crypto.randomUUID().slice(0, 8)}`,
    chatJid: "5491111111111@s.whatsapp.net",
    isGroup: false,
    senderJid: "5491111111111@s.whatsapp.net",
    fromMe: false,
    timestamp: Math.floor(Date.now() / 1000),
    kind: "text",
    text: "Hola, quiero cotizar BUE-MIA",
    source: "notify",
    ...p,
  };
}

/** Conecta un gateway falso y junta lo que le manda el Worker. */
async function handshakeStatus(secret: string): Promise<number> {
  const res = await worker().fetch(`${BASE}/bridge`, { headers: { upgrade: "websocket", [AUTH_HEADER]: await signHandshake(secret) } });
  return res.status;
}

async function connectGateway(secret = "b".repeat(64)) {
  const res = await worker().fetch(`${BASE}/bridge`, { headers: { upgrade: "websocket", [AUTH_HEADER]: await signHandshake(secret) } });
  if (res.status !== 101 || !res.webSocket) throw new Error(`sin conexión: ${res.status}`);
  const ws = res.webSocket;
  ws.accept();
  const inbox: WorkerFrame[] = [];
  const waiters: Array<() => void> = [];
  ws.addEventListener("message", (e) => {
    if (typeof e.data === "string" && !e.data.includes('"hb_ack"')) inbox.push(JSON.parse(e.data) as WorkerFrame);
    waiters.splice(0).forEach((w) => w());
  });
  const send = (f: GatewayFrame) => ws.send(JSON.stringify(f));
  const next = async <T extends WorkerFrame["t"]>(t: T, timeoutMs = 2000): Promise<Extract<WorkerFrame, { t: T }>> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const i = inbox.findIndex((f) => f.t === t);
      if (i >= 0) return inbox.splice(i, 1)[0] as Extract<WorkerFrame, { t: T }>;
      if (Date.now() > deadline) throw new Error(`timeout esperando ${t}`);
      await new Promise<void>((r) => {
        waiters.push(r);
        setTimeout(r, 50);
      });
    }
  };
  return { ws, send, next, inbox };
}

async function routes(): Promise<Record<string, string>> {
  const { results } = await env.DB.prepare("SELECT message_id, route FROM inbound_log").all<{ message_id: string; route: string }>();
  return Object.fromEntries(results.map((r: { message_id: string; route: string }) => [r.message_id, r.route]));
}

describe("rutas HTTP", () => {
  it("health público, admin protegido, bridge exige handshake", async () => {
    expect((await worker().fetch(`${BASE}/health`)).status).toBe(200);
    expect((await worker().fetch(`${BASE}/admin/status`)).status).toBe(401);
    expect((await worker().fetch(`${BASE}/admin/status`, { headers: { authorization: "Bearer x" } })).status).toBe(401);
    expect((await worker().fetch(`${BASE}/admin/status`, { headers: ADMIN })).status).toBe(200);
    expect(await handshakeStatus("x".repeat(64))).toBe(401);
    expect((await worker().fetch(`${BASE}/bridge`, { headers: { upgrade: "websocket" } })).status).toBe(401);
  });
});

describe("puente con el gateway", () => {
  it("confirma, deduplica y registra sin texto", async () => {
    const gw = await connectGateway();
    gw.send({ t: "hello", v: 1, gatewayVersion: "test", status: "open", selfJid: SELF });

    const m = msg();
    gw.send({ t: "msg", eid: "e1", message: m });
    expect((await gw.next("ack")).eids).toEqual(["e1"]);
    gw.send({ t: "msg", eid: "e1b", message: m }); // reenvío del mismo mensaje
    expect((await gw.next("ack")).eids).toEqual(["e1b"]);

    const { results } = await env.DB.prepare("SELECT * FROM inbound_log WHERE message_id = ?").bind(m.id).all<Record<string, unknown>>();
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ route: "candidate", from_me: 0, is_group: 0, kind: "text" });
    // Ni el texto ni el teléfono quedan guardados.
    const dump = JSON.stringify(results);
    expect(dump).not.toContain("BUE-MIA");
    expect(dump).not.toContain("5491111111111");

    const st = (await (await worker().fetch(`${BASE}/admin/status`, { headers: ADMIN })).json()) as { gatewayConnected: boolean; whatsapp: string };
    expect(st).toMatchObject({ gatewayConnected: true, whatsapp: "open" });
  });

  it("envía solo al grupo privado y no se procesa a sí mismo", async () => {
    const gw = await connectGateway();
    gw.send({ t: "hello", v: 1, gatewayVersion: "test", status: "open", selfJid: SELF });

    const r = await worker().fetch(`${BASE}/admin/ping`, { method: "POST", headers: ADMIN, body: JSON.stringify({ text: "prueba" }) });
    expect(r.status).toBe(202);
    const cmd = await gw.next("send");
    expect(cmd.to).toBe(GROUP);
    expect(cmd.text).toBe("prueba");

    gw.send({ t: "sent", cmdId: cmd.cmdId, waMessageId: "OWN1" });
    // El eco de nuestro propio mensaje no se procesa.
    gw.send({ t: "msg", eid: "e2", message: msg({ id: "OWN1", chatJid: GROUP, isGroup: true, fromMe: true, senderJid: SELF }) });
    await gw.next("ack");
    expect((await routes())["OWN1"]).toBeUndefined();

    // Una instrucción tuya en el grupo sí.
    gw.send({ t: "msg", eid: "e3", message: msg({ id: "CMD1", chatJid: GROUP, isGroup: true, fromMe: true, senderJid: SELF, text: "Priorizá directos" }) });
    await gw.next("ack");
    expect((await routes())["CMD1"]).toBe("owner_command");
  });

  it("guarda envíos si el gateway está desconectado y los manda al volver", async () => {
    const r = await worker().fetch(`${BASE}/admin/ping`, { method: "POST", headers: ADMIN, body: "{}" });
    expect(r.status).toBe(202);
    const gw = await connectGateway();
    gw.send({ t: "hello", v: 1, gatewayVersion: "test", status: "open", selfJid: SELF });
    const cmd = await gw.next("send");
    expect(cmd.to).toBe(GROUP);
  });

  it("pausa general y exclusiones", async () => {
    const gw = await connectGateway();
    gw.send({ t: "hello", v: 1, gatewayVersion: "test", status: "open", selfJid: SELF });

    const ex = await worker().fetch(`${BASE}/admin/exclusions`, {
      method: "POST",
      headers: ADMIN,
      body: JSON.stringify({ jid: "5492222222222@s.whatsapp.net", label: "Mamá" }),
    });
    expect(ex.status).toBe(200);
    gw.send({ t: "msg", eid: "x1", message: msg({ id: "EXC1", chatJid: "5492222222222@s.whatsapp.net", senderJid: "5492222222222@s.whatsapp.net" }) });
    await gw.next("ack");
    expect((await routes())["EXC1"]).toBe("excluded");

    expect((await worker().fetch(`${BASE}/admin/pause`, { method: "POST", headers: ADMIN })).status).toBe(200);
    gw.send({ t: "msg", eid: "p1", message: msg({ id: "PAU1" }) });
    await gw.next("ack");
    expect((await routes())["PAU1"]).toBe("paused");
    gw.send({ t: "msg", eid: "p2", message: msg({ id: "PAU2", chatJid: GROUP, isGroup: true, fromMe: true, senderJid: SELF }) });
    await gw.next("ack");
    expect((await routes())["PAU2"]).toBe("owner_command");
    await worker().fetch(`${BASE}/admin/resume`, { method: "POST", headers: ADMIN });

    const audit = (await (await worker().fetch(`${BASE}/admin/audit`, { headers: ADMIN })).json()) as { action: string }[];
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(["pause", "resume", "exclusion_add"]));
  });

  it("descarta tramas inválidas sin confirmar", async () => {
    const gw = await connectGateway();
    gw.ws.send('{"t":"msg","eid":"bad","message":{"id":1}}');
    gw.ws.send("no es json");
    await expect(gw.next("ack", 300)).rejects.toThrow();
  });
});

describe("ruteo", () => {
  const ctx = { privateGroupJid: GROUP, ownerJids: [SELF] };
  it("clasifica sin leer el texto", () => {
    expect(routeMessage(msg(), ctx)).toBe("candidate");
    expect(routeMessage(msg({ fromMe: true }), ctx)).toBe("own_context");
    expect(routeMessage(msg({ kind: "sticker" }), ctx)).toBe("ignored");
    expect(routeMessage(msg({ chatJid: GROUP, isGroup: true, fromMe: true }), ctx)).toBe("owner_command");
    // Un tercero dentro del grupo privado no puede dar instrucciones.
    expect(routeMessage(msg({ chatJid: GROUP, isGroup: true, senderJid: "5493333333333@s.whatsapp.net" }), ctx)).toBe("ignored");
    // Tu cuenta desde otro dispositivo (sufijo distinto) sí.
    expect(routeMessage(msg({ chatJid: GROUP, isGroup: true, senderJid: "5491100000000:9@s.whatsapp.net" }), ctx)).toBe("owner_command");
  });
});
