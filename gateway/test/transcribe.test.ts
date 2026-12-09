import { describe, expect, it } from "vitest";
import { AUTH_HEADER, TRANSCRIBE_META_HEADER, verifyHandshake } from "../../shared/protocol.js";
import { httpTranscriber, transcribeUrl } from "../src/transcribe.js";

describe("transcripción", () => {
  it("arma la URL del Worker a partir del bridge", () => {
    expect(transcribeUrl("wss://w.example.dev/bridge")).toBe("https://w.example.dev/transcribe");
    expect(transcribeUrl("ws://localhost:8787/bridge")).toBe("http://localhost:8787/transcribe");
  });

  it("manda el audio firmado con los datos del chat y devuelve el texto", async () => {
    const secret = "s".repeat(40);
    let seen: Request | undefined;
    const t = httpTranscriber("wss://w.example.dev/bridge", secret, (async (url: string, init: RequestInit) => {
      seen = new Request(url, init);
      return new Response(JSON.stringify({ text: " hola " }), { headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch);
    const meta = { chatJid: "1@s.whatsapp.net", isGroup: false, senderJid: "1@s.whatsapp.net", fromMe: false, kind: "audio" as const, source: "notify" as const };
    expect(await t(new Uint8Array([1, 2, 3]), "audio/ogg", meta)).toBe("hola");
    expect(await verifyHandshake(secret, seen!.headers.get(AUTH_HEADER))).toBeTruthy();
    expect(JSON.parse(Buffer.from(seen!.headers.get(TRANSCRIBE_META_HEADER)!, "base64").toString())).toEqual(meta);
    expect((await seen!.arrayBuffer()).byteLength).toBe(3);
    // Audios vacíos o enormes no se mandan.
    expect(await t(new Uint8Array(), "audio/ogg", meta)).toBeUndefined();
  });
});
