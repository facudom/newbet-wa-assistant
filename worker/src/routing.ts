// Primera clasificación de un mensaje entrante, sin LLM y sin leer el texto.

import { sameJid, type InboundMessage } from "../../shared/protocol";

export type Route =
  /** Instrucción tuya dentro del grupo privado. */
  | "owner_command"
  /** Mensaje tuyo en otro chat: sirve de contexto (lo que le respondiste al cliente), no dispara nada. */
  | "own_context"
  /** Posible pedido de un tercero: pasa a la agrupación y clasificación (Etapa 3). */
  | "candidate"
  /** Se ignora (reacciones, stickers, terceros dentro del grupo privado). */
  | "ignored";

export interface RoutingContext {
  privateGroupJid: string;
  /** Cuentas autorizadas (OWNER_JIDS o la cuenta vinculada: JID y LID). */
  ownerJids: string[];
}

export function routeMessage(m: InboundMessage, ctx: RoutingContext): Route {
  const inPrivateGroup = Boolean(ctx.privateGroupJid) && sameJid(m.chatJid, ctx.privateGroupJid);
  const byOwner = m.fromMe || ctx.ownerJids.some((o) => sameJid(o, m.senderJid) || sameJid(o, m.senderJidAlt));

  if (inPrivateGroup) return byOwner && m.kind !== "reaction" ? "owner_command" : "ignored";
  if (m.kind === "reaction" || m.kind === "sticker") return "ignored";
  if (m.fromMe) return "own_context";
  return "candidate";
}
