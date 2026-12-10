// Imagen de cada alternativa con el cotizador de vouchers (newbet-vouchers), igual que
// "Copiar → Como imagen": el cotizador arma el HTML (mismo diseño) y acá se le saca una foto
// con el navegador de Cloudflare al mismo ancho (792 px) y escala 2.

import puppeteer from "@cloudflare/puppeteer";
import type { Env } from "../env";
import { safeEqual } from "../util";
import type { QuoteOption } from "./agent";

/** Ancho del documento del cotizador al exportar (760 del voucher + márgenes). */
export const EXPORT_WIDTH = 792;
const SCALE = 2;
const DEFAULT_VOUCHERS_URL = "https://vouchers.newbet.com.ar";

/** "USD 1.234" (miles con punto, como en Argentina). */
export function formatPrice(amount: number, currency = "USD"): string {
  const n = Math.round(amount);
  return `${currency} ${n.toLocaleString("es-AR", { maximumFractionDigits: 0 })}`;
}

/** Precio de venta: precio de Sabre + recargo configurable (PRICE_MARKUP_PERCENT). */
export function salePrice(env: Pick<Env, "PRICE_MARKUP_PERCENT">, net: number): number {
  const pct = Number(env.PRICE_MARKUP_PERCENT ?? 0);
  return net * (1 + (Number.isFinite(pct) && pct > 0 ? pct : 0) / 100);
}

/** Solo los vuelos: sin pasajeros ni precio (el precio va en el borrador). */
export function voucherPayload(o: QuoteOption) {
  return { voucher: { segments: o.segments, passengers: [] } };
}

export async function voucherHtml(env: Env, o: QuoteOption): Promise<string> {
  if (!env.VOUCHERS_API_SECRET) throw new Error("Falta VOUCHERS_API_SECRET");
  const res = await fetch(`${env.VOUCHERS_URL ?? DEFAULT_VOUCHERS_URL}/api/air-voucher`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.VOUCHERS_API_SECRET}`, "content-type": "application/json" },
    body: JSON.stringify(voucherPayload(o)),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`cotizador: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  const { html } = (await res.json()) as { html: string };
  return html;
}

/**
 * Página que se fotografía: el HTML del cotizador tal cual, con Arimo (mismas medidas que Arial,
 * que no está en el navegador de Cloudflare) para que el texto ocupe lo mismo que en la página.
 */
export function photoPage(voucherHtml: string): string {
  const fonts =
    '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Arimo:ital,wght@0,400;0,700;1,400&display=block">' +
    "<style>@font-face{font-family:Arial;src:local('Arimo'),local('Liberation Sans')}html,body{margin:0;background:#fff}</style>";
  return /<head[^>]*>/i.test(voucherHtml) ? voucherHtml.replace(/<head[^>]*>/i, (h) => h + fonts) : fonts + voucherHtml;
}

/** Abre el navegador; si Cloudflare frena por límite (429), espera y reintenta. */
async function launch(browserBinding: Fetcher, waits = [15_000, 30_000, 45_000]) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await puppeteer.launch(browserBinding as never);
    } catch (err) {
      if (!/429|rate limit/i.test(String(err)) || attempt >= waits.length) throw err;
      await new Promise((r) => setTimeout(r, waits[attempt]));
    }
  }
}

/**
 * Saca la foto de varios vouchers con un solo navegador (Cloudflare limita cuántos se abren por minuto).
 * Devuelve, por cada HTML, la imagen o el error.
 */
export async function screenshots(browserBinding: Fetcher, htmls: string[]): Promise<(Uint8Array | Error)[]> {
  if (!htmls.length) return [];
  const browser = await launch(browserBinding);
  try {
    const page = await browser.newPage();
    const out: (Uint8Array | Error)[] = [];
    for (const html of htmls) {
      try {
        // Alto mínimo: la foto se recorta al alto real del contenido, como "Copiar → Como imagen".
        await page.setViewport({ width: EXPORT_WIDTH, height: 100, deviceScaleFactor: SCALE });
        await page.setContent(photoPage(html), { waitUntil: "load", timeout: 30_000 });
        // Esperar las fuentes (Arimo) y las imágenes (logo) antes de la foto.
        await page.evaluate("document.fonts.ready.then(() => Promise.all(Array.from(document.images, (i) => i.complete ? 0 : new Promise((r) => { i.onload = i.onerror = r; }))))");
        const height = Number(await page.evaluate("Math.ceil(document.documentElement.scrollHeight)")) || 100;
        await page.setViewport({ width: EXPORT_WIDTH, height, deviceScaleFactor: SCALE });
        const png = await page.screenshot({ type: "png", clip: { x: 0, y: 0, width: EXPORT_WIDTH, height } });
        out.push(png instanceof Uint8Array ? png : new Uint8Array(png as ArrayBuffer));
      } catch (err) {
        out.push(err instanceof Error ? err : new Error(String(err)));
      }
    }
    return out;
  } finally {
    await browser.close().catch(() => undefined);
  }
}

// ---------------------------------------------------------------- enlaces firmados para el gateway

const enc = new TextEncoder();

async function hmac(key: string, data: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(`media:${data}`)));
  return Array.from(sig.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** URL temporal (1 h) para que el gateway baje la imagen. */
export async function signedMediaUrl(env: Pick<Env, "PUBLIC_URL" | "BRIDGE_SECRET">, id: string, now = Date.now()): Promise<string> {
  const exp = Math.floor(now / 1000) + 3600;
  const sig = await hmac(env.BRIDGE_SECRET, `${id}.${exp}`);
  return `${env.PUBLIC_URL}/media/${id}.png?e=${exp}&s=${sig}`;
}

export async function verifyMediaUrl(env: Pick<Env, "BRIDGE_SECRET">, url: URL): Promise<string | undefined> {
  const m = /^\/media\/([A-Za-z0-9-]{8,64})\.png$/.exec(url.pathname);
  const exp = Number(url.searchParams.get("e"));
  const sig = url.searchParams.get("s") ?? "";
  if (!m || !Number.isFinite(exp) || exp * 1000 < Date.now()) return undefined;
  const want = await hmac(env.BRIDGE_SECRET, `${m[1]}.${exp}`);
  return (await safeEqual(sig, want)) ? m[1] : undefined;
}
