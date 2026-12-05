import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { proto, type WAMessage } from "@whiskeysockets/baileys";
import { parseGatewayFrame, parseWorkerFrame, sameJid, signHandshake, verifyHandshake } from "../../shared/protocol.js";
import { useEncryptedAuthState } from "../src/auth-state.js";
import { loadConfig } from "../src/config.js";
import { decrypt, encrypt } from "../src/crypto.js";
import { maskJid } from "../src/logger.js";
import { normalizeMessage } from "../src/normalize.js";
import { Outbox } from "../src/outbox.js";
import { checkSend } from "../src/send-policy.js";

const key = randomBytes(32);
const tmp = () => mkdtemp(join(tmpdir(), "nbwa-"));
const SECRET = "s".repeat(40);
const GROUP = "120363000000000001@g.us";

describe("crypto", () => {
  it("cifra y descifra; detecta manipulación, clave o AAD distintos", () => {
    const blob = encrypt(key, "hola", "a");
    expect(decrypt(key, blob, "a").toString()).toBe("hola");
    expect(() => decrypt(randomBytes(32), blob, "a")).toThrow();
    expect(() => decrypt(key, blob, "b")).toThrow();
    const bad = Buffer.from(blob);
    bad[bad.length - 1]! ^= 1;
    expect(() => decrypt(key, bad, "a")).toThrow();
  });
});

describe("estado de sesión cifrado", () => {
  it("persiste credenciales y claves cifradas en disco", async () => {
    const dir = await tmp();
    const a = await useEncryptedAuthState(dir, key);
    expect(a.hasSession).toBe(false);
    a.state.creds.me = { id: "5491100000000:3@s.whatsapp.net", name: "x" };
    await a.saveCreds();
    await a.state.keys.set({ "pre-key": { "1": { public: Buffer.from([1, 2, 3]), private: Buffer.from([4, 5, 6]) } } });

    for (const f of await readdir(dir)) {
      const raw = await readFile(join(dir, f));
      expect(raw.includes(Buffer.from("5491100000000"))).toBe(false);
      expect(raw.subarray(0, 5).toString()).toBe("nbwa1");
    }

    const b = await useEncryptedAuthState(dir, key);
    expect(b.hasSession).toBe(true);
    expect(b.state.creds.me?.id).toBe("5491100000000:3@s.whatsapp.net");
    const k = await b.state.keys.get("pre-key", ["1", "2"]);
    expect(Buffer.from(k["1"]!.public)).toEqual(Buffer.from([1, 2, 3]));
    expect(k["2"]).toBeNull();

    await expect(useEncryptedAuthState(dir, randomBytes(32))).rejects.toThrow();
  });
});

describe("bandeja de salida", () => {
  it("guarda, lista en orden, confirma y recorta", async () => {
    const dir = await tmp();
    let dropped = 0;
    const ob = await Outbox.open<{ n: number }>(dir, key, 3, (n) => (dropped += n));
    const eids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const eid = `00000000${i}-m${i}`;
      eids.push(eid);
      await ob.put(eid, { n: i });
    }
    expect(dropped).toBe(1);
    expect((await ob.pending()).map((e) => e.frame.n)).toEqual([1, 2, 3]);
    await ob.ack([eids[2]!]);
    expect((await ob.pending()).map((e) => e.frame.n)).toEqual([1, 3]);
    await expect(ob.put("../x", { n: 9 })).rejects.toThrow();
    expect(Outbox.newEid("ABC/def")).toMatch(/^[0-9a-z]{9}-ABCdef$/);
  });
});

function wa(partial: Partial<WAMessage> & { message: proto.IMessage }): WAMessage {
  return { messageTimestamp: 1_765_000_000, ...partial } as WAMessage;
}

describe("normalización de mensajes", () => {
  it("texto 1 a 1", () => {
    const m = normalizeMessage(wa({ key: { remoteJid: "5491111111111@s.whatsapp.net", id: "A1", fromMe: false }, pushName: "Juan", message: { conversation: "Hola" } }), "notify");
    expect(m).toMatchObject({ id: "A1", isGroup: false, fromMe: false, senderJid: "5491111111111@s.whatsapp.net", senderName: "Juan", kind: "text", text: "Hola", source: "notify" });
  });

  it("grupo, cita, LID alternativo y nombre del grupo", () => {
    const m = normalizeMessage(
      wa({
        key: { remoteJid: GROUP, id: "B2", fromMe: false, participant: "123@lid", participantAlt: "5491122222222@s.whatsapp.net" } as never,
        message: { extendedTextMessage: { text: "y para marzo?", contextInfo: { stanzaId: "Q1", quotedMessage: { conversation: "Cotizame MIA" } } } },
      }),
      "append",
      { groupName: () => "Familia" },
    );
    expect(m).toMatchObject({ isGroup: true, senderJid: "123@lid", senderJidAlt: "5491122222222@s.whatsapp.net", quotedId: "Q1", quotedText: "Cotizame MIA", groupName: "Familia", source: "append" });
  });

  it("mensaje propio y foto con pie", () => {
    const m = normalizeMessage(wa({ key: { remoteJid: "5491111111111@s.whatsapp.net", id: "C3", fromMe: true }, message: { imageMessage: { caption: "pasaporte" } } }), "notify", { selfJid: "549000@s.whatsapp.net" });
    expect(m).toMatchObject({ fromMe: true, senderJid: "549000@s.whatsapp.net", kind: "image", text: "pasaporte" });
    expect(m?.senderName).toBeUndefined();
  });

  it("descarta estados, canales y mensajes de control", () => {
    expect(normalizeMessage(wa({ key: { remoteJid: "status@broadcast", id: "S" }, message: { conversation: "x" } }), "notify")).toBeNull();
    expect(normalizeMessage(wa({ key: { remoteJid: "1@newsletter", id: "N" }, message: { conversation: "x" } }), "notify")).toBeNull();
    expect(normalizeMessage(wa({ key: { remoteJid: "1@s.whatsapp.net", id: "P" }, message: { protocolMessage: { type: 0 } } }), "notify")).toBeNull();
    expect(normalizeMessage(wa({ key: { remoteJid: "1@s.whatsapp.net" }, message: { conversation: "x" } }), "notify")).toBeNull();
  });
});

