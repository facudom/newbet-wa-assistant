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
    return this.fetcher.fetch(this.url, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(180_000) });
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

async function readMessage(res: Response, id: number): Promise<RpcMessage> {
  const type = res.headers.get("content-type") ?? "";
  const body = await res.text();
  if (type.includes("text/event-stream")) {
    // Eventos separados por línea en blanco; cada uno con líneas "data: ...".
    for (const event of body.split(/\r?\n\r?\n/)) {
      const data = event
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart())
        .join("\n");
      if (!data) continue;
      try {
        const msg = JSON.parse(data) as RpcMessage;
        if (msg.id === id) return msg;
      } catch {
        /* evento que no es JSON */
      }
    }
    throw new Error("MCP: la respuesta no trajo el resultado");
  }
  const parsed = JSON.parse(body) as RpcMessage | RpcMessage[];
  const msg = Array.isArray(parsed) ? parsed.find((m) => m.id === id) : parsed;
  if (!msg) throw new Error("MCP: respuesta sin resultado");
  return msg;
}
