import type { InboundMessage } from "../../shared/protocol";
import type { WaBridge } from "./bridge";
import type { ChatSession } from "./chat";

export interface Env {
  WA_BRIDGE: DurableObjectNamespace<WaBridge>;
  CHAT: DurableObjectNamespace<ChatSession>;
  DB: D1Database;
  /** Se carga en el panel de Cloudflare (keep_vars). */
  PRIVATE_GROUP_JID?: string;
  OWNER_JIDS?: string;
  BRIDGE_SECRET: string;
  ADMIN_TOKEN: string;
  HASH_KEY: string;
  /** Clave de la API de Claude (secreto). Sin ella no se clasifica nada. */
  ANTHROPIC_API_KEY?: string;
  /** Segundos sin mensajes nuevos antes de clasificar la tanda (90 por defecto). */
  BATCH_WINDOW_SECONDS?: string;
  /** Máximo de clasificaciones por día (300 por defecto). */
  CLASSIFIER_DAILY_LIMIT?: string;
}

export function bridgeStub(env: Env): DurableObjectStub<WaBridge> {
  return env.WA_BRIDGE.get(env.WA_BRIDGE.idFromName("singleton"));
}

export function list(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function chatStub(env: Env, chatHash: string): DurableObjectStub<ChatSession> {
  return env.CHAT.get(env.CHAT.idFromName(chatHash));
}

/**
 * JID estable del chat: el de teléfono si WhatsApp lo da (los chats pueden llegar como LID o como
 * teléfono según el dispositivo), si no el que venga. Así el seudónimo no cambia.
 */
export function canonicalChatJid(m: Pick<InboundMessage, "chatJid" | "chatJidAlt">): string {
  if (m.chatJid.endsWith("@lid") && m.chatJidAlt?.endsWith("@s.whatsapp.net")) return m.chatJidAlt;
  return m.chatJid;
}
