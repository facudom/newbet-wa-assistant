// Conexión con WhatsApp Web (Baileys): vinculación por QR, reconexión, recepción y envío.

import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  type WAMessage,
  type WAMessageKey,
  type WASocket,
  type proto,
} from "@whiskeysockets/baileys";
import type { Logger } from "pino";
import qrcode from "qrcode-terminal";
import { join } from "node:path";
import { MAX_AUDIO_BYTES, type GatewayStatus, type InboundMessage } from "../../shared/protocol.js";
import { useEncryptedAuthState } from "./auth-state.js";
import type { GatewayConfig } from "./config.js";
import { maskJid } from "./logger.js";
import { normalizeMessage } from "./normalize.js";
import { pdfText } from "./pdftext.js";
import { checkSend, type SendCommand } from "./send-policy.js";
import type { Transcriber } from "./transcribe.js";

const AUDIO_DOWNLOAD_TIMEOUT_MS = 30_000;

export interface WhatsAppEvents {
  onStatus: (status: GatewayStatus, detail?: string) => void;
  onMessage: (msg: InboundMessage) => Promise<void>;
  onSent: (cmdId: string, waMessageId: string) => void;
  onSendFailed: (cmdId: string, reason: string) => void;
  /** Transcribe notas de voz (si no está, los audios llegan sin texto). */
  transcribe?: Transcriber;
}

export class WhatsApp {
  private sock?: WASocket;
  private presenceTimer?: ReturnType<typeof setInterval>;
  private attempt = 0;
  private stopped = false;
  private reconnectTimer?: NodeJS.Timeout;
  private groupNames = new Map<string, string>();
  /** Mensajes enviados por el gateway, para reintentos de descifrado del lado del receptor. */
  private sentCache = new Map<string, proto.IMessage>();
  status: GatewayStatus = "connecting";
  selfJid?: string;
  selfLid?: string;

  constructor(
    private readonly cfg: GatewayConfig,
    private readonly logger: Logger,
    private readonly events: WhatsAppEvents,
  ) {}

  async start(): Promise<void> {
    this.stopped = false;
    await this.connect();
  }

  stop(): void {
    clearInterval(this.presenceTimer);
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    this.sock?.end(undefined);
  }

  private setStatus(status: GatewayStatus, detail?: string) {
    this.status = status;
    this.events.onStatus(status, detail);
  }

