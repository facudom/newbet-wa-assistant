// Estado de autenticación de Baileys cifrado en disco.
//
// Igual que useMultiFileAuthState de Baileys (un archivo por clave), pero cada archivo va
// cifrado con AES-256-GCM y el nombre del archivo como AAD (no se puede mover un archivo
// cifrado al lugar de otro). Sin la SESSION_KEY la carpeta no sirve para nada.

import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BufferJSON, initAuthCreds, proto, type AuthenticationCreds, type AuthenticationState, type SignalDataTypeMap } from "@whiskeysockets/baileys";
import { decrypt, encrypt } from "./crypto.js";

function safeName(file: string): string {
  return file.replace(/\//g, "__").replace(/:/g, "-");
}

export async function useEncryptedAuthState(
  folder: string,
  key: Buffer,
): Promise<{ state: AuthenticationState; saveCreds: () => Promise<void>; hasSession: boolean }> {
  await mkdir(folder, { recursive: true, mode: 0o700 });

  // Escrituras serializadas por archivo (Baileys escribe en paralelo).
  const locks = new Map<string, Promise<unknown>>();
  const withLock = <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    const prev = locks.get(name) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    locks.set(
      name,
      next.catch(() => undefined),
    );
    return next;
  };

  const write = (data: unknown, file: string) => {
    const name = safeName(file);
    return withLock(name, async () => {
      const path = join(folder, `${name}.enc`);
      const tmp = `${path}.tmp`;
      await writeFile(tmp, encrypt(key, JSON.stringify(data, BufferJSON.replacer), name), { mode: 0o600 });
      await rename(tmp, path); // escritura atómica
    });
  };

  const read = (file: string): Promise<unknown> => {
    const name = safeName(file);
    return withLock(name, async () => {
      let blob: Buffer;
      try {
        blob = await readFile(join(folder, `${name}.enc`));
      } catch {
        return null;
      }
      // Si no se puede descifrar (clave equivocada) es un error grave: no se ignora.
      return JSON.parse(decrypt(key, blob, name).toString("utf8"), BufferJSON.reviver);
    });
  };

  const remove = (file: string) => {
    const name = safeName(file);
    return withLock(name, async () => {
      await unlink(join(folder, `${name}.enc`)).catch(() => undefined);
    });
  };

  const stored = (await read("creds.json")) as AuthenticationCreds | null;
  const creds: AuthenticationCreds = stored ?? initAuthCreds();

  return {
    hasSession: Boolean(stored?.me),
    state: {
      creds,
      keys: {
        get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
          const data: { [id: string]: SignalDataTypeMap[T] } = {};
          await Promise.all(
            ids.map(async (id) => {
              let value = (await read(`${type}-${id}.json`)) as unknown;
              if (type === "app-state-sync-key" && value) {
                value = proto.Message.AppStateSyncKeyData.fromObject(value as object);
              }
              data[id] = value as SignalDataTypeMap[T];
            }),
          );
          return data;
        },
        set: async (data) => {
          const tasks: Promise<unknown>[] = [];
          for (const category in data) {
            const entries = data[category as keyof SignalDataTypeMap] ?? {};
            for (const id in entries) {
              const value = (entries as Record<string, unknown>)[id];
              const file = `${category}-${id}.json`;
              tasks.push(value ? write(value, file) : remove(file));
            }
          }
          await Promise.all(tasks);
        },
      },
    },
    saveCreds: () => write(creds, "creds.json"),
  };
}
