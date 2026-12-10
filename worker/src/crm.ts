// CRM de New Bet: los pedidos de WhatsApp se cargan con la herramienta crm_registrar_pedido del MCP de
// Sabre (perfil "asistente": el MCP usa la clave de WhatsApp, que vive solo en sus secretos; acá no hay
// claves). La referencia que devuelve se guarda en el pedido (D1) y viaja explícita hasta la cotización:
// nunca se deduce el negocio por el último chat, el nombre o el destino.
//
// Identidad del pedido en el CRM: chat (JID canónico) + primer mensaje de ESE pedido. Los mensajes que
// continúan el pedido reusan la misma clave; un pedido nuevo del mismo chat lleva la de su primer mensaje.

import type { Classification } from "./classifier";
import type { Env } from "./env";
import { McpClient, type McpCallResult } from "./sabre/mcp-client";

/** Punto de reemplazo para pruebas. */
export const crmOverride: { call?: (name: string, args: Record<string, unknown>) => Promise<McpCallResult> } = {};

export function crmEnabled(env: Env): boolean {
  return env.CRM_ENABLED === "1";
}

export interface CrmPedidoResult {
  estado: string;
  referencia?: string;
  codigo?: string;
  error?: string;
}

export function parseCrm(r: McpCallResult): CrmPedidoResult & Record<string, unknown> {
  try {
    const { error, ...o } = JSON.parse(r.text) as Record<string, unknown> & { error?: { codigo?: string; mensaje?: string } };
    return {
      ...o,
      estado: String(o.estado ?? (r.isError ? "error" : "desconocido")),
      ...(typeof o.referencia === "string" ? { referencia: o.referencia } : {}),
      ...(typeof o.codigo === "string" ? { codigo: o.codigo } : {}),
      ...(error ? { error: `${error.codigo ?? ""}: ${error.mensaje ?? ""}`.slice(0, 300) } : {}),
    };
  } catch {
    return { estado: "error", error: r.text.slice(0, 300) };
  }
}

/** Nombre visible de WhatsApp → nombre y apellido (solo si hay al menos dos palabras; nunca se inventa). */
export function splitName(name: string | undefined): { nombre?: string; apellido?: string } {
  const parts = (name ?? "").replace(/[^\p{L}\p{M}'\s-]/gu, " ").trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return parts[0] ? { nombre: parts[0].slice(0, 80) } : {};
  return { nombre: parts.slice(0, -1).join(" ").slice(0, 80), apellido: parts[parts.length - 1]!.slice(0, 80) };
}

/** Chat ficticio de "simular" (mismo valor que SIMULATED_CHAT en bridge.ts). */
export const SIMULATED_CRM_CHAT = "cliente-de-prueba@s.whatsapp.net";
/** Cliente fijo con el que "simular" carga pedidos en el CRM (el chat ficticio no tiene teléfono). */
export const SIMULATED_CRM_CLIENT = { nombre: "Cliente", apellido: "Prueba WhatsApp", email: "cliente-prueba-whatsapp@newbet.com.ar" };

const isoDate = (d: string | null | undefined) => (d && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : undefined);

export async function registrarPedido(
  env: Env,
  p: { chatJid: string; primerMensajeId: string; clientName?: string; phone?: string; c: Classification; continuation?: boolean },
): Promise<CrmPedidoResult> {
  const t = p.c.trip;
  const resumen = [p.c.summary, t.preferences?.length ? `Preferencias: ${t.preferences.join(", ")}.` : "", p.c.missing_info?.length ? `Falta: ${p.c.missing_info.join(", ")}.` : ""]
    .filter(Boolean)
    .join(" ");
  const args: Record<string, unknown> = {
    chat_id: p.chatJid.slice(0, 100),
    primer_mensaje_id: p.primerMensajeId.slice(0, 90),
    cliente: p.chatJid === SIMULATED_CRM_CHAT ? SIMULATED_CRM_CLIENT : { ...splitName(p.clientName), ...(p.phone ? { telefono: p.phone } : {}) },
    ...(t.destinations?.length ? { destino: t.destinations.join(", ").slice(0, 160) } : {}),
    ...(isoDate(t.depart_date) ? { desde: t.depart_date } : {}),
    ...(isoDate(t.return_date) ? { hasta: t.return_date } : {}),
    // Al continuar un pedido no se pisa el resumen original (lo que no se manda queda como estaba).
    ...(p.continuation ? {} : { resumen: resumen.slice(0, 4000) }),
  };
  const call = crmOverride.call ?? ((n: string, a: Record<string, unknown>) => new McpClient(env.SABRE).callTool(n, a));
  return parseCrm(await call("crm_registrar_pedido", args));
}
