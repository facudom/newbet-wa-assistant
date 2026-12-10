import { applyD1Migrations, env } from "cloudflare:test";

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

// CRM: por defecto, como si el MCP no tuviera las claves (las pruebas de test/crm.test.ts lo reemplazan).
import { crmOverride } from "../src/crm";
export const defaultCrm = async () => ({ text: JSON.stringify({ estado: "no_configurado", error: { codigo: "NO_CONFIGURADO", mensaje: "sin CRM en pruebas" } }), isError: true });
crmOverride.call = defaultCrm;
