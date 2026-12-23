import { describe, expect, it } from "vitest";
import { shouldAutoQuote } from "../src/chat";
import type { Classification } from "../src/classifier";
import { McpClient } from "../src/sabre/mcp-client";

const trip = (t: Partial<Classification["trip"]> = {}): Classification["trip"] => ({
  origin: "BUE",
  destinations: ["MIA"],
  depart_date: "2027-03-10",
  return_date: "2027-03-20",
  flexible_dates: false,
  adults: 2,
  children: null,
  infants: null,
  cabin: null,
  budget: null,
  preferences: [],
  ...t,
});
const cls = (category: Classification["category"], t?: Partial<Classification["trip"]>): Classification => ({
  category,
  confidence: 0.9,
  relates_to_open_request: true,
  summary: "x",
  trip: trip(t),
  missing_info: [],
  needs_human_reason: null,
});
const prev = (t?: Partial<Classification["trip"]>) => ({ data: JSON.stringify({ trip: trip(t) }) });

describe("cotización automática", () => {
  it("pedido nuevo con destino y fecha: cotiza", () => {
    expect(shouldAutoQuote(cls("pedido_nuevo"))).toBe(true);
    expect(shouldAutoQuote(cls("pedido_nuevo", { depart_date: null }))).toBe(false);
  });
  it("actualización con otro viaje: cotiza; con el mismo viaje: no", () => {
    expect(shouldAutoQuote(cls("seguimiento_cotizacion", { destinations: ["MAD"] }), prev())).toBe(true);
    expect(shouldAutoQuote(cls("pedido_nuevo", { depart_date: "2027-04-01" }), prev())).toBe(true);
    expect(shouldAutoQuote(cls("seguimiento_cotizacion", { adults: 3 }), prev())).toBe(true);
    expect(shouldAutoQuote(cls("seguimiento_cotizacion"), prev())).toBe(false);
  });
  it("una actualización que recién trae la fecha cotiza", () => {
    expect(shouldAutoQuote(cls("seguimiento_cotizacion"), prev({ depart_date: null }))).toBe(true);
  });
  it("modificaciones y confirmaciones no cotizan solas", () => {
    expect(shouldAutoQuote(cls("modificacion_reserva", { destinations: ["MAD"] }), prev())).toBe(false);
    expect(shouldAutoQuote(cls("confirmacion_pasajeros", { destinations: ["MAD"] }), prev())).toBe(false);
  });
});

describe("cliente MCP", () => {
  it("devuelve el resultado aunque el servidor deje el stream SSE abierto", async () => {
    const enc = new TextEncoder();
    const fetcher = {
      fetch: (async (_url: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { id?: number; method: string };
        if (body.id === undefined) return new Response(null, { status: 202 });
        const result = body.method === "initialize" ? { instructions: "" } : { content: [{ type: "text", text: "ok" }] };
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(enc.encode(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result })}\n\n`));
            // sin c.close(): el stream queda abierto
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      }) as typeof fetch,
    };
    const r = await new McpClient(fetcher).callTool("crm_registrar_pedido", {});
    expect(r).toEqual({ text: "ok", isError: false });
  });
});
