// Registro de pedidos de WhatsApp en el CRM, a través del MCP de Sabre (crm_registrar_pedido, perfil asistente).
//
// El teléfono y el nombre del contacto los pone el código desde el chat: el modelo nunca los ve
// (las conversaciones le llegan sin teléfonos), así que no se le pide que los complete.
// Un pedido = chat + código NB-xxxx: repetirlo actualiza el mismo negocio, no duplica.

import { chatStub, type Env } from "./env";
import { McpClient } from "./sabre/mcp-client";
import { requestCode } from "./notify";

export interface CrmOverrides {
  nombre?: string;
  apellido?: string;
  telefono?: string;
  email?: string;
  pasajeros?: { nombre: string; apellido: string }[];
  resumen?: string;
}

type Call = (name: string, args: Record<string, unknown>) => Promise<{ text: string; isError?: boolean }>;

interface TripData {
  trip?: { origin?: string | null; destinations?: string[]; depart_date?: string | null; return_date?: string | null };
}

/** "Juan Pérez" → nombre Juan, apellido Pérez. Un solo nombre queda como nombre. */
export function splitName(full: string | undefined): { nombre?: string; apellido?: string } {
  const parts = (full ?? "").replace(/[^\p{L}\p{M}' .-]/gu, " ").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return {};
  if (parts.length === 1) return { nombre: parts[0] };
  return { nombre: parts.slice(0, -1).join(" "), apellido: parts.at(-1) };
}

/** Saca la referencia del texto que devuelve el MCP (JSON con "referencia" o "referenciaLocal"). */
export function parseCrmResult(text: string): { referencia?: string; estado?: string } {
  try {
    const j = JSON.parse(text) as { referencia?: string; referenciaLocal?: string; estado?: string };
    return { ...(j.referencia ?? j.referenciaLocal ? { referencia: j.referencia ?? j.referenciaLocal } : {}), ...(j.estado ? { estado: j.estado } : {}) };
  } catch {
    const ref = /"?referencia(?:Local)?"?\s*[:=]\s*"?([^\s",}]+)/i.exec(text)?.[1];
    const estado = /"?estado"?\s*[:=]\s*"?(\w+)/i.exec(text)?.[1];
    return { ...(ref ? { referencia: ref } : {}), ...(estado ? { estado } : {}) };
  }
}

/** Registra (o actualiza) el pedido en el CRM. Devuelve un texto corto para el grupo o el asistente. */
export async function registerRequestInCrm(env: Env, requestId: number, overrides: CrmOverrides = {}, call?: Call): Promise<string> {
  const code = requestCode(requestId);
  const req = await env.DB.prepare("SELECT chat_hash, client_name, summary, data FROM requests WHERE id = ?")
    .bind(requestId)
    .first<{ chat_hash: string; client_name: string | null; summary: string; data: string | null }>();
  if (!req) return `No existe ${code}.`;

  const contact: { phone?: string; clientName?: string } = req.chat_hash === "pedido-directo" ? {} : await chatStub(env, req.chat_hash).contact();
  const name = splitName(contact.clientName ?? (req.client_name && req.client_name !== "Pedido directo" ? req.client_name : undefined));
  let data: TripData = {};
  try {
    data = JSON.parse(req.data ?? "{}") as TripData;
  } catch {
    /* datos viejos */
  }
  const t = data.trip ?? {};
  const destino = [t.origin, ...(t.destinations ?? [])].filter(Boolean).join("-");
  const cliente = {
    ...name,
    ...(contact.phone ? { telefono: contact.phone } : {}),
    ...Object.fromEntries(Object.entries({ nombre: overrides.nombre, apellido: overrides.apellido, telefono: overrides.telefono, email: overrides.email }).filter(([, v]) => v?.trim())),
  };
  const args: Record<string, unknown> = {
    chat_id: req.chat_hash,
    primer_mensaje_id: code,
    ...(Object.keys(cliente).length ? { cliente } : {}),
    ...(overrides.pasajeros?.length ? { pasajeros: overrides.pasajeros } : {}),
    ...(destino ? { destino: destino.slice(0, 160) } : {}),
    ...(t.depart_date ? { desde: t.depart_date } : {}),
    ...(t.return_date ? { hasta: t.return_date } : {}),
    resumen: `${code} (WhatsApp): ${overrides.resumen ?? req.summary}`.slice(0, 4000),
  };

  const run: Call = call ?? ((n, a) => new McpClient(env.SABRE).callTool(n, a));
  const r = await run("crm_registrar_pedido", args);
  const { referencia, estado } = parseCrmResult(r.text);
  if (r.isError || !referencia) {
    await env.DB.prepare("UPDATE requests SET crm_status = 'error' WHERE id = ?").bind(requestId).run();
    if (/FALTAN_DATOS_CLIENTE/.test(r.text)) {
      const tiene = name.nombre ? ` (WhatsApp solo trae "${[name.nombre, name.apellido].filter(Boolean).join(" ")}")` : "";
      return `No se pudo registrar ${code} en el CRM: el cliente es nuevo y el CRM pide nombre y apellido${tiene}. Escribime en el grupo "registrá ${code} en el CRM a nombre de Nombre Apellido".`;
    }
    return `No se pudo registrar ${code} en el CRM: ${r.text.slice(0, 300)}`;
  }
  await env.DB.prepare("UPDATE requests SET crm_ref = ?, crm_status = ? WHERE id = ?").bind(referencia, estado ?? "registrado", requestId).run();
  const sinTel = contact.phone || overrides.telefono ? "" : " (el chat no trae número de teléfono: WhatsApp lo identifica con un ID privado)";
  return `${code} ${estado === "pendiente" ? "quedó pendiente en el CRM (se reintenta solo)" : "registrado en el CRM"}. Referencia: ${referencia}${sinTel}`;
}
