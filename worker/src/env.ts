import type { InboundMessage } from "../../shared/protocol";
import type { WaBridge } from "./bridge";
import type { ChatSession } from "./chat";
import type { QuoteRunner } from "./quote/runner";

export interface Env {
  WA_BRIDGE: DurableObjectNamespace<WaBridge>;
  CHAT: DurableObjectNamespace<ChatSession>;
  QUOTES: DurableObjectNamespace<QuoteRunner>;
  /** MCP de Sabre (service binding al entrypoint AssistantMcp de sabre-mcp). */
  SABRE: Fetcher;
  /** Workers AI (Whisper) para transcribir notas de voz. */
  AI: Ai;
  /** Máximo de audios transcriptos por día (300 por defecto). */
  TRANSCRIBE_DAILY_LIMIT?: string;
  /** Navegador de Cloudflare (Browser Run) para la imagen de cada opción. */
  BROWSER: Fetcher;
  /** URL pública de este Worker (para los enlaces de las imágenes). */
  PUBLIC_URL: string;
  /** Cotizador de vouchers y su secreto (ASSISTANT_API_SECRET allá). */
  VOUCHERS_URL?: string;
  VOUCHERS_API_SECRET?: string;
  /** "1": cotiza solo los pedidos nuevos que tienen destino y fecha. */
  AUTO_QUOTE?: string;
  /** Máximo de cotizaciones por día (20 por defecto). */
  QUOTE_DAILY_LIMIT?: string;
  /** Recargo sobre el precio de Sabre para el precio de venta, en % (0 por defecto). */
  PRICE_MARKUP_PERCENT?: string;
  /** "1": deja reservada cada alternativa cuando hay nombres completos (sin emitir). */
  AUTO_BOOK?: string;
  /**
   * "1": carga los pedidos nuevos en el CRM de New Bet (vía el MCP de Sabre, que tiene la clave de WhatsApp)
   * y registra en el negocio cada alternativa cotizada (clave de Sabre). Las claves no están acá.
   */
  CRM_ENABLED?: string;
  /** Máximo de mensajes libres por día que atiende el asistente del grupo (default 100). */
  ASSISTANT_DAILY_LIMIT?: string;
  /** Modelo del asistente del grupo (por defecto claude-opus-5-5). */
  ASSISTANT_MODEL?: string;
  /** Teléfono de la agencia para el campo de contacto de la reserva (solo números). */
  AGENCY_PHONE?: string;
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
