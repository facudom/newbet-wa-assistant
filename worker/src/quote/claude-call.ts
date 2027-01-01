// Llamada a Claude con reintentos propios, pensada para correr dentro del tope de tiempo de la alarma.
// El SDK queda con maxRetries 0: acá se reintentan los cortes de conexión, los 429/5xx y la sobrecarga (529)
// con espera creciente, siempre que quede tiempo antes del límite. Un timeout se reintenta una sola vez.

import Anthropic from "@anthropic-ai/sdk";

const WAITS_MS = [2_000, 6_000, 15_000, 30_000];

export function isRetryable(err: unknown): boolean {
  if (err instanceof Anthropic.APIConnectionError) return true; // incluye APIConnectionTimeoutError
  if (err instanceof Anthropic.APIError) return err.status === 429 || err.status === 529 || (err.status ?? 0) >= 500;
  return false;
}

export async function createWithRetry(
  client: Anthropic,
  params: Anthropic.Beta.MessageCreateParamsNonStreaming,
  deadline?: number,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<Anthropic.Beta.BetaMessage> {
  let timeouts = 0;
  for (let attempt = 0; ; attempt++) {
    try {
      return await client.beta.messages.create(params);
    } catch (err) {
      const wait = WAITS_MS[attempt];
      if (err instanceof Anthropic.APIConnectionTimeoutError) timeouts++;
      const outOfTime = deadline !== undefined && Date.now() + (wait ?? 0) + 30_000 > deadline;
      if (!isRetryable(err) || wait === undefined || timeouts > 1 || outOfTime) throw err;
      await sleep(wait);
    }
  }
}
