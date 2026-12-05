// Comando "disponibilidad Buenos Aires–Miami 20/12": Claude pasa el texto a origen/destino/fecha y
// se muestra la pantalla de disponibilidad de Sabre en el grupo (solo consulta).

import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import * as z from "zod/v4";
import { CLASSIFIER_MODEL } from "../classifier";

export const AvailabilityQuery = z.object({
  origen: z.string().describe("Código IATA de ciudad o aeropuerto (BUE, EZE, AEP, MIA...), '' si no se entiende"),
  destino: z.string().describe("Código IATA, '' si no se entiende"),
  fecha: z.string().describe("AAAA-MM-DD, siempre a futuro; '' si no hay fecha"),
  hora: z.string().describe("HH:MM si la pidió, si no ''"),
  aerolinea: z.string().describe("Código de 2 letras si la pidió (American = AA), si no ''"),
});
export type AvailabilityQuery = z.infer<typeof AvailabilityQuery>;

const SYSTEM = `Convertís un pedido de disponibilidad aérea escrito por un agente de viajes argentino en los datos para Sabre.
Ciudades a código IATA de ciudad (Buenos Aires = BUE salvo que diga Ezeiza = EZE o Aeroparque = AEP; Punta del Este = PDP;
Miami = MIA; Madrid = MAD; Nueva York = NYC; Córdoba = COR; Bariloche = BRC). Fechas dd/mm sin año: la próxima a futuro.
Si falta origen, destino o fecha, dejalo vacío: no inventes.`;

export async function parseAvailability(apiKey: string, text: string, today: string): Promise<AvailabilityQuery> {
  const client = new Anthropic({ apiKey, maxRetries: 2, timeout: 60_000 });
  const r = await client.beta.messages.parse({
    model: CLASSIFIER_MODEL,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    max_tokens: 1024,
    system: [{ type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: `Hoy es ${today}. Pedido: ${text.slice(0, 300)}` }],
    output_config: { effort: "low", format: betaZodOutputFormat(AvailabilityQuery) },
  });
  if (!r.parsed_output) throw new Error("no entendí el pedido");
  return r.parsed_output;
}

/** Argumentos para sabre_disponibilidad, o el motivo por el que no se puede buscar. */
export function availabilityArgs(q: AvailabilityQuery): Record<string, string> | string {
  const code = (s: string) => s.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(code(q.origen)) || !/^[A-Z]{3}$/.test(code(q.destino))) return "no entendí el origen o el destino";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(q.fecha.trim())) return "no entendí la fecha";
  return {
    origen: code(q.origen),
    destino: code(q.destino),
    fecha: q.fecha.trim(),
    ...(/^\d{1,2}:\d{2}$/.test(q.hora.trim()) ? { hora: q.hora.trim() } : {}),
    ...(/^[A-Z0-9]{2}$/.test(code(q.aerolinea)) ? { aerolinea: code(q.aerolinea) } : {}),
  };
}
