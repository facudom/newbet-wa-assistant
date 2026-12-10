const enc = new TextEncoder();

/** Seudónimo estable de un chat: HMAC-SHA256(HASH_KEY, jid normalizado), 32 hex. */
export async function chatHash(key: string, jid: string): Promise<string> {
  const [user = "", server = ""] = jid.toLowerCase().split("@");
  const norm = `${user.split(":")[0]}@${server}`;
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(norm)));
  return Array.from(sig.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Comparación de secretos en tiempo constante. */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(a)), crypto.subtle.digest("SHA-256", enc.encode(b))]);
  const x = new Uint8Array(ha);
  const y = new Uint8Array(hb);
  let diff = a.length === b.length ? 0 : 1;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8" } });
}

export async function audit(db: D1Database, actor: string, action: string, detail?: Record<string, unknown>): Promise<void> {
  await db
    .prepare("INSERT INTO audit_log (actor, action, detail) VALUES (?, ?, ?)")
    .bind(actor, action, detail ? JSON.stringify(detail) : null)
    .run();
}

/**
 * Texto de terceros (mensajes de clientes, conversaciones) dentro de etiquetas de un prompt: sin "<", así nadie
 * puede cerrar la etiqueta (por ejemplo "</conversacion>") y escribir afuera como si fuera una instrucción.
 */
export function asPromptData(text: string): string {
  return text.replace(/</g, "‹");
}
