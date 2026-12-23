// Convierte un WAMessage de Baileys en el InboundMessage del protocolo.
// Función pura: no loguea ni guarda nada.

import { getContentType, isJidGroup, isJidNewsletter, isJidStatusBroadcast, normalizeMessageContent, type WAMessage } from "@whiskeysockets/baileys";
import type { InboundMessage, MessageKind } from "../../shared/protocol.js";

const MAX_TEXT = 20_000;
const MAX_QUOTED = 2_000;

/** Tipos de contenido que no son mensajes de una persona (control del protocolo, claves, etc.). */
const IGNORED_TYPES = new Set([
  "protocolMessage",
  "senderKeyDistributionMessage",
  "messageContextInfo",
  "keepInChatMessage",
  "pollUpdateMessage",
  "encReactionMessage",
  "editedMessage",
]);

function kindOf(type: string | undefined): MessageKind {
  switch (type) {
    case "conversation":
    case "extendedTextMessage":
      return "text";
    case "imageMessage":
      return "image";
    case "audioMessage":
      return "audio";
    case "videoMessage":
    case "ptvMessage":
      return "video";
    case "documentMessage":
    case "documentWithCaptionMessage":
      return "document";
    case "stickerMessage":
      return "sticker";
    case "locationMessage":
    case "liveLocationMessage":
      return "location";
    case "contactMessage":
    case "contactsArrayMessage":
      return "contact";
    case "reactionMessage":
      return "reaction";
    default:
      return "other";
  }
}

function clip(s: string | null | undefined, max: number): string | undefined {
  if (!s) return undefined;
  return s.length > max ? s.slice(0, max) : s;
}

export interface NormalizeContext {
  selfJid?: string;
  groupName?: (jid: string) => string | undefined;
}

/**
 * Devuelve null para lo que no se reenvía: estados, canales, mensajes de control,
 * mensajes sin ID o sin chat.
 */
export function normalizeMessage(msg: WAMessage, source: "notify" | "append", ctx: NormalizeContext = {}): InboundMessage | null {
  const key = msg.key;
  const chatJid = key?.remoteJid ?? undefined;
  const id = key?.id ?? undefined;
  if (!chatJid || !id) return null;
  if (isJidStatusBroadcast(chatJid) || isJidNewsletter(chatJid) || chatJid.endsWith("@broadcast")) return null;

  const content = normalizeMessageContent(msg.message);
  const type = getContentType(content ?? undefined) as string | undefined;
  if (!content || !type || IGNORED_TYPES.has(type)) return null;

  const isGroup = Boolean(isJidGroup(chatJid));
  const fromMe = Boolean(key.fromMe);
  const k = key as typeof key & { remoteJidAlt?: string; participantAlt?: string };
  const senderJid = fromMe ? (ctx.selfJid ?? "me") : isGroup ? (key.participant ?? k.participantAlt ?? "") : chatJid;
  if (!senderJid) return null;

  let text: string | undefined;
  let quotedId: string | undefined;
  let fileName: string | undefined;
  let quotedText: string | undefined;

  const c = content as Record<string, any>;
  switch (type) {
    case "conversation":
      text = c.conversation;
      break;
    case "extendedTextMessage":
      text = c.extendedTextMessage?.text;
      break;
    case "imageMessage":
    case "videoMessage":
    case "documentMessage":
      text = c[type]?.caption;
      fileName = clip(c.documentMessage?.fileName, 256);
      break;
    case "documentWithCaptionMessage":
      text = c.documentWithCaptionMessage?.message?.documentMessage?.caption;
      fileName = clip(c.documentWithCaptionMessage?.message?.documentMessage?.fileName, 256);
      break;
    case "reactionMessage":
      text = c.reactionMessage?.text;
      quotedId = c.reactionMessage?.key?.id ?? undefined;
      break;
  }

  const contextInfo = (c[type]?.contextInfo ?? undefined) as { stanzaId?: string; quotedMessage?: Record<string, any>; isForwarded?: boolean } | undefined;
  if (contextInfo?.stanzaId) {
    quotedId = contextInfo.stanzaId;
    const q = contextInfo.quotedMessage;
    quotedText = clip(q?.conversation ?? q?.extendedTextMessage?.text ?? q?.imageMessage?.caption, MAX_QUOTED);
  }

  const ts = Number(msg.messageTimestamp ?? 0);

  return {
    id,
    chatJid,
    ...(k.remoteJidAlt ? { chatJidAlt: k.remoteJidAlt } : {}),
    isGroup,
    senderJid,
    ...(isGroup && !fromMe && k.participantAlt && k.participantAlt !== senderJid ? { senderJidAlt: k.participantAlt } : {}),
    fromMe,
    ...(msg.pushName && !fromMe ? { senderName: clip(msg.pushName, 256) } : {}),
    ...(isGroup && ctx.groupName?.(chatJid) ? { groupName: clip(ctx.groupName(chatJid), 256) } : {}),
    timestamp: Number.isFinite(ts) && ts > 0 ? ts : Math.floor(Date.now() / 1000),
    kind: kindOf(type),
    ...(text ? { text: clip(text, MAX_TEXT) } : {}),
    ...(quotedId ? { quotedId } : {}),
    ...(quotedText ? { quotedText } : {}),
    ...(contextInfo?.isForwarded ? { forwarded: true } : {}),
    ...(fileName ? { fileName } : {}),
    source,
  };
}
