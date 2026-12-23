import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { pdfText } from "../src/pdftext.js";

describe("texto de PDF", () => {
  it("lee el localizador y los vuelos de un voucher", async () => {
    const text = await pdfText(new Uint8Array(readFileSync(new URL("./fixtures/voucher.pdf", import.meta.url))));
    expect(text).toContain("QXJKLM");
    expect(text).toMatch(/AR 1404/);
    expect(text).toMatch(/BRC/);
  });
  it("un archivo que no es PDF falla (y el mensaje sigue sin texto)", async () => {
    await expect(pdfText(new TextEncoder().encode("hola"))).rejects.toThrow();
  });
});
