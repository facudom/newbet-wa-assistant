// Transcripción de notas de voz con Whisper (Workers AI, en la misma cuenta de Cloudflare).
// Sin Claude: no gasta tokens. El audio no se guarda y el texto no va a los logs.

import type { Env } from "./env";

export const WHISPER_MODEL = "@cf/openai/whisper-large-v3-turbo";

/** Contexto para que Whisper escriba bien los términos de la agencia. */
const PROMPT = "Agencia de viajes New Bet. Vuelos, pasajes, ida y vuelta, Aeroparque, Ezeiza, valija, equipaje, económica, business, Sabre.";

/** Punto de reemplazo para pruebas. */
export const transcribeOverrides: { run?: (audio: Uint8Array) => Promise<string> } = {};

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export async function transcribeAudio(env: Env, audio: Uint8Array): Promise<string> {
  if (transcribeOverrides.run) return transcribeOverrides.run(audio);
  const out = (await env.AI.run(WHISPER_MODEL, {
    audio: toBase64(audio),
    language: "es",
    initial_prompt: PROMPT,
    vad_filter: true,
  } as never)) as { text?: string };
  return (out.text ?? "").trim();
}
