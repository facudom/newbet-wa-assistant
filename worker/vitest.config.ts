import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        // Sin conexión remota: la IA (Whisper) se reemplaza en las pruebas.
        remoteBindings: false,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            BRIDGE_SECRET: "b".repeat(64),
            ADMIN_TOKEN: "a".repeat(64),
            HASH_KEY: "h".repeat(64),
            PRIVATE_GROUP_JID: "120363000000000001@g.us",
            AUTO_QUOTE: "0",
            // Sin CRM real en las pruebas: test/apply-migrations.ts responde "no configurado" salvo que la prueba lo cambie.
            CRM_ENABLED: "1",
            VOUCHERS_API_SECRET: "v".repeat(40),
          },
        },
      }),
    ],
    test: { setupFiles: ["./test/apply-migrations.ts"] },
  };
});