describe("política de envío", () => {
  const hosts = ["wa.newbet.com.ar"];
  it("solo al grupo privado", () => {
    expect(checkSend({ t: "send", cmdId: "1", to: GROUP, text: "x" }, GROUP, hosts)).toEqual({ ok: true });
    expect(checkSend({ t: "send", cmdId: "1", to: "5491111111111@s.whatsapp.net", text: "x" }, GROUP, hosts).ok).toBe(false);
    expect(checkSend({ t: "send", cmdId: "1", to: "120363000000000002@g.us", text: "x" }, GROUP, hosts).ok).toBe(false);
    expect(checkSend({ t: "send", cmdId: "1", to: GROUP, text: "x" }, "", hosts).ok).toBe(false);
  });
  it("imágenes solo https desde hosts permitidos", () => {
    expect(checkSend({ t: "send", cmdId: "1", to: GROUP, image: { url: "https://wa.newbet.com.ar/i/1.png" } }, GROUP, hosts).ok).toBe(true);
    expect(checkSend({ t: "send", cmdId: "1", to: GROUP, image: { url: "http://wa.newbet.com.ar/i/1.png" } }, GROUP, hosts).ok).toBe(false);
    expect(checkSend({ t: "send", cmdId: "1", to: GROUP, image: { url: "https://evil.example/1.png" } }, GROUP, hosts).ok).toBe(false);
  });
});

describe("protocolo", () => {
  it("handshake HMAC válido, vencido o adulterado", async () => {
    const h = await signHandshake(SECRET);
    expect(await verifyHandshake(SECRET, h)).toBeTruthy();
    expect(await verifyHandshake("o".repeat(40), h)).toBeNull();
    expect(await verifyHandshake(SECRET, h, Date.now() + 120_000)).toBeNull();
    expect(await verifyHandshake(SECRET, h.slice(0, -1) + (h.endsWith("0") ? "1" : "0"))).toBeNull();
    expect(await verifyHandshake("corto", h)).toBeNull();
  });
  it("valida tramas", () => {
    expect(parseWorkerFrame('{"t":"send","cmdId":"c","to":"x@g.us","text":"hola"}')).toBeTruthy();
    expect(parseWorkerFrame('{"t":"send","cmdId":"c","to":"x@g.us"}')).toBeNull();
    expect(parseWorkerFrame('{"t":"exec","cmd":"rm"}')).toBeNull();
    expect(parseGatewayFrame("no json")).toBeNull();
    expect(parseGatewayFrame('{"t":"msg","eid":"e","message":{"id":"x"}}')).toBeNull();
  });
  it("compara JID sin sufijo de dispositivo", () => {
    expect(sameJid("549:12@s.whatsapp.net", "549@s.whatsapp.net")).toBe(true);
    expect(sameJid("549@s.whatsapp.net", "549@lid")).toBe(false);
  });
});

describe("configuración", () => {
  const base = { BRIDGE_URL: "wss://wa.example/bridge", BRIDGE_SECRET: SECRET, SESSION_KEY: randomBytes(32).toString("base64") };
  it("valida variables", () => {
    expect(loadConfig(base).mediaHosts).toEqual(["wa.example"]);
    expect(() => loadConfig({ ...base, BRIDGE_URL: "ws://wa.example/bridge" })).toThrow();
    expect(() => loadConfig({ ...base, BRIDGE_SECRET: "x" })).toThrow();
    expect(() => loadConfig({ ...base, PRIVATE_GROUP_JID: "549@s.whatsapp.net" })).toThrow();
    expect(loadConfig({ ...base, PAIRING_PHONE: "+54 9 11 1234-5678" }).pairingPhone).toBe("5491112345678");
    expect(loadConfig(base).pairingPhone).toBeUndefined();
    expect(() => loadConfig({ ...base, PAIRING_PHONE: "1234" })).toThrow();
  });
  it("enmascara JIDs en logs", () => {
    expect(maskJid("5491155554321:3@s.whatsapp.net")).toBe("…4321@s.whatsapp.net");
  });
});
