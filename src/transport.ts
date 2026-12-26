/**
 * Talks to the ShineMonitor / Eybond cloud the same way the Knox phone app does.
 *
 * Protocol (learned from the MIT-licensed knoxhybrid-monitor project):
 *   login : sign = SHA1(salt + SHA1(password) + action)
 *   calls : sign = SHA1(salt + secret + token + action)   (secret/token come from login)
 * where `action` is the exact query-string tail we send ("&action=...&source=1&...").
 */
import { createHash } from 'node:crypto';

export interface Transport {
  call(action: string, params?: Record<string, string | number>): Promise<any>;
}

export class ApiError extends Error {
  constructor(message: string, public readonly code?: number) {
    super(message);
    this.name = 'ApiError';
  }
}

/** Knox does not know this username and password (as opposed to being unreachable). */
export class LoginRefused extends ApiError {}

export const KNOX = {
  companyKey: 'bnrl_frRFjEz8Mkn',
  appId: 'com.eybond.smartclient.knoxhybrid',
} as const;

const APP_CLIENT = 'android';
const APP_VERSION = '1.2.2.1';
const SOURCE = '1';
export const DEFAULT_BASE = 'https://api.shinemonitor.com/public/';

const sha1 = (s: string) => createHash('sha1').update(s).digest('hex');

export interface HttpTransportOptions {
  user: string;
  /** SHA-1 of the password, which is what the Knox protocol signs with. */
  passwordSha1: string;
  companyKey: string;
  appId: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  /** Injected for tests. */
  sleep?: (ms: number) => Promise<void>;
  nowMs?: () => number;
}

export class HttpTransport implements Transport {
  private token: string | null = null;
  private secret: string | null = null;
  private expiresAtMs = 0;
  private authInFlight: Promise<void> | null = null;

  private readonly base: string;
  private readonly doFetch: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly nowMs: () => number;

  constructor(private readonly o: HttpTransportOptions) {
    this.base = o.baseUrl ?? DEFAULT_BASE;
    this.doFetch = o.fetchImpl ?? fetch;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.nowMs = o.nowMs ?? Date.now;
  }

  private async getJson(url: string, label: string): Promise<any> {
    let lastErr = '';
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await this.doFetch(url, { signal: AbortSignal.timeout(30_000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
      } catch (e) {
        lastErr = e instanceof Error ? e.message : String(e);
        if (attempt < 3) await this.sleep(2000 * attempt);
      }
    }
    throw new ApiError(`${label}: network error after 3 tries (${lastErr})`);
  }

  /** Username goes in the query string; keep plain emails readable but never allow injection. */
  private static enc(v: string): string {
    return /^[\w.@-]+$/.test(v) ? v : encodeURIComponent(v);
  }

  private async login(): Promise<void> {
    const action =
      `&action=auth&usr=${HttpTransport.enc(this.o.user)}&company-key=${encodeURIComponent(this.o.companyKey)}` +
      `&source=${SOURCE}&_app_client_=${APP_CLIENT}&_app_id_=${encodeURIComponent(this.o.appId)}&_app_version_=${APP_VERSION}`;
    const salt = String(this.nowMs());
    const sign = sha1(salt + this.o.passwordSha1 + action);
    const resp = await this.getJson(`${this.base}?sign=${sign}&salt=${salt}${action}`, 'Login');
    if (resp?.err !== 0) {
      const desc = String(resp?.desc ?? 'unknown error');
      throw new (/USR|USER|PASS|PWD/i.test(desc) ? LoginRefused : ApiError)(`Login failed: ${desc}`, resp?.err);
    }
    const dat = resp.dat ?? {};
    if (!dat.token || !dat.secret) throw new ApiError('Login failed: server returned no token');
    const expire = Number(dat.expire) > 0 ? Number(dat.expire) : 3600;
    this.token = String(dat.token);
    this.secret = String(dat.secret);
    // Renew a minute early.
    this.expiresAtMs = this.nowMs() + (expire - 60) * 1000;
  }

  private async ensureAuth(): Promise<void> {
    if (this.token && this.nowMs() < this.expiresAtMs) return;
    // Concurrent callers share one login.
    this.authInFlight ??= this.login().finally(() => { this.authInFlight = null; });
    await this.authInFlight;
  }

  clearSession(): void { this.token = null; this.secret = null; this.expiresAtMs = 0; }

  async call(action: string, params: Record<string, string | number> = {}, retried = false): Promise<any> {
    await this.ensureAuth();
    const qs = Object.entries(params).map(([k, v]) => `&${k}=${encodeURIComponent(String(v))}`).join('');
    const full =
      `&action=${action}${qs}&source=${SOURCE}&_app_client_=${APP_CLIENT}` +
      `&_app_id_=${encodeURIComponent(this.o.appId)}&_app_version_=${APP_VERSION}`;
    const salt = String(this.nowMs());
    const sign = sha1(salt + this.secret + this.token + full);
    const url = `${this.base}?sign=${sign}&salt=${salt}&token=${encodeURIComponent(this.token!)}${full}`;
    const resp = await this.getJson(url, action);
    if (resp?.err !== 0) {
      const desc = String(resp?.desc ?? 'API error');
      // Session died server-side: log in again once.
      if (!retried && /token|sign|auth|expire|login/i.test(desc)) {
        this.clearSession();
        return this.call(action, params, true);
      }
      throw new ApiError(`${action}: ${desc}`, resp?.err);
    }
    return resp.dat;
  }
}
