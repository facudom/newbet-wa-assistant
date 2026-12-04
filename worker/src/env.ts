import type { WaBridge } from "./bridge";

export interface Env {
  WA_BRIDGE: DurableObjectNamespace<WaBridge>;
  DB: D1Database;
  /** Se carga en el panel de Cloudflare (keep_vars). */
  PRIVATE_GROUP_JID?: string;
  OWNER_JIDS?: string;
  BRIDGE_SECRET: string;
  ADMIN_TOKEN: string;
  HASH_KEY: string;
}

export function bridgeStub(env: Env): DurableObjectStub<WaBridge> {
  return env.WA_BRIDGE.get(env.WA_BRIDGE.idFromName("singleton"));
}

export function list(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}
