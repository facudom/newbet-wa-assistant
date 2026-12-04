// Segunda barrera (la primera está en el Worker): el gateway solo envía al grupo privado
// configurado en SU propio entorno, y solo imágenes https desde hosts permitidos.
// Ningún dato que venga del Worker puede ampliar esta lista.

import { sameJid, type WorkerFrame } from "../../shared/protocol.js";

export type SendCommand = Extract<WorkerFrame, { t: "send" }>;

export function checkSend(cmd: SendCommand, privateGroupJid: string, mediaHosts: string[]): { ok: true } | { ok: false; reason: string } {
  if (!privateGroupJid) return { ok: false, reason: "PRIVATE_GROUP_JID no está configurado: el gateway no envía nada" };
  if (!sameJid(cmd.to, privateGroupJid) || !cmd.to.endsWith("@g.us")) {
    return { ok: false, reason: "destino no autorizado" };
  }
  if (cmd.image) {
    let u: URL;
    try {
      u = new URL(cmd.image.url);
    } catch {
      return { ok: false, reason: "URL de imagen inválida" };
    }
    if (u.protocol !== "https:" || !mediaHosts.includes(u.hostname.toLowerCase())) {
      return { ok: false, reason: "host de imagen no autorizado" };
    }
  }
  return { ok: true };
}
