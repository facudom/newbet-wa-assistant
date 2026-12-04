// Cliente del puente: WebSocket saliente hacia el Durable Object WaBridge del Worker.
// Reconecta con backoff exponencial, manda latidos y reenvía la bandeja de salida.

import WebSocket from "ws";
import type { Logger } from "pino";
import {
  AUTH_HEADER,
  HEARTBEAT,
  HEARTBEAT_ACK,
  parseWorkerFrame,
  signHandshake,
  type GatewayFrame,
  type WorkerFrame,
} from "../../shared/protocol.js";
import type { Outbox } from "./outbox.js";

const HEARTBEAT_EVERY_MS = 25_000;
const HEARTBEAT_TIMEOUT_MS = 70_000;

export interface BridgeOptions {
  url: string;
  secret: string;
  outbox: Outbox<GatewayFrame>;
  logger: Logger;
  /** Trama "hello" actual (estado de WhatsApp). */
  hello: () => GatewayFrame;
  onCommand: (frame: Extract<WorkerFrame, { t: "send" }>) => void;
}

export class Bridge {
  private ws?: WebSocket;
  private attempt = 0;
  private stopped = false;
  private lastAck = Date.now();
  private hbTimer?: NodeJS.Timeout;
  private reconnectTimer?: NodeJS.Timeout;
  private flushing = false;

  constructor(private readonly opts: BridgeOptions) {}

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  start(): void {
    this.stopped = false;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.hbTimer);
    clearTimeout(this.reconnectTimer);
    this.ws?.close(1000, "stop");
  }

  /** Mensajes y eventos que necesitan confirmación: van primero a la bandeja (disco). */
  async enqueue(eid: string, frame: GatewayFrame): Promise<void> {
    await this.opts.outbox.put(eid, frame);
    if (this.connected) this.sendRaw(JSON.stringify(frame));
  }

  /** Eventos efímeros (estado, confirmación de envío): solo si hay conexión. */
  sendNow(frame: GatewayFrame): void {
    if (this.connected) this.sendRaw(JSON.stringify(frame));
  }

  private sendRaw(data: string): void {
    try {
      this.ws?.send(data);
    } catch (err) {
      this.opts.logger.warn({ err: String(err) }, "bridge: error al enviar");
    }
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    const { logger } = this.opts;
    const auth = await signHandshake(this.opts.secret);
    const ws = new WebSocket(this.opts.url, { headers: { [AUTH_HEADER]: auth }, handshakeTimeout: 15_000 });
    this.ws = ws;

    ws.on("open", () => {
      this.attempt = 0;
      this.lastAck = Date.now();
      logger.info("bridge: conectado");
      this.sendRaw(JSON.stringify(this.opts.hello()));
      void this.flush();
      clearInterval(this.hbTimer);
      let ticks = 0;
      this.hbTimer = setInterval(() => {
        if (Date.now() - this.lastAck > HEARTBEAT_TIMEOUT_MS) {
          logger.warn("bridge: sin latido, se reconecta");
          ws.terminate();
          return;
        }
        this.sendRaw(HEARTBEAT);
        // Cada ~100 s se reintenta lo que siga sin confirmar (el Worker descarta duplicados).
        if (++ticks % 4 === 0) void this.flush();
      }, HEARTBEAT_EVERY_MS);
    });

    ws.on("message", (data) => {
      const raw = data.toString();
      this.lastAck = Date.now();
      if (raw === HEARTBEAT_ACK) return;
      const frame = parseWorkerFrame(raw);
      if (!frame) {
        logger.warn("bridge: trama inválida del Worker, descartada");
        return;
      }
      if (frame.t === "ack") {
        void this.opts.outbox.ack(frame.eids);
      } else if (frame.t === "ping") {
        this.sendRaw(JSON.stringify({ t: "pong", ts: frame.ts } satisfies GatewayFrame));
      } else if (frame.t === "send") {
        this.opts.onCommand(frame);
      }
    });

    ws.on("unexpected-response", (_req, res) => {
      logger.error({ status: res.statusCode }, "bridge: el Worker rechazó la conexión (¿BRIDGE_SECRET o reloj?)");
    });

    ws.on("error", (err) => logger.warn({ err: err.message }, "bridge: error de conexión"));

    ws.on("close", (code) => {
      clearInterval(this.hbTimer);
      if (this.ws !== ws) return;
      this.ws = undefined;
      if (this.stopped) return;
      const delay = Math.min(60_000, 1_000 * 2 ** this.attempt) + Math.floor(Math.random() * 1_000);
      this.attempt = Math.min(this.attempt + 1, 6);
      logger.info({ code, delayMs: delay }, "bridge: desconectado, reintento");
      this.reconnectTimer = setTimeout(() => void this.connect(), delay);
    });
  }

  /** Reenvía todo lo pendiente (en lotes). El Worker confirma con "ack". */
  private async flush(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      const pending = await this.opts.outbox.pending(500);
      for (const { frame } of pending) {
        if (!this.connected) break;
        this.sendRaw(JSON.stringify(frame));
      }
      if (pending.length) this.opts.logger.info({ count: pending.length }, "bridge: pendientes reenviados");
    } finally {
      this.flushing = false;
    }
  }
}
