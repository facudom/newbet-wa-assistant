// Texto de los PDF que llegan por WhatsApp (vouchers, e-tickets, itinerarios), leído acá en el VPS:
// el archivo no sale a ningún servicio. Al Worker llega solo un recorte del texto.

import { getDocumentProxy } from "unpdf";
import { MAX_DOC_TEXT } from "../../shared/protocol.js";
/** Páginas que se leen como máximo. */
const MAX_PAGES = 5;

export async function pdfText(data: Uint8Array): Promise<string> {
  const pdf = await getDocumentProxy(data);
  try {
    const pages = Math.min(pdf.numPages, MAX_PAGES);
    const parts: string[] = [];
    for (let i = 1; i <= pages; i++) {
      const page = await pdf.getPage(i);
      const content = await page.getTextContent();
      parts.push(content.items.map((it) => ("str" in it ? it.str + (it.hasEOL ? "\n" : " ") : "")).join(""));
    }
    return parts
      .join("\n")
      .replace(/[ \t]+/g, " ")
      .replace(/\n\s*\n+/g, "\n")
      .trim()
      .slice(0, MAX_DOC_TEXT);
  } finally {
    await pdf.cleanup?.();
  }
}