  private async connect(): Promise<void> {
    const { state, saveCreds, hasSession } = await useEncryptedAuthState(join(this.cfg.dataDir, "auth"), this.cfg.sessionKey);
    const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));
    const baileysLogger = this.logger.child({ mod: "baileys" });
    baileysLogger.level = this.cfg.baileysLogLevel;

    this.logger.info({ hasSession }, hasSession ? "whatsapp: conectando con la sesión guardada" : "whatsapp: sin sesión, se va a mostrar el QR");
    this.setStatus("connecting");

    const sock = makeWASocket({
      auth: state,
      ...(version ? { version } : {}),
      logger: baileysLogger as never,
      // El código de vinculación necesita un navegador reconocido; con QR se mantiene el de siempre.
      browser: this.cfg.pairingPhone ? Browsers.macOS("Chrome") : Browsers.macOS("Desktop"),
      // No marcar "en línea": si no, el teléfono deja de mostrar notificaciones.
      markOnlineOnConnect: false,
      // No traer el historial completo al vincular: solo mensajes nuevos.
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
      generateHighQualityLinkPreview: false,
      // Lo que envía este gateway no vuelve como evento entrante (evita bucles y carreras).
      emitOwnEvents: false,
      getMessage: async (key: WAMessageKey) => (key.id ? this.sentCache.get(key.id) : undefined),
    });
    this.sock = sock;

    sock.ev.on("creds.update", saveCreds);

    let pairingRequested = false;
    sock.ev.on("connection.update", (u) => {
      if (u.qr && this.cfg.pairingPhone && !state.creds.registered) {
        if (pairingRequested) return;
        pairingRequested = true;
        this.setStatus("qr");
        sock
          .requestPairingCode(this.cfg.pairingPhone)
          .then((code) => {
            const pretty = code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
            this.logger.warn("whatsapp: en el teléfono, Dispositivos vinculados → Vincular un dispositivo → Vincular con número de teléfono, e ingresá el código:");
            console.log(`\n    CÓDIGO DE VINCULACIÓN:  ${pretty}\n`);
          })
          .catch((e) => this.logger.error({ err: String(e) }, "whatsapp: no se pudo pedir el código de vinculación"));
        return;
      }
      if (u.qr) {
        this.setStatus("qr");
        this.logger.warn("whatsapp: escaneá este QR desde WhatsApp → Dispositivos vinculados → Vincular un dispositivo");
        qrcode.generate(u.qr, { small: true });
      }
      if (u.connection === "open") {
        this.attempt = 0;
        this.selfJid = sock.user?.id;
        this.selfLid = (sock.user as { lid?: string } | undefined)?.lid;
        this.logger.info({ self: maskJid(this.selfJid) }, "whatsapp: conectado");
        this.setStatus("open");
        this.goOffline(sock);
        // Cada 5 minutos, por si WhatsApp lo vuelve a marcar en línea.
        clearInterval(this.presenceTimer);
        this.presenceTimer = setInterval(() => this.sock === sock && this.goOffline(sock), 5 * 60_000);
        this.presenceTimer.unref?.();
        void this.loadGroups(sock);
      }
      if (u.connection === "close") {
        const code = (u.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
        if (this.sock !== sock || this.stopped) return;
        if (code === DisconnectReason.loggedOut) {
          this.logger.error("whatsapp: la sesión se cerró desde el teléfono. Hay que volver a vincular (borrar /data/auth y escanear el QR).");
          this.setStatus("logged_out", "loggedOut");
          return;
        }
        const replaced = code === DisconnectReason.connectionReplaced;
        const immediate = code === DisconnectReason.restartRequired;
        const base = replaced ? 60_000 : 2_000;
        const delay = immediate ? 500 : Math.min(120_000, base * 2 ** this.attempt) + Math.floor(Math.random() * 1_500);
        this.attempt = Math.min(this.attempt + 1, 6);
        this.logger.warn({ code, delayMs: delay }, "whatsapp: conexión cerrada, reintento");
        this.setStatus("closed", String(code ?? "unknown"));
        this.reconnectTimer = setTimeout(() => void this.connect().catch((e) => this.logger.error({ err: String(e) }, "whatsapp: error al reconectar")), delay);
      }
    });

    sock.ev.on("groups.update", (updates) => {
      for (const g of updates) if (g.id && g.subject) this.groupNames.set(g.id, g.subject);
    });
    sock.ev.on("groups.upsert", (groups) => {
      for (const g of groups) if (g.id && g.subject) this.groupNames.set(g.id, g.subject);
    });

    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      for (const m of messages) await this.handleIncoming(m, type);
    });
  }

  private async handleIncoming(m: WAMessage, type: "notify" | "append"): Promise<void> {
    // Los mensajes que envió este mismo gateway no se reenvían (evita bucles).
    if (m.key?.id && m.key.fromMe && this.sentCache.has(m.key.id)) return;
    const msg = normalizeMessage(m, type, { selfJid: this.selfJid, groupName: (jid) => this.groupNames.get(jid) });
    if (!msg) return;
    if (type === "append") {
      const ageH = (Date.now() / 1000 - msg.timestamp) / 3600;
      if (ageH > this.cfg.recoveryWindowHours) return;
    }
    // Audios en vivo: se transcriben antes de mandarlos (el Worker decide si corresponde).
    if (msg.kind === "audio" && type === "notify" && this.events.transcribe) await this.addTranscript(m, msg);
    // PDF en vivo (vouchers, e-tickets): se lee el texto acá, sin mandar el archivo a ningún lado.
    if (msg.kind === "document" && type === "notify") await this.addDocText(m, msg);
    try {
      await this.events.onMessage(msg);
    } catch (err) {
      this.logger.error({ err: String(err), id: msg.id }, "whatsapp: no se pudo encolar el mensaje");
    }
  }

  private async addDocText(raw: WAMessage, msg: InboundMessage): Promise<void> {
    const doc =
      raw.message?.documentMessage ??
      raw.message?.documentWithCaptionMessage?.message?.documentMessage ??
      raw.message?.ephemeralMessage?.message?.documentMessage ??
      raw.message?.ephemeralMessage?.message?.documentWithCaptionMessage?.message?.documentMessage;
    const isPdf = /pdf/i.test(doc?.mimetype ?? "") || /\.pdf$/i.test(doc?.fileName ?? "");
    if (!doc || !isPdf || Number(doc.fileLength ?? 0) > MAX_AUDIO_BYTES) return;
    try {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("descarga del PDF: tiempo agotado")), AUDIO_DOWNLOAD_TIMEOUT_MS);
      });
      const buf = (await Promise.race([downloadMediaMessage(raw, "buffer", {}), timeout]).finally(() => clearTimeout(timer))) as Buffer;
      if (buf.length > MAX_AUDIO_BYTES) return;
      const text = await pdfText(new Uint8Array(buf));
      if (text) msg.docText = text;
    } catch (err) {
      // Sin el texto: el documento llega igual, como "[documento]".
      this.logger.warn({ err: String(err).slice(0, 200), id: msg.id }, "whatsapp: no se pudo leer un PDF");
    }
  }

  private async addTranscript(raw: WAMessage, msg: InboundMessage): Promise<void> {
    try {
      const audio = raw.message?.audioMessage ?? raw.message?.ephemeralMessage?.message?.audioMessage ?? raw.message?.viewOnceMessageV2?.message?.audioMessage;
      if (Number(audio?.fileLength ?? 0) > 8 * 1024 * 1024) return;
      // Los mensajes se atienden de a uno: una descarga trabada no puede frenar a todos los que siguen.
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("descarga del audio: tiempo agotado")), AUDIO_DOWNLOAD_TIMEOUT_MS);
      });
      const buf = (await Promise.race([downloadMediaMessage(raw, "buffer", {}), timeout]).finally(() => clearTimeout(timer))) as Buffer;
      const meta = {
        chatJid: msg.chatJid,
        ...(msg.chatJidAlt ? { chatJidAlt: msg.chatJidAlt } : {}),
        isGroup: msg.isGroup,
        senderJid: msg.senderJid,
        ...(msg.senderJidAlt ? { senderJidAlt: msg.senderJidAlt } : {}),
        fromMe: msg.fromMe,
        kind: msg.kind,
        source: msg.source,
      };
      const text = await this.events.transcribe!(new Uint8Array(buf), audio?.mimetype ?? "audio/ogg", meta);
      if (text) {
        msg.text = text.slice(0, 20_000);
        msg.transcribed = true;
      }
    } catch (err) {
      // Sin el texto: el audio llega igual, como "[audio]".
      this.logger.warn({ err: String(err).slice(0, 200), id: msg.id }, "whatsapp: no se pudo transcribir un audio");
    }
  }

  private async loadGroups(sock: WASocket): Promise<void> {
    try {
      const groups = await sock.groupFetchAllParticipating();
      for (const g of Object.values(groups)) this.groupNames.set(g.id, g.subject);
      if (this.cfg.listGroups) {
        // Solo para la configuración inicial (LIST_GROUPS=1): muestra nombre y JID de cada grupo.
        for (const g of Object.values(groups)) {
          this.logger.info({ group: g.subject, jid: g.id, participants: g.participants.length }, "grupo");
        }
      }
      if (this.cfg.privateGroupJid && !groups[this.cfg.privateGroupJid]) {
        this.logger.error("whatsapp: PRIVATE_GROUP_JID no corresponde a ningún grupo de la cuenta");
      }
    } catch (err) {
      this.logger.warn({ err: String(err) }, "whatsapp: no se pudieron leer los grupos");
    }
  }

  async send(cmd: SendCommand): Promise<void> {
    const check = checkSend(cmd, this.cfg.privateGroupJid, this.cfg.mediaHosts);
    if (!check.ok) {
      this.logger.error({ cmdId: cmd.cmdId, to: maskJid(cmd.to), reason: check.reason }, "whatsapp: envío rechazado");
      this.events.onSendFailed(cmd.cmdId, check.reason);
      return;
    }
    const sock = this.sock;
    if (!sock || this.status !== "open") {
      this.events.onSendFailed(cmd.cmdId, "WhatsApp no está conectado");
      return;
    }
    try {
      const to = this.cfg.privateGroupJid; // siempre el de la configuración local, nunca el recibido
      const quoted = cmd.quotedId ? { quoted: { key: { remoteJid: to, id: cmd.quotedId, fromMe: true }, message: {} } as WAMessage } : {};
      const content = cmd.image
        ? { image: { url: cmd.image.url }, ...(cmd.image.caption ?? cmd.text ? { caption: cmd.image.caption ?? cmd.text } : {}) }
        : { text: cmd.text ?? "" };
      const sent = await sock.sendMessage(to, content, quoted);
      const id = sent?.key?.id;
      if (!id) throw new Error("WhatsApp no devolvió ID");
      if (sent.message) this.rememberSent(id, sent.message);
      this.events.onSent(cmd.cmdId, id);
      // Enviar deja este dispositivo "en línea" y el celular deja de mostrar notificaciones.
      this.goOffline(sock);
    } catch (err) {
      this.logger.error({ cmdId: cmd.cmdId, err: String(err) }, "whatsapp: error al enviar");
      this.events.onSendFailed(cmd.cmdId, "error al enviar");
    }
  }

  /**
   * Marca este dispositivo como "no disponible". Mientras un dispositivo vinculado figura en línea,
   * WhatsApp no manda las notificaciones al celular.
   */
  private goOffline(sock: WASocket) {
    sock.sendPresenceUpdate("unavailable").catch((e) => this.logger.debug({ err: String(e) }, "whatsapp: presencia"));
  }

  private rememberSent(id: string, message: proto.IMessage) {
    this.sentCache.set(id, message);
    if (this.sentCache.size > 500) {
      const first = this.sentCache.keys().next().value;
      if (first) this.sentCache.delete(first);
    }
  }
}
