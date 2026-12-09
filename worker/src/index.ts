// Worker del asistente de WhatsApp de New Bet.
//
//   GET  /health                 estado mínimo (público, sin datos)
//   GET  /bridge                 WebSocket del gateway (handshake HMAC)
//   *    /admin/...              administración (Bearer ADMIN_TOKEN)
//        GET  /admin/status
//        POST /admin/pause | /admin/resume
//        POST /admin/ping          {"text"?: string}  → mensaje de prueba al grupo privado
//        POST /admin/exclusions    {"jid": string, "label": string}
//        POST /admin/groups        {"jid": string, "label": string}   → incluir un grupo en el análisis
//        DELETE /admin/groups      {"jid": string}
//        GET  /admin/requests?limit=20
//        POST /admin/quote         {"request": 1, "instruction"?: string}  → cotizar un pedido
//        GET  /admin/audit?limit=50

import { AUTH_HEADER, MAX_AUDIO_BYTES, TRANSCRIBE_META_HEADER, verifyHandshake, type TranscribeMeta } from "../../shared/protocol";
import { transcribeAudio } from "./transcribe";
import { bridgeStub, type Env } from "./env";
import { verifyMediaUrl } from "./quote/image";
import { quotesStub } from "./quote/runner";
import { audit, chatHash, json, safeEqual } from "./util";

export { WaBridge } from "./bridge";
export { ChatSession } from "./chat";
export { QuoteRunner } from "./quote/runner";

async function isAdmin(request: Request, env: Env): Promise<boolean> {
  const h = request.headers.get("authorization") ?? "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : "";
  return Boolean(env.ADMIN_TOKEN && env.ADMIN_TOKEN.length >= 32 && token) && (await safeEqual(token, env.ADMIN_TOKEN));
}

