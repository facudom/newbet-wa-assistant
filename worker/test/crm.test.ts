import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { parseCrmResult, registerRequestInCrm, splitName } from "../src/crm";

describe("CRM", () => {
  it("separa nombre y apellido y lee la referencia del MCP", () => {
    expect(splitName("Delfina Mindlin")).toEqual({ nombre: "Delfina", apellido: "Mindlin" });
    expect(splitName("Mica 🌸")).toEqual({ nombre: "Mica" });
    expect(parseCrmResult('{"estado":"registrado","referencia":"NEG-12"}')).toEqual({ estado: "registrado", referencia: "NEG-12" });
    expect(parseCrmResult('{"estado":"pendiente","referenciaLocal":"local:whatsapp:ab"}')).toEqual({ estado: "pendiente", referencia: "local:whatsapp:ab" });
  });

  it("registra el pedido con los datos del viaje y guarda la referencia; nunca pide el teléfono al modelo", async () => {
    const row = await env.DB.prepare(
      "INSERT INTO requests (chat_hash, category, client_name, summary, data) VALUES ('pedido-directo', 'pedido_nuevo', 'Pedido directo', 'PDP-AEP 27/12', ?) RETURNING id",
    )
      .bind(JSON.stringify({ trip: { origin: "PDP", destinations: ["AEP"], depart_date: "2026-12-27", return_date: null } }))
      .first<{ id: number }>();
    const calls: { name: string; args: Record<string, unknown> }[] = [];
    const msg = await registerRequestInCrm(env, row!.id, { nombre: "Delfina", apellido: "Mindlin", telefono: "+5491155555555" }, async (name, args) => {
      calls.push({ name, args });
      return { text: '{"estado":"registrado","referencia":"NEG-7"}' };
    });
    expect(msg).toContain("NEG-7");
    expect(calls[0]!.name).toBe("crm_registrar_pedido");
    expect(calls[0]!.args).toMatchObject({
      chat_id: "pedido-directo",
      primer_mensaje_id: expect.stringMatching(/^NB-\d{4}$/),
      cliente: { nombre: "Delfina", apellido: "Mindlin", telefono: "+5491155555555" },
      destino: "PDP-AEP",
      desde: "2026-12-27",
    });
    const saved = await env.DB.prepare("SELECT crm_ref, crm_status FROM requests WHERE id = ?").bind(row!.id).first();
    expect(saved).toEqual({ crm_ref: "NEG-7", crm_status: "registrado" });
  });

  it("cliente nuevo sin apellido: el aviso dice qué falta y cómo cargarlo", async () => {
    const row = await env.DB.prepare(
      "INSERT INTO requests (chat_hash, category, client_name, summary, data) VALUES ('pedido-directo', 'pedido_nuevo', 'Pedido directo', 'x', '{}') RETURNING id",
    ).first<{ id: number }>();
    const msg = await registerRequestInCrm(env, row!.id, { nombre: "Mari" }, async () => ({
      text: '{"estado":"error","error":{"codigo":"FALTAN_DATOS_CLIENTE","mensaje":"El cliente no está en el CRM"}}',
      isError: true,
    }));
    expect(msg).toMatch(/^No se pudo registrar NB-\d{4} en el CRM: el cliente es nuevo y el CRM pide nombre y apellido/);
    expect(msg).toContain("a nombre de Nombre Apellido");
  });
});
