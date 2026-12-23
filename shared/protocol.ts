// Protocolo entre el gateway de WhatsApp (VPS) y el Worker (Durable Object WaBridge).
//
// El gateway abre un WebSocket SALIENTE hacia el Worker (el VPS no expone puertos).
// La conexión se autentica en el handshake con un HMAC del secreto compartido; después,
// cada trama viaja dentro de TLS. Este archivo no depende de Node ni de Workers: usa
// solo Web Crypto, así que lo importan los dos lados.

export const PROTOCOL_VERSION = 1;
/** Ventana de validez del handshake (contra repetición). */
export const HANDSHAKE_MAX_SKEW_MS = 60_000;
export const AUTH_HEADER = "x-gateway-auth";
/**
 * Latido: el DO responde con setWebSocketAutoResponse sin despertarse (hibernación),
 * así el gateway detecta conexiones muertas sin costo.
 */
export const HEARTBEAT = '{"t":"hb"}';
export const HEARTBEAT_ACK = '{"t":"hb_ack"}';

export type MessageKind = "text" | "image" | "audio" | "video" | "document" | "sticker" | "location" | "contact" | "reaction" | "other";

/** Mensaje de WhatsApp ya normalizado por el gateway. */
export interface InboundMessage {
  /** ID del mensaje en WhatsApp (key.id). */
  id: string;
  /** Chat: JID de la persona (1 a 1) o del grupo. */
  chatJid: string;
  /** JID alternativo del chat (PN si chatJid es LID, o al revés), si WhatsApp lo informa. */
  chatJidAlt?: string;
  isGroup: boolean;
  /** Quién lo mandó: en grupos el participante; en 1 a 1 el mismo chat (o la cuenta propia si fromMe). */
  senderJid: string;
  senderJidAlt?: string;
  fromMe: boolean;
  /** Nombre visible que eligió el remitente (pushName). */
  senderName?: string;
  /** Nombre del grupo, si es un grupo. */
  groupName?: string;
  /** Epoch en segundos (messageTimestamp). */
  timestamp: number;
  kind: MessageKind;
  /** Texto o pie de foto. */
  text?: string;
  /** ID del mensaje citado, si responde a otro. */
  quotedId?: string;
  /** Texto del mensaje citado (recortado), si viene en el contexto. */
  quotedText?: string;
  /** Reenviado (no escrito/grabado por quien lo manda). */
  forwarded?: boolean;
  /** En audios: el texto es la transcripción (Whisper), no algo escrito. */
  transcribed?: boolean;
  /** En documentos: nombre del archivo. */
  fileName?: string;
  /** En PDF: texto leído en el gateway (recortado). */
  docText?: string;
  /** "notify" = en vivo; "append" = recuperado al reconectar / sincronización. */
  source: "notify" | "append";
}

export type GatewayStatus = "connecting" | "open" | "qr" | "closed" | "logged_out";

/** Tramas gateway → Worker. */
export type GatewayFrame =
  | { t: "hello"; v: number; gatewayVersion: string; status: GatewayStatus; selfJid?: string; selfLid?: string }
  | { t: "status"; status: GatewayStatus; detail?: string; selfJid?: string; selfLid?: string }
  | { t: "msg"; eid: string; message: InboundMessage }
  | { t: "sent"; cmdId: string; waMessageId: string }
  | { t: "send_failed"; cmdId: string; reason: string }
  | { t: "pong"; ts: number };

/** Tramas Worker → gateway. */
export type WorkerFrame =
  | { t: "ack"; eids: string[] }
  | { t: "send"; cmdId: string; to: string; text?: string; image?: { url: string; caption?: string }; quotedId?: string }
  | { t: "ping"; ts: number };

const MAX_TEXT = 20_000;
/** Texto de un PDF que viaja en el mensaje (el resto se descarta en el gateway). */
export const MAX_DOC_TEXT = 4000;

function isObj(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}
const str = (x: unknown, max = 512): x is string => typeof x === "string" && x.length > 0 && x.length <= max;
const optStr = (x: unknown, max = 512) => x === undefined || (typeof x === "string" && x.length <= max);

const KINDS: readonly string[] = ["text", "image", "audio", "video", "document", "sticker", "location", "contact", "reaction", "other"];
const STATUSES: readonly string[] = ["connecting", "open", "qr", "closed", "logged_out"];

export function isInboundMessage(m: unknown): m is InboundMessage {
  if (!isObj(m)) return false;
  return (
    str(m.id, 128) &&
    str(m.chatJid, 128) &&
    optStr(m.chatJidAlt, 128) &&
    typeof m.isGroup === "boolean" &&
    str(m.senderJid, 128) &&
    optStr(m.senderJidAlt, 128) &&
    typeof m.fromMe === "boolean" &&
    optStr(m.senderName, 256) &&
    optStr(m.groupName, 256) &&
    typeof m.timestamp === "number" &&
    Number.isFinite(m.timestamp) &&
    typeof m.kind === "string" &&
    KINDS.includes(m.kind) &&
    optStr(m.text, MAX_TEXT) &&
    optStr(m.quotedId, 128) &&
    optStr(m.quotedText, 2_000) &&
    (m.forwarded === undefined || typeof m.forwarded === "boolean") &&
    (m.transcribed === undefined || typeof m.transcribed === "boolean") &&
    optStr(m.fileName, 256) &&
    optStr(m.docText, MAX_DOC_TEXT) &&
    (m.source === "notify" || m.source === "append")
  );
}

