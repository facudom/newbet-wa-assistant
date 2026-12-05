// Minimización de datos personales antes de mandar texto a un servicio externo (Claude).
// Se reemplazan teléfonos, mails, documentos y números de tarjeta; se conservan fechas,
// precios, códigos de vuelo y nombres (hacen falta para cotizar).

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// Pasaporte o documento alfanumérico: 1-3 letras + 6-9 dígitos (AAB123456).
const PASSPORT = /\b[A-Z]{1,3}\d{6,9}\b/g;
// Secuencias numéricas largas (teléfonos, DNI con puntos, tarjetas, CUIT).
const LONG_NUMBER = /\+?\d[\d\s().-]{6,}\d/g;
const DATE_LIKE = /^\d{1,2}[-./ ]\d{1,2}[-./ ]\d{2,4}$/;

export function redactPii(text: string): string {
  return text
    .replace(EMAIL, "[EMAIL]")
    .replace(PASSPORT, "[DOCUMENTO]")
    .replace(LONG_NUMBER, (m) => {
      const digits = m.replace(/\D/g, "").length;
      if (digits < 8 || DATE_LIKE.test(m.trim())) return m;
      return "[NUMERO]";
    });
}

/** Mensajes que por sí solos no son un pedido (saludos de cierre, risas, emojis). */
const TRIVIAL =
  /^(?:(?:ok|oka?y?|oki|dale|listo|joya|genial|perfecto|buen[ií]simo|gracias+|mil|muchas|s[ií]|no|jaja\S*|jeje\S*|ja|👍|🙏|❤️|😂|😊|👌|🙌)[\s,!.]*)+$/i;
const EMOJI_ONLY = /^[\p{Extended_Pictographic}\p{Emoji_Component}\s]+$/u;

export function isTrivial(text: string | undefined): boolean {
  const t = (text ?? "").trim();
  if (!t) return true;
  return TRIVIAL.test(t) || EMOJI_ONLY.test(t);
}

/** Palabras que justifican volver a clasificar un chat marcado como personal. */
const TRAVEL =
  /\b(vuelos?|pasajes?|cotiz\w*|viaj\w*|reserv\w*|hotel\w*|a[eé]re\w*|ida|vuelta|business|turista|econ[oó]mic\w*|equipaje|tarifa\w*|boletos?|pnr|aerol[ií]ne\w*|destino|salida|crucero\w*|paquetes?|vencimiento|emisi[oó]n|localizador|pasajer\w*)\b/i;

export function looksTravelRelated(text: string | undefined): boolean {
  return TRAVEL.test(text ?? "");
}
