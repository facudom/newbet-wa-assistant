// Configuración del gateway, solo desde variables de entorno (docker compose / .env del VPS).

export interface GatewayConfig {
  /** wss://<worker>/bridge */
  bridgeUrl: string;
  /** Secreto compartido con el Worker (BRIDGE_SECRET), ≥ 32 caracteres. */
  bridgeSecret: string;
  /** Clave AES-256 en base64 (32 bytes) para cifrar la sesión de WhatsApp y la bandeja de salida. */
  sessionKey: Buffer;
  /** Único destino permitido para enviar mensajes (grupo privado). Vacío = no se puede enviar nada. */
  privateGroupJid: string;
  /** Hosts desde los que se aceptan imágenes para enviar (URLs https). */
  mediaHosts: string[];
  dataDir: string;
  healthPort: number;
  /** Mensajes recuperados más viejos que esto no se reenvían al Worker. */
  recoveryWindowHours: number;
  /** Muestra en el log los grupos (nombre + JID) al conectar, para configurar PRIVATE_GROUP_JID. */
  listGroups: boolean;
  /** Si está, se vincula con código de 8 caracteres para este número (solo dígitos, con código de país) en vez de QR. */
  pairingPhone?: string;
  logLevel: string;
  baileysLogLevel: string;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name]?.trim();
  if (!v) throw new Error(`Falta la variable de entorno ${name}`);
  return v;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const bridgeUrl = required(env, "BRIDGE_URL");
  const u = new URL(bridgeUrl);
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  if (u.protocol !== "wss:" && !(local && u.protocol === "ws:")) {
    throw new Error("BRIDGE_URL tiene que ser wss:// (ws:// solo para localhost)");
  }

  const bridgeSecret = required(env, "BRIDGE_SECRET");
  if (bridgeSecret.length < 32) throw new Error("BRIDGE_SECRET tiene que tener al menos 32 caracteres");

  const sessionKey = Buffer.from(required(env, "SESSION_KEY"), "base64");
  if (sessionKey.length !== 32) throw new Error("SESSION_KEY tiene que ser 32 bytes en base64 (openssl rand -base64 32)");

  const privateGroupJid = (env.PRIVATE_GROUP_JID ?? "").trim();
  if (privateGroupJid && !privateGroupJid.endsWith("@g.us")) {
    throw new Error("PRIVATE_GROUP_JID tiene que ser el JID de un grupo (termina en @g.us)");
  }

  const pairingPhone = (env.PAIRING_PHONE ?? "").replace(/\D/g, "");
  if (pairingPhone && (pairingPhone.length < 10 || pairingPhone.length > 15)) {
    throw new Error("PAIRING_PHONE tiene que ser tu número con código de país, solo dígitos (ej. 5491112345678)");
  }

  return {
    bridgeUrl,
    bridgeSecret,
    sessionKey,
    privateGroupJid,
    mediaHosts: (env.MEDIA_HOSTS ?? u.hostname)
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
    dataDir: env.DATA_DIR?.trim() || "/data",
    healthPort: Number(env.HEALTH_PORT ?? 8080),
    recoveryWindowHours: Number(env.RECOVERY_WINDOW_HOURS ?? 24),
    listGroups: env.LIST_GROUPS === "1" || env.LIST_GROUPS === "true",
    ...(pairingPhone ? { pairingPhone } : {}),
    logLevel: env.LOG_LEVEL?.trim() || "info",
    baileysLogLevel: env.BAILEYS_LOG_LEVEL?.trim() || "error",
  };
}