/** Valida una trama del gateway. Devuelve null si no es válida (se descarta y se audita). */
export function parseGatewayFrame(raw: string): GatewayFrame | null {
  if (raw.length > 64_000) return null;
  let f: unknown;
  try {
    f = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObj(f) || typeof f.t !== "string") return null;
  switch (f.t) {
    case "hello":
      return typeof f.v === "number" && str(f.gatewayVersion, 64) && STATUSES.includes(f.status as string) && optStr(f.selfJid, 128) && optStr(f.selfLid, 128)
        ? (f as GatewayFrame)
        : null;
    case "status":
      return STATUSES.includes(f.status as string) && optStr(f.detail, 512) && optStr(f.selfJid, 128) && optStr(f.selfLid, 128) ? (f as GatewayFrame) : null;
    case "msg":
      return str(f.eid, 128) && isInboundMessage(f.message) ? (f as GatewayFrame) : null;
    case "sent":
      return str(f.cmdId, 128) && str(f.waMessageId, 128) ? (f as GatewayFrame) : null;
    case "send_failed":
      return str(f.cmdId, 128) && str(f.reason, 512) ? (f as GatewayFrame) : null;
    case "pong":
      return typeof f.ts === "number" ? (f as GatewayFrame) : null;
    default:
      return null;
  }
}

/** Valida una trama del Worker (del lado del gateway). */
export function parseWorkerFrame(raw: string): WorkerFrame | null {
  if (raw.length > 64_000) return null;
  let f: unknown;
  try {
    f = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObj(f) || typeof f.t !== "string") return null;
  switch (f.t) {
    case "ack":
      return Array.isArray(f.eids) && f.eids.length <= 1000 && f.eids.every((e) => str(e, 128)) ? (f as WorkerFrame) : null;
    case "send": {
      const img = f.image;
      const imgOk = img === undefined || (isObj(img) && str(img.url, 2048) && optStr(img.caption, 4096));
      const hasBody = (typeof f.text === "string" && f.text.length > 0) || img !== undefined;
      return str(f.cmdId, 128) && str(f.to, 128) && optStr(f.text, MAX_TEXT) && imgOk && optStr(f.quotedId, 128) && hasBody ? (f as WorkerFrame) : null;
    }
    case "ping":
      return typeof f.ts === "number" ? (f as WorkerFrame) : null;
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Handshake: header "x-gateway-auth: <ts>.<nonce>.<hmac_hex>" con hmac = HMAC-SHA256(secret, "<ts>.<nonce>")

const enc = new TextEncoder();

async function hmacHex(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
  return Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function signHandshake(secret: string, now = Date.now()): Promise<string> {
  const nonce = crypto.randomUUID().replace(/-/g, "");
  const payload = `${now}.${nonce}`;
  return `${payload}.${await hmacHex(secret, payload)}`;
}

/** Devuelve el nonce si el header es válido y está dentro de la ventana; null si no. */
export async function verifyHandshake(secret: string, header: string | null, now = Date.now()): Promise<string | null> {
  if (!secret || secret.length < 32 || !header) return null;
  const parts = header.split(".");
  if (parts.length !== 3) return null;
  const [tsStr, nonce, sig] = parts as [string, string, string];
  const ts = Number(tsStr);
  if (!Number.isSafeInteger(ts) || Math.abs(now - ts) > HANDSHAKE_MAX_SKEW_MS) return null;
  if (!/^[0-9a-f]{16,64}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(sig)) return null;
  const expected = await hmacHex(secret, `${tsStr}.${nonce}`);
  return timingSafeEqualHex(expected, sig) ? nonce : null;
}

/** JIDs equivalentes: ignora el sufijo de dispositivo (":12") y compara usuario@servidor. */
export function sameJid(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const norm = (j: string) => {
    const [user = "", server = ""] = j.toLowerCase().split("@");
    return `${user.split(":")[0]}@${server}`;
  };
  return norm(a) === norm(b);
}

/** Pedido de transcripción gateway → Worker (POST /transcribe, audio en el cuerpo). */
export const TRANSCRIBE_META_HEADER = "x-wa-meta";
export type TranscribeMeta = Pick<InboundMessage, "chatJid" | "chatJidAlt" | "isGroup" | "senderJid" | "senderJidAlt" | "fromMe" | "kind" | "source">;
/** Máximo de audio que se transcribe (bytes): ~15 minutos de nota de voz. */
export const MAX_AUDIO_BYTES = 8 * 1024 * 1024;