async function admin(request: Request, env: Env, path: string): Promise<Response> {
  if (!(await isAdmin(request, env))) return json({ error: "unauthorized" }, 401);
  const bridge = bridgeStub(env);
  const method = request.method;

  if (method === "GET" && path === "/admin/status") {
    return json({ ...(await bridge.status()), recentCommands: await bridge.recentCommands(10) });
  }
  if (method === "POST" && path === "/admin/pause") {
    await bridge.setPaused(true, "admin");
    return json({ paused: true });
  }
  if (method === "POST" && path === "/admin/resume") {
    await bridge.setPaused(false, "admin");
    return json({ paused: false });
  }
  if (method === "POST" && path === "/admin/ping") {
    const body = (await request.json().catch(() => ({}))) as { text?: unknown };
    const text = typeof body.text === "string" && body.text.trim() ? body.text.slice(0, 500) : "🟢 Asistente New Bet: prueba de conexión.";
    const r = await bridge.sendToPrivateGroup({ text, force: true }, "admin");
    return json(r, r.ok ? 202 : 409);
  }
  if (method === "POST" && path === "/admin/exclusions") {
    const body = (await request.json().catch(() => ({}))) as { jid?: unknown; label?: unknown };
    if (typeof body.jid !== "string" || !/^[0-9A-Za-z.:_-]+@(s\.whatsapp\.net|g\.us|lid)$/.test(body.jid)) return json({ error: "jid inválido" }, 400);
    const label = typeof body.label === "string" ? body.label.slice(0, 100) : "sin etiqueta";
    const hash = await chatHash(env.HASH_KEY, body.jid);
    await env.DB.prepare("INSERT INTO exclusions (chat_hash, label) VALUES (?, ?) ON CONFLICT(chat_hash) DO UPDATE SET label = excluded.label").bind(hash, label).run();
    await audit(env.DB, "admin", "exclusion_add", { label });
    return json({ ok: true, label });
  }
  if (path === "/admin/groups" && (method === "POST" || method === "DELETE")) {
    const body = (await request.json().catch(() => ({}))) as { jid?: unknown; label?: unknown };
    if (typeof body.jid !== "string" || !/^[0-9A-Za-z.:_-]+@g\.us$/.test(body.jid)) return json({ error: "jid de grupo inválido" }, 400);
    const hash = await chatHash(env.HASH_KEY, body.jid);
    if (method === "DELETE") {
      await env.DB.prepare("DELETE FROM included_groups WHERE chat_hash = ?").bind(hash).run();
      await audit(env.DB, "admin", "group_remove");
      return json({ ok: true });
    }
    const label = typeof body.label === "string" ? body.label.slice(0, 100) : "sin etiqueta";
    await env.DB.prepare("INSERT INTO included_groups (chat_hash, label) VALUES (?, ?) ON CONFLICT(chat_hash) DO UPDATE SET label = excluded.label").bind(hash, label).run();
    await audit(env.DB, "admin", "group_add", { label });
    return json({ ok: true, label });
  }
  if (method === "GET" && path === "/admin/requests") {
    const limit = Math.min(100, Math.max(1, Number(new URL(request.url).searchParams.get("limit") ?? 20) || 20));
    const { results } = await env.DB.prepare(
      "SELECT id, category, status, client_name, summary, needs_human, created_at, updated_at FROM requests ORDER BY id DESC LIMIT ?",
    )
      .bind(limit)
      .all();
    return json(results);
  }
  if (method === "POST" && path === "/admin/quote") {
    const body = (await request.json().catch(() => ({}))) as { request?: unknown; instruction?: unknown };
    const id = Number(body.request);
    if (!Number.isInteger(id) || id < 1) return json({ error: "request inválido" }, 400);
    const instruction = typeof body.instruction === "string" ? body.instruction.slice(0, 500) : undefined;
    return json(await quotesStub(env).enqueue(id, instruction), 202);
  }
  if (method === "GET" && path === "/admin/audit") {
    const limit = Math.min(200, Math.max(1, Number(new URL(request.url).searchParams.get("limit") ?? 50) || 50));
    const { results } = await env.DB.prepare("SELECT at, actor, action, detail FROM audit_log ORDER BY id DESC LIMIT ?").bind(limit).all();
    return json(results);
  }
  return json({ error: "not found" }, 404);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health") return json({ ok: true });

    // Imágenes de las cotizaciones: solo con enlace firmado y vigente (lo usa el gateway).
    if (url.pathname.startsWith("/media/")) {
      const id = await verifyMediaUrl(env, url);
      const png = id ? await quotesStub(env).media(id) : undefined;
      if (!png) return new Response("Not found", { status: 404 });
      return new Response(png, { headers: { "content-type": "image/png", "cache-control": "private, no-store" } });
    }

    if (url.pathname === "/bridge") {
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("Se esperaba WebSocket", { status: 426 });
      const nonce = await verifyHandshake(env.BRIDGE_SECRET, request.headers.get(AUTH_HEADER));
      if (!nonce) {
        await audit(env.DB, "gateway", "handshake_rejected");
        return new Response("Unauthorized", { status: 401 });
      }
      return bridgeStub(env).fetch(request);
    }

    // Notas de voz que manda el gateway: se transcriben solo si el chat corresponde (no lista negra, etc.).
    if (url.pathname === "/transcribe" && request.method === "POST") {
      if (!(await verifyHandshake(env.BRIDGE_SECRET, request.headers.get(AUTH_HEADER)))) return new Response("Unauthorized", { status: 401 });
      let meta: TranscribeMeta;
      try {
        meta = JSON.parse(atob(request.headers.get(TRANSCRIBE_META_HEADER) ?? "")) as TranscribeMeta;
        if (typeof meta.chatJid !== "string" || typeof meta.fromMe !== "boolean") throw new Error();
      } catch {
        return new Response("Bad request", { status: 400 });
      }
      const audio = new Uint8Array(await request.arrayBuffer());
      if (!audio.byteLength || audio.byteLength > MAX_AUDIO_BYTES) return json({ skipped: "size" });
      const allowed = await bridgeStub(env).transcribeAllowed(meta);
      if (allowed !== "ok") return json({ skipped: allowed });
      try {
        const text = await transcribeAudio(env, audio);
        await audit(env.DB, "system", "transcribed", { bytes: audio.byteLength, chars: text.length });
        return json({ text });
      } catch (err) {
        await audit(env.DB, "system", "transcribe_error", { error: String(err).slice(0, 200) });
        return json({ skipped: "error" }, 502);
      }
    }

    if (url.pathname.startsWith("/admin/")) return admin(request, env, url.pathname);

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
