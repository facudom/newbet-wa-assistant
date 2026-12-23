// Cliente MCP mínimo (JSON-RPC sobre "streamable HTTP") para hablar con sabre-mcp por service binding
// (entrypoint AssistantMcp: perfil "asistente", usuario bot de Sabre, sin emitir ni cancelar).
// Acepta respuestas JSON o SSE.

export interface McpTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

export interface McpCallResult {
  text: string;
  isError: boolean;
}

const PROTOCOL_VERSION = "2025-06-18";

export class McpClient {
  private nextId = 1;
  private sessionId?: string;
  private initialized = false;
  private serverInstructions = "";

  constructor(
    private readonly fetcher: { fetch: typeof fetch },
    private readonly url = "https://sabre-mcp.internal/mcp",
  ) {}

  private async post(body: Record<string, unknown>): Promise<Response> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
    };
    if (this.sessionId) headers["mcp-session-id"] = this.sessionId;
    // Tope por llamada: una cotización corre dentro de una alarma del DO y no puede quedar colgada de Sabre.
    return this.fetcher.fetch(this.url, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) });
  }

  private async rpc<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    const res = await this.post({ jsonrpc: "2.0", id, method, params });
    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;
    if (!res.ok) throw new Error(`MCP ${method}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    const msg = await readMessage(res, id);
    if (msg.error) throw new Error(`MCP ${method}: ${msg.error.message ?? "error"}`);
    return msg.result as T;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    const init = await this.rpc<{ instructions?: string }>("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "newbet-wa-assistant", version: "1.0" },
    });
    // Notificación (sin id): no espera respuesta útil.
    await this.post({ jsonrpc: "2.0", method: "notifications/initialized" }).then((r) => r.body?.cancel());
    this.serverInstructions = init?.instructions ?? "";
    this.initialized = true;
  }

  async instructions(): Promise<string> {
    await this.init();
    return this.serverInstructions;
  }

  async listTools(): Promise<McpTool[]> {
    await this.init();
    const r = await this.rpc<{ tools: McpTool[] }>("tools/list");
    return r.tools ?? [];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult> {
    await this.init();
    const r = await this.rpc<{ content?: { type: string; text?: string }[]; isError?: boolean }>("tools/call", { name, arguments: args });
    const text = (r.content ?? [])
      .filter((c) => c.type === "text" && typeof c.text === "string")
      .map((c) => c.text)
      .join("\n");
    return { text, isError: Boolean(r.isError) };
  }
}

interface RpcMessage {
  id?: number;
  result?: unknown;
  error?: { message?: string };
}

/** Saca el mensaje con ese id de un evento SSE ("data: ..." en una o más líneas). */
function eventMessage(event: string, id: number): RpcMessage | undefined {
  const data = event
    .split(/\r?\n/)
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trimStart())
    .join("\n");
  if (!data) return undefined;
  try {
    const msg = JSON.parse(data) as RpcMessage;
    return msg.id === id ? msg : undefined;
  } catch {
    return undefined; // evento que no es JSON
  }
}

async function readMessage(res: Response, id: number): Promise<RpcMessage> {
  const type = res.headers.get("content-type") ?? "";
  if (type.includes("text/event-stream") && res.body) {
    // Se lee a medida que llega y se corta apenas aparece el resultado: el servidor puede dejar
    // el stream abierto después de responder, y esperar el final colgaba la llamada hasta el tope.
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (value) buf += value;
        const parts = buf.split(/\r?\n\r?\n/);
        buf = done ? "" : (parts.pop() ?? "");
        for (const event of parts) {
          const msg = eventMessage(event, id);
          if (msg) return msg;
        }
        if (done) {
          const last = buf ? eventMessage(buf, id) : undefined;
          if (last) return last;
          throw new Error("MCP: la respuesta no trajo el resultado");
        }
      }
    } finally {
      reader.cancel().catch(() => {});
    }
  }
  const body = await res.text();
  const parsed = JSON.parse(body) as RpcMessage | RpcMessage[];
  const msg = Array.isArray(parsed) ? parsed.find((m) => m.id === id) : parsed;
  if (!msg) throw new Error("MCP: respuesta sin resultado");
  return msg;
}
