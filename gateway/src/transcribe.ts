// Transcripción de audios: el gateway baja la nota de voz y la manda al Worker (POST /transcribe),
// que decide si corresponde (lista negra, grupos, pausa) y la pasa por Whisper (Workers AI).
// No se guarda el audio ni se loguea el texto.

import { AUTH_HEADER, MAX_AUDIO_BYTES, TRANSCRIBE_META_HEADER, signHandshake, type TranscribeMeta } from "../../shared/protocol.js";

export type Transcriber = (audio: Uint8Array, mime: string, meta: TranscribeMeta) => Promise<string | undefined>;

/** wss://worker/bridge → https://worker/transcribe */
export function transcribeUrl(bridgeUrl: string): string {
  const u = new URL(bridgeUrl);
  u.protocol = u.protocol === "ws:" ? "http:" : "https:";
  u.pathname = "/transcribe";
  u.search = "";
  return u.toString();
}

export function httpTranscriber(bridgeUrl: string, secret: string, fetchImpl: typeof fetch = fetch): Transcriber {
  const url = transcribeUrl(bridgeUrl);
  return async (audio, mime, meta) => {
    if (!audio.byteLength || audio.byteLength > MAX_AUDIO_BYTES) return undefined;
    const res = await fetchImpl(url, {
      method: "POST",
      headers: {
        [AUTH_HEADER]: await signHandshake(secret),
        [TRANSCRIBE_META_HEADER]: Buffer.from(JSON.stringify(meta)).toString("base64"),
        "content-type": mime || "audio/ogg",
      },
      body: new Blob([audio as Uint8Array<ArrayBuffer>]),
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) throw new Error(`transcribe HTTP ${res.status}`);
    const body = (await res.json()) as { text?: string; skipped?: string };
    const text = body.text?.trim();
    return text || undefined;
  };
}
