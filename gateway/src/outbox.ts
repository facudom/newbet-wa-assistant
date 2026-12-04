// Bandeja de salida persistente: cada evento para el Worker se guarda cifrado en disco
// hasta que el Worker confirma (ack). Si el gateway o la conexión se caen, al volver se
// reenvían en orden. El Worker descarta duplicados por ID de mensaje.

import { mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { decrypt, encrypt } from "./crypto.js";

const SAFE = /^[A-Za-z0-9._-]{1,160}$/;

export interface OutboxEntry<T> {
  eid: string;
  frame: T;
}

export class Outbox<T> {
  private constructor(
    private readonly dir: string,
    private readonly key: Buffer,
    private readonly maxEntries: number,
    private readonly onDrop: (count: number) => void,
  ) {}

  static async open<T>(dir: string, key: Buffer, maxEntries = 5000, onDrop: (n: number) => void = () => {}): Promise<Outbox<T>> {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return new Outbox<T>(dir, key, maxEntries, onDrop);
  }

  /** IDs ordenables por tiempo: base36 de 9 dígitos + sufijo. */
  static newEid(suffix: string): string {
    const clean = suffix.replace(/[^A-Za-z0-9]/g, "").slice(0, 64) || "x";
    return `${Date.now().toString(36).padStart(9, "0")}-${clean}`;
  }

  async put(eid: string, frame: T): Promise<void> {
    if (!SAFE.test(eid)) throw new Error("eid inválido");
    await writeFile(join(this.dir, `${eid}.enc`), encrypt(this.key, JSON.stringify(frame), eid), { mode: 0o600 });
    await this.trim();
  }

  async ack(eids: string[]): Promise<void> {
    await Promise.all(eids.filter((e) => SAFE.test(e)).map((e) => unlink(join(this.dir, `${e}.enc`)).catch(() => undefined)));
  }

  /** Pendientes en orden de llegada. Los archivos ilegibles se descartan. */
  async pending(limit = 500): Promise<OutboxEntry<T>[]> {
    const names = (await this.list()).slice(0, limit);
    const out: OutboxEntry<T>[] = [];
    for (const name of names) {
      const eid = name.slice(0, -4);
      try {
        const frame = JSON.parse(decrypt(this.key, await readFile(join(this.dir, name)), eid).toString("utf8")) as T;
        out.push({ eid, frame });
      } catch {
        await unlink(join(this.dir, name)).catch(() => undefined);
      }
    }
    return out;
  }

  async size(): Promise<number> {
    return (await this.list()).length;
  }

  private async list(): Promise<string[]> {
    return (await readdir(this.dir)).filter((n) => n.endsWith(".enc")).sort();
  }

  private async trim(): Promise<void> {
    const names = await this.list();
    const extra = names.length - this.maxEntries;
    if (extra <= 0) return;
    await Promise.all(names.slice(0, extra).map((n) => unlink(join(this.dir, n)).catch(() => undefined)));
    this.onDrop(extra);
  }
}
