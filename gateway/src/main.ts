// Punto de entrada del gateway: WhatsApp ↔ puente al Worker + healthcheck local.

import { createServer } from "node:http";
import { join } from "node:path";
import { PROTOCOL_VERSION, type GatewayFrame } from "../../shared/protocol.js";
import { Bridge } from "./bridge.js";
import { loadConfig } from "./config.js";
import { createLogger } from "./logger.js";
import { httpTranscriber } from "./transcribe.js";
import { Outbox } from "./outbox.js";
import { WhatsApp } from "./whatsapp.js";

const VERSION = "0.1.0";

async function main() {
  const cfg = loadConfig();
  const logger = createLogger(cfg.logLevel);
  const outbox = await Outbox.open<GatewayFrame>(join(cfg.dataDir, "outbox"), cfg.sessionKey, 5000, (n) =>
    logger.error({ dropped: n }, "outbox: llena, se descartaron eventos viejos"),
  );

  // eslint-disable-next-line prefer-const
  let wa: WhatsApp;
  const bridge = new Bridge({
    url: cfg.bridgeUrl,
    secret: cfg.bridgeSecret,
    outbox,
    logger,
    hello: () => ({
      t: "hello",
      v: PROTOCOL_VERSION,
      gatewayVersion: VERSION,
      status: wa?.status ?? "connecting",
      ...(wa?.selfJid ? { selfJid: wa.selfJid } : {}),
      ...(wa?.selfLid ? { selfLid: wa.selfLid } : {}),
    }),
    onCommand: (cmd) => void wa.send(cmd),
  });

  wa = new WhatsApp(cfg, logger, {
    onStatus: (status, detail) =>
      bridge.sendNow({ t: "status", status, ...(detail ? { detail } : {}), ...(wa?.selfJid ? { selfJid: wa.selfJid } : {}), ...(wa?.selfLid ? { selfLid: wa.selfLid } : {}) }),
    onMessage: async (message) => {
      const eid = Outbox.newEid(message.id);
      await bridge.enqueue(eid, { t: "msg", eid, message });
    },
    onSent: (cmdId, waMessageId) => bridge.sendNow({ t: "sent", cmdId, waMessageId }),
    onSendFailed: (cmdId, reason) => bridge.sendNow({ t: "send_failed", cmdId, reason }),
    transcribe: httpTranscriber(cfg.bridgeUrl, cfg.bridgeSecret),
  });

  const health = createServer(async (req, res) => {
    if (req.url !== "/health") {
      res.writeHead(404).end();
      return;
    }
    // Un error leyendo la outbox no puede volverse un rechazo sin manejar (tumbaría el proceso).
    const outboxSize = await outbox.size().catch(() => null);
    const body = { whatsapp: wa.status, bridge: bridge.connected, outbox: outboxSize };
    const ok = wa.status !== "logged_out" && outboxSize !== null;
    res.writeHead(ok ? 200 : 503, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  health.listen(cfg.healthPort, "127.0.0.1");

  bridge.start();
  await wa.start();
  logger.info({ version: VERSION }, "gateway iniciado");

  const shutdown = () => {
    logger.info("gateway: cerrando");
    wa.stop();
    bridge.stop();
    health.close();
    setTimeout(() => process.exit(0), 1_000).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((err) => {
  console.error("gateway: error fatal:", err instanceof Error ? err.message : err);
  process.exit(1);
});
