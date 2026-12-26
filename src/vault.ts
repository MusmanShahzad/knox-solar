/** Encryption for everything stored about a user. Without APP_SECRET the database is unreadable. */
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';

export class Vault {
  private readonly box: Buffer;
  private readonly names: Buffer;
  constructor(secret: string) {
    if (secret.length < 32) throw new Error('APP_SECRET must be at least 32 characters');
    this.box = Buffer.from(hkdfSync('sha256', secret, 'knox-solar', 'encrypt', 32));
    this.names = Buffer.from(hkdfSync('sha256', secret, 'knox-solar', 'names', 32));
  }
  /** `where` is bound to the ciphertext, so one user's record cannot be pasted into another's. */
  seal(where: string, value: unknown): string {
    const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', this.box, iv).setAAD(Buffer.from(where));
    const body = Buffer.concat([c.update(JSON.stringify(value), 'utf8'), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
  }
  open<T>(where: string, sealed: string | null): T | null {
    if (!sealed) return null;
    const b = Buffer.from(sealed, 'base64');
    const d = createDecipheriv('aes-256-gcm', this.box, b.subarray(0, 12), { authTagLength: 16 }).setAAD(Buffer.from(where)).setAuthTag(b.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8')) as T;
  }
  /** A name that cannot be turned back into the username, token or address it came from. */
  id(kind: string, value: string): string { return createHmac('sha256', this.names).update(`${kind}\0${value}`).digest('base64url').slice(0, 32); }
  static token(): string { return randomBytes(32).toString('base64url'); }
}
