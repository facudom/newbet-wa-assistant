// Logger sin datos sensibles: nunca se loguea el texto de los mensajes, y los JID
// (números de teléfono) se enmascaran.

import pino, { type Logger } from "pino";

export function maskJid(jid: string | undefined): string {
  if (!jid) return "-";
  const [user = "", server = ""] = jid.split("@");
  const u = user.split(":")[0] ?? "";
  return `${u.length > 4 ? `…${u.slice(-4)}` : "…"}@${server}`;
}

export function createLogger(level: string): Logger {
  return pino({
    level,
    base: { svc: "wa-gateway" },
    redact: {
      paths: ["text", "*.text", "message", "*.message", "caption", "*.caption", "quotedText", "*.quotedText", "pushName", "*.pushName", "secret", "*.secret"],
      censor: "[redactado]",
    },
  });
}
