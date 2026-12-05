// Formato de los avisos al grupo privado (WhatsApp: *negrita*, _cursiva_).

import type { Category, Classification } from "./classifier";

export const CATEGORY_LABEL: Record<Category, string> = {
  pedido_nuevo: "Pedido nuevo",
  consulta_comercial: "Consulta comercial",
  seguimiento_cotizacion: "Seguimiento de cotización",
  modificacion_reserva: "Modificación de reserva",
  confirmacion_pasajeros: "Confirmación de pasajeros",
  requiere_humano: "Requiere tu atención",
  personal: "Personal",
  otro: "Otro",
};

const ICON: Partial<Record<Category, string>> = {
  pedido_nuevo: "🆕",
  consulta_comercial: "💬",
  seguimiento_cotizacion: "🔄",
  modificacion_reserva: "✏️",
  confirmacion_pasajeros: "✅",
  requiere_humano: "⚠️",
};

const CABIN: Record<string, string> = { economica: "económica", premium: "premium economy", business: "business", primera: "primera" };

export function requestCode(id: number): string {
  return `NB-${String(id).padStart(4, "0")}`;
}

/** +5491112345678 a partir de un JID de teléfono; undefined si es un LID o un grupo. */
export function phoneFromJid(jid: string | undefined): string | undefined {
  if (!jid?.endsWith("@s.whatsapp.net")) return undefined;
  const user = jid.split("@")[0]!.split(":")[0]!;
  return /^\d{8,15}$/.test(user) ? `+${user}` : undefined;
}

function fmtDate(d: string | null): string | undefined {
  if (!d) return undefined;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : d;
}

export function tripLine(c: Classification): string | undefined {
  const t = c.trip;
  const parts: string[] = [];
  if (t.destinations.length) parts.push(`${t.origin ?? "BUE"} → ${t.destinations.join(" → ")}`);
  const dates = [fmtDate(t.depart_date), fmtDate(t.return_date)].filter(Boolean).join(" – ");
  if (dates) parts.push(dates + (t.flexible_dates ? " (flexible)" : ""));
  const pax = [t.adults ? `${t.adults} ADT` : "", t.children ? `${t.children} CHD` : "", t.infants ? `${t.infants} INF` : ""].filter(Boolean).join(" ");
  if (pax) parts.push(pax);
  if (t.cabin) parts.push(CABIN[t.cabin] ?? t.cabin);
  if (t.budget) parts.push(`presupuesto ${t.budget}`);
  return parts.length ? `✈️ ${parts.join(" · ")}` : undefined;
}

export interface RequestCard {
  code: string;
  isUpdate: boolean;
  client: string;
  phone?: string;
  groupName?: string;
  classification: Classification;
}

export function requestCard(r: RequestCard): string {
  const c = r.classification;
  const icon = ICON[c.category] ?? "📌";
  const title = `${icon} *${r.code}* · ${CATEGORY_LABEL[c.category]}${r.isUpdate ? " (actualización)" : ""}`;
  const who = [r.client, r.phone, r.groupName ? `en "${r.groupName}"` : ""].filter(Boolean).join(" · ");
  const lines = [title, `👤 ${who}`, `📝 ${c.summary}`];
  const trip = tripLine(c);
  if (trip) lines.push(trip);
  if (c.trip.preferences.length) lines.push(`⭐ ${c.trip.preferences.join(", ")}`);
  if (c.missing_info.length) lines.push(`❓ Falta: ${c.missing_info.join(", ")}`);
  if (c.needs_human_reason) lines.push(`⚠️ ${c.needs_human_reason}`);
  lines.push(`_Confianza ${Math.round(Math.max(0, Math.min(1, c.confidence)) * 100)}%_`);
  return lines.join("\n");
}
