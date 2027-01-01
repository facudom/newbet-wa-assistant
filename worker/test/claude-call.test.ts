import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { createWithRetry } from "../src/quote/claude-call";

const OK = { id: "m", type: "message", role: "assistant", model: "x", content: [{ type: "text", text: "hola" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
const params = { model: "x", max_tokens: 10, messages: [{ role: "user" as const, content: "hola" }] };
const noSleep = async () => undefined;

describe("createWithRetry", () => {
  it("reintenta un corte de conexión y sigue", async () => {
    let n = 0;
    const client = new Anthropic({ apiKey: "x", maxRetries: 0, fetch: (async () => { if (n++ === 0) throw new TypeError("network"); return Response.json(OK); }) as typeof fetch });
    const r = await createWithRetry(client, params, undefined, noSleep);
    expect(r.content[0]).toMatchObject({ text: "hola" });
    expect(n).toBe(2);
  });

  it("no reintenta un error del pedido (400) ni pasado el tiempo", async () => {
    let n = 0;
    const bad = new Anthropic({ apiKey: "x", maxRetries: 0, fetch: (async () => { n++; return Response.json({ type: "error", error: { type: "invalid_request_error", message: "x" } }, { status: 400 }); }) as typeof fetch });
    await expect(createWithRetry(bad, params, undefined, noSleep)).rejects.toThrow();
    expect(n).toBe(1);
    const down = new Anthropic({ apiKey: "x", maxRetries: 0, fetch: (async () => { n++; throw new TypeError("network"); }) as typeof fetch });
    n = 0;
    await expect(createWithRetry(down, params, Date.now() + 1_000, noSleep)).rejects.toThrow(Anthropic.APIConnectionError);
    expect(n).toBe(1);
  });
});
