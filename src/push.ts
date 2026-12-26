/**
 * Phone push through Firebase Cloud Messaging (HTTP v1), no SDK needed.
 *
 * The owner drops two files from the Firebase console into `firebase/` (any file names):
 *   - google-services.json        public app settings, handed to the phone app at run time
 *   - the service account key     private, stays on this PC and signs the send requests
 */
import { createSign } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { AlertEvent, Notifier } from './alerts.js';

export const ANDROID_PACKAGE = 'com.knoxsolar.app';
const CHANNEL = 'solar-alerts';

/** Not secret: the same values ship inside every ordinary Firebase app. */
export interface FirebaseClientConfig { apiKey: string; appId: string; projectId: string; senderId: string }
export interface ServiceAccount { projectId: string; clientEmail: string; privateKey: string }
export interface FirebaseSetup { client: FirebaseClientConfig | null; account: ServiceAccount | null; problem: string | null }

export function readFirebaseSetup(dir: string): FirebaseSetup {
  let names: string[] = [];
  try { names = readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.json')); } catch { /* no folder yet */ }
  return parseFirebaseSetup(names.map((name) => [name, readFileSync(join(dir, name), 'utf8')]));
}

/** [file name, contents] pairs; which file is which is decided by content. */
export function parseFirebaseSetup(files: Array<[string, string]>): FirebaseSetup {
  if (!files.length) return { client: null, account: null, problem: null };

  let client: FirebaseClientConfig | null = null, account: ServiceAccount | null = null, problem: string | null = null;
  for (const [name, text] of files) {
    let j: any;
    try { j = JSON.parse(text); } catch { problem = `${name} is not valid JSON. Download it again from the Firebase console.`; continue; }
    if (j?.type === 'service_account' && j.private_key && j.client_email && j.project_id) {
      account = { projectId: String(j.project_id), clientEmail: String(j.client_email), privateKey: String(j.private_key) };
    } else if (j?.project_info) {
      const c = (j.client ?? []).find((x: any) => x?.client_info?.android_client_info?.package_name === ANDROID_PACKAGE);
      if (!c) { problem = `${name} has no Android app called ${ANDROID_PACKAGE}. Add one in the Firebase console and download the file again.`; continue; }
      client = {
        apiKey: String(c.api_key?.[0]?.current_key ?? ''), appId: String(c.client_info?.mobilesdk_app_id ?? ''),
        projectId: String(j.project_info.project_id ?? ''), senderId: String(j.project_info.project_number ?? ''),
      };
      if (!client.apiKey || !client.appId || !client.projectId || !client.senderId) { client = null; problem = `${name} is incomplete. Download it again from the Firebase console.`; }
    }
  }
  if (!problem && !client) problem = 'google-services.json is missing.';
  if (!problem && !account) problem = 'The service account key is missing.';
  if (!problem && client && account && client.projectId !== account.projectId) problem = `The two Firebase files are from different projects (${client.projectId} and ${account.projectId}).`;
  return { client, account, problem };
}

export interface Device { token: string; name: string; addedAt: string }

export interface FcmOptions {
  setup: FirebaseSetup;
  devices: Device[];
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
}

export interface PushResult { sent: number; failed: number; error: string | null }

export class FcmPush implements Notifier {
  private devices: Device[] = [];
  private access: { token: string; until: number } | null = null;
  private readonly doFetch: typeof fetch;
  private readonly nowMs: () => number;

  constructor(private readonly o: FcmOptions) {
    this.doFetch = o.fetchImpl ?? fetch;
    this.nowMs = o.nowMs ?? Date.now;
    this.devices = o.devices;
  }

  export(): Device[] { return this.devices; }
  import(d: unknown): void { if (Array.isArray(d)) this.devices = d.filter((x) => typeof x?.token === 'string'); }

  get ready(): boolean { return !this.o.setup.problem && !!this.o.setup.client && !!this.o.setup.account; }

  /** Safe to send to the phone: never includes the service account. */
  status() {
    return { ready: this.ready, problem: this.o.setup.problem, config: this.ready ? this.o.setup.client : null, devices: this.devices.length };
  }

  register(token: string, name: string): void {
    const rest = this.devices.filter((d) => d.token !== token);
    this.devices = [...rest, { token, name: name.slice(0, 60), addedAt: new Date(this.nowMs()).toISOString() }].slice(-10);
  }
  unregister(token: string): void {
    this.devices = this.devices.filter((d) => d.token !== token);
  }
  private async accessToken(): Promise<string> {
    if (this.access && this.nowMs() < this.access.until) return this.access.token;
    const a = this.o.setup.account!;
    const iat = Math.floor(this.nowMs() / 1000);
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const body = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
      iss: a.clientEmail, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: 'https://oauth2.googleapis.com/token', iat, exp: iat + 3600,
    })}`;
    const jwt = `${body}.${createSign('RSA-SHA256').update(body).sign(a.privateKey, 'base64url')}`;
    const res = await this.doFetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }).toString(),
      signal: AbortSignal.timeout(15_000),
    });
    const j: any = await res.json().catch(() => ({}));
    if (!res.ok || !j.access_token) throw new Error(`Google rejected the service account key (${j.error_description ?? j.error ?? `HTTP ${res.status}`})`);
    this.access = { token: String(j.access_token), until: this.nowMs() + (Number(j.expires_in ?? 3600) - 120) * 1000 };
    return this.access.token;
  }

  /** Send to one phone, or to all registered phones. Phones that uninstalled the app are forgotten. */
  async deliver(e: Pick<AlertEvent, 'level' | 'title' | 'text' | 'key' | 'id'>, only?: string): Promise<PushResult> {
    if (!this.ready) return { sent: 0, failed: 0, error: this.o.setup.problem ?? 'Firebase is not set up on the planner.' };
    const tokens = only ? [only] : this.devices.map((d) => d.token);
    if (!tokens.length) return { sent: 0, failed: 0, error: null };
    let access: string;
    try { access = await this.accessToken(); } catch (err) { return { sent: 0, failed: tokens.length, error: err instanceof Error ? err.message : String(err) }; }

    let sent = 0, failed = 0, error: string | null = null;
    await Promise.all(tokens.map(async (token) => {
      try {
        const res = await this.doFetch(`https://fcm.googleapis.com/v1/projects/${this.o.setup.account!.projectId}/messages:send`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: {
            token,
            notification: { title: e.title, body: e.text },
            data: { alertId: String(e.id), level: e.level, key: e.key },
            // Old energy advice is noise: drop it if the phone stays offline for two hours.
            android: { priority: e.level === 'info' ? 'NORMAL' : 'HIGH', ttl: '7200s', notification: { channel_id: CHANNEL, tag: e.key.split(':')[0] } },
          } }),
          signal: AbortSignal.timeout(15_000),
        });
        if (res.ok) { sent++; return; }
        failed++;
        const j: any = await res.json().catch(() => ({}));
        const code = (j?.error?.details ?? []).map((d: any) => d?.errorCode).find(Boolean) ?? j?.error?.status ?? `HTTP ${res.status}`;
        if (code === 'UNREGISTERED') this.unregister(token);
        if (res.status === 401) this.access = null;
        error = `Firebase did not deliver the message (${code})`;
      } catch (err) { failed++; error = `Could not reach Firebase (${err instanceof Error ? err.message : err})`; }
    }));
    return { sent, failed, error };
  }

  async send(e: AlertEvent): Promise<void> {
    const r = await this.deliver(e);
    if (r.error) throw new Error(r.error);
  }
}
