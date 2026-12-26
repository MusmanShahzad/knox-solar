/** A small key-value store. Values written through it are already encrypted by the caller. */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface Store {
  /** Reads several keys at once. `touch` seconds also postpones their expiry. */
  read(keys: string[], touch?: number): Promise<Array<string | null>>;
  write(key: string, value: string, ttlS: number): Promise<void>;
  remove(...keys: string[]): Promise<void>;
  /** Counts events in a fixed window; returns the count including this one. */
  count(key: string, windowS: number): Promise<number>;
  addMember(set: string, id: string): Promise<void>;
  removeMember(set: string, id: string): Promise<void>;
  members(set: string): Promise<string[]>;
}

/** For `npm start` on your own computer, and for tests. */
export class LocalStore implements Store {
  private kv = new Map<string, { v: string; until: number }>();
  private sets = new Map<string, Set<string>>();
  constructor(private readonly file: string | null = null, private readonly now: () => number = Date.now) {
    if (!file) return;
    try {
      const j = JSON.parse(readFileSync(file, 'utf8'));
      this.kv = new Map(j.kv); this.sets = new Map(j.sets.map(([k, v]: [string, string[]]) => [k, new Set(v)]));
    } catch { /* first run */ }
  }
  private live(k: string) { const e = this.kv.get(k); if (e && e.until <= this.now()) { this.kv.delete(k); return undefined; } return e; }
  private save() {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ kv: [...this.kv].filter(([k]) => this.live(k)), sets: [...this.sets].map(([k, v]) => [k, [...v]]) }), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
  async read(keys: string[], touch?: number) { return keys.map((k) => { const e = this.live(k); if (e && touch) e.until = this.now() + touch * 1000; return e?.v ?? null; }); }
  async write(k: string, v: string, ttlS: number) { this.kv.set(k, { v, until: this.now() + ttlS * 1000 }); this.save(); }
  async remove(...keys: string[]) { keys.forEach((k) => this.kv.delete(k)); this.save(); }
  async count(k: string, windowS: number) { const e = this.live(k), n = Number(e?.v ?? 0) + 1; this.kv.set(k, { v: String(n), until: e?.until ?? this.now() + windowS * 1000 }); return n; }
  async addMember(s: string, id: string) { this.sets.set(s, (this.sets.get(s) ?? new Set()).add(id)); this.save(); }
  async removeMember(s: string, id: string) { this.sets.get(s)?.delete(id); this.save(); }
  async members(s: string) { return [...(this.sets.get(s) ?? [])]; }
}

/** Upstash Redis over HTTPS. */
export class RedisStore implements Store {
  constructor(private readonly url: string, private readonly token: string, private readonly doFetch: typeof fetch = fetch) {}
  private async run(commands: Array<Array<string | number>>): Promise<any[]> {
    const res = await this.doFetch(`${this.url.replace(/\/$/, '')}/multi-exec`, {
      method: 'POST', headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(commands), signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Storage answered ${res.status}`);
    const out: any = await res.json();
    if (!Array.isArray(out) || out.some((r) => r?.error)) throw new Error('Storage command failed');
    return out.map((r) => r.result);
  }
  async read(keys: string[], touch?: number) { return (await this.run([['MGET', ...keys], ...(touch ? keys.map((k) => ['EXPIRE', k, touch]) : [])]))[0] as Array<string | null>; }
  async write(k: string, v: string, ttlS: number) { await this.run([['SET', k, v, 'EX', ttlS]]); }
  async remove(...keys: string[]) { if (keys.length) await this.run([['DEL', ...keys]]); }
  async count(k: string, windowS: number) { return Number((await this.run([['SET', k, 0, 'EX', windowS, 'NX'], ['INCR', k]]))[1]); }
  async addMember(s: string, id: string) { await this.run([['SADD', s, id]]); }
  async removeMember(s: string, id: string) { await this.run([['SREM', s, id]]); }
  async members(s: string) { return (await this.run([['SMEMBERS', s]]))[0] as string[]; }
}
