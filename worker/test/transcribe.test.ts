import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { AUTH_HEADER, TRANSCRIBE_META_HEADER, signHandshake, type GatewayFrame, type TranscribeMeta, type WorkerFrame } from "../../shared/protocol";
import { quoteOverrides, quotesStub } from "../src/quote/runner";
import { transcribeOverrides } from "../src/transcribe";
import { chatHash } from "../src/util";

const SELF = "5491100000000:7@s.whatsapp.net";
const GROUP = "120363000000000001@g.us";
const BASE = "https://wa.test";
const worker = () => (exports as unknown as { default: Fetcher }).default;

afterEach(() => {
  delete transcribeOverrides.run;
  delete quoteOverrides.assistant;
});

async function post(meta: TranscribeMeta, auth = true) {
  return worker().fetch(`${BASE}/transcribe`, {
    method: "POST",
    headers: {
      ...(auth ? { [AUTH_HEADER]: await signHandshake("b".repeat(64)) } : {}),
      [TRANSCRIBE_META_HEADER]: btoa(JSON.stringify(meta)),
      "content-type": "audio/ogg",
    },
    body: new Uint8Array([1, 2, 3, 4]),
  });
}

const client = (jid: string): TranscribeMeta => ({ chatJid: jid, isGroup: false, senderJid: jid, fromMe: false, kind: "audio", source: "notify" });

describe("transcripción de audios", () => {
  it("transcribe el audio de un cliente y nunca uno de la lista negra", async () => {
    const calls: number[] = [];
    transcribeOverrides.run = async (a) => (calls.push(a.byteLength), "quiero ir a Miami el 20 de diciembre");

    expect((await post(client("5491155550001@s.whatsapp.net"), false)).status).toBe(401);

    const ok = await post(client("5491155550001@s.whatsapp.net"));
    expect(await ok.json()).toEqual({ text: "quiero ir a Miami el 20 de diciembre" });

    const blocked = "5491155550002@s.whatsapp.net";
    await env.DB.prepare("INSERT INTO exclusions (chat_hash, label) VALUES (?, 'x')").bind(await chatHash(env.HASH_KEY, blocked)).run();
    expect(await (await post(client(blocked))).json()).toEqual({ skipped: "skipped" });
    // Grupos que no incluiste tampoco.
    expect(await (await post({ ...client("120363999999999999@g.us"), isGroup: true, senderJid: "5491155550003@s.whatsapp.net" })).json()).toEqual({ skipped: "skipped" });
    expect(calls).toEqual([4]);
  });

  it("audio reenviado al grupo: contesta solo con la transcripción; grabado por vos: también va al asistente", async () => {
    const gw = await connectGateway();
    const asked: string[] = [];
    quoteOverrides.assistant = async (i) => (asked.push(i.text), { reply: "ok", steps: 0, inputTokens: 0, outputTokens: 0, bookings: [], transcript: [] });
    const audio = (id: string, forwarded: boolean) =>
      gw.send({
        t: "msg",
        eid: `e-${id}`,
        message: { id, chatJid: GROUP, isGroup: true, senderJid: SELF, fromMe: true, timestamp: Math.floor(Date.now() / 1000), kind: "audio", text: "hola, cotizame Madrid", transcribed: true, ...(forwarded ? { forwarded: true } : {}), source: "notify" },
      });

    audio("AU1", true);
    const [t1] = await gw.sends(1);
    expect(t1!.text).toBe("🎤 *Transcripción:*\nhola, cotizame Madrid");
    expect(await quotesStub(env).pendingAsks()).toBe(0);

    audio("AU2", false);
    const [t2, ack] = await gw.sends(2);
    expect(t2!.text).toContain("Transcripción");
    expect(ack!.text).toContain("Lo veo");
    expect(await quotesStub(env).pendingAsks()).toBe(1);
    await quotesStub(env).processNext();
    expect(asked).toEqual(["hola, cotizame Madrid"]);
    await gw.sends(1);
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

import { blacklistPhone } from "../src/bridge";

describe("lista negra por número", () => {
  it("entiende los formatos de número", () => {
    expect(blacklistPhone("lista negra +54 9 11 5349-5987")).toBe("5491153495987");
    expect(blacklistPhone("agregá a la lista negra 11 5349 5987")).toBe("5491153495987");
    expect(blacklistPhone("lista negra 54 11 5349 5987")).toBe("5491153495987");
    expect(blacklistPhone("lista negra")).toBeUndefined();
  });

  it("agrega desde el grupo y ya no se procesan sus mensajes", async () => {
    const gw = await connectGateway();
    gw.send({
      t: "msg",
      eid: "e-bl1",
      message: { id: "BL1", chatJid: GROUP, isGroup: true, senderJid: SELF, fromMe: true, timestamp: Math.floor(Date.now() / 1000), kind: "text", text: "Agregá a la lista negra +54 9 11 5349-5987", source: "notify" },
    });
    const [r] = await gw.sends(1);
    expect(r!.text).toContain("+5491153495987");
    expect(r!.text).toContain("quedó en la lista negra");
    const hash = await chatHash(env.HASH_KEY, "5491153495987@s.whatsapp.net");
    expect(await env.DB.prepare("SELECT 1 FROM exclusions WHERE chat_hash = ?").bind(hash).first()).toBeTruthy();
    const res = await post({ chatJid: "5491153495987@s.whatsapp.net", isGroup: false, senderJid: "5491153495987@s.whatsapp.net", fromMe: false, kind: "audio", source: "notify" });
    expect(await res.json()).toEqual({ skipped: "skipped" });
  });
});
