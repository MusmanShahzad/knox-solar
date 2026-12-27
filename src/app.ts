/** The HTTP API and the web version of the app. */
import { suggest } from './guess.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Accounts, HttpError, User } from './accounts.js';
import { AiError, Assistant } from './ai.js';
import { NoInverter } from './inverter.js';
import { dateStr, hhmm } from './naive.js';
import { dayDetail } from './plan.js';
import { LoginRefused } from './transport.js';

export interface AppDeps {
  accounts: Accounts;
  assistant: Assistant | null;
  /** Folder with the web app; null when the host serves it. */
  publicDir: string | null;
  /** Trust the proxy's client-address header (on Vercel, which overwrites it). */
  behindProxy: boolean;
}

/** Origins the installed phone app serves its own pages from. Tokens travel in a header, never in cookies. */
const APP_ORIGINS = new Set(['http://localhost', 'https://localhost', 'capacitor://localhost']);
const TYPES: Record<string, string> = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', svg: 'image/svg+xml', webmanifest: 'application/manifest+json', woff2: 'font/woff2' };
const FILES = new Set(['index.html', 'privacy.html', 'app.js', 'chart.js', 'flow.js', 'plug.js', 'setup.js', 'style.css', 'icon.svg', 'manifest.webmanifest', 'anek-latin.woff2']);
export const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const MAX_BODY = 12_000;
const ASKS_PER_DAY = 20;

async function readJson(req: IncomingMessage): Promise<Record<string, any>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) { size += (c as Buffer).length; if (size > MAX_BODY) throw new HttpError(413, 'That is too long.'); chunks.push(c as Buffer); }
  let j: unknown;
  try { j = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'The request was not valid.'); }
  if (typeof j !== 'object' || j === null || Array.isArray(j)) throw new HttpError(400, 'The request was not valid.');
  return j as Record<string, any>;
}

export function createHandler(d: AppDeps) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const headers: Record<string, string> = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
    const send = (status: number, body?: unknown) => {
      res.writeHead(status, { ...headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json; charset=utf-8' }) });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    let user: User | null = null;
    try {
      const url = new URL(req.url ?? '/', 'http://localhost'), path = url.pathname, method = req.method ?? 'GET';

      if (!path.startsWith('/api/')) {
        const name = path === '/' ? 'index.html' : path.slice(1);
        if (method !== 'GET' || !d.publicDir || !FILES.has(name)) return send(404, { error: 'Not found' });
        const buf = await readFile(join(d.publicDir, name));
        res.writeHead(200, { 'Content-Type': TYPES[name.split('.').pop()!], 'Cache-Control': 'no-cache', 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
        res.end(buf);
        return;
      }

      const origin = String(req.headers.origin ?? '');
      if (APP_ORIGINS.has(origin)) {
        headers['Access-Control-Allow-Origin'] = origin; headers.Vary = 'Origin';
        if (method === 'OPTIONS') {
          Object.assign(headers, { 'Access-Control-Allow-Methods': 'GET, PUT, POST, DELETE, OPTIONS', 'Access-Control-Allow-Headers': 'content-type, authorization', 'Access-Control-Max-Age': '600' });
          return send(204);
        }
      }
      const at = `${method} ${path}`;
      const address = () => (d.behindProxy ? String(req.headers['x-real-ip'] ?? '') : '') || req.socket?.remoteAddress || 'unknown';
      if (at === 'GET /api/health') return send(200, { ok: true, app: 'knox-solar', ai: !!d.assistant?.enabled });

      if (at === 'POST /api/login') {
        const b = await readJson(req);
        return send(200, { token: await d.accounts.signIn(b.user, b.password, b.zone, address()) });
      }

      if (at === 'POST /api/signup') return send(200, { token: await d.accounts.signUp(await readJson(req), address()) });

      const token = /^Bearer (\S{1,100})$/.exec(String(req.headers.authorization ?? ''))?.[1] ?? '';
      user = await d.accounts.who(token);
      if (!user) return send(401, { error: 'Sign in to continue.' });
      const u = user;

      switch (at) {
        case 'GET /api/plan': return send(200, { ...(await u.plans.plan(url.searchParams.get('refresh') === '1')), demo: u.mock });
        case 'GET /api/now': { // for the home-screen widget
          const l = (await u.inverter.live()).sample;
          return send(200, l ? {
            source: !l.onBattery ? 'wapda' : l.pvW >= l.loadW ? 'solar' : 'battery', battPct: l.battPct, pvW: Math.round(l.pvW), loadW: Math.round(l.loadW),
            time: hhmm(l.ts), ageMin: Math.max(0, Math.round((u.now() - l.ts) / 60)),
          } : { source: null });
        }
        case 'GET /api/settings': {
          // What the inverter itself can tell, for filling in the form. Never fails the request.
          const today = u.now(), suggested = await Promise.all([u.inverter.plant(), u.inverter.live(), ...[0, 1, 2, 3, 4].map((k) => u.inverter.history(dateStr(today - k * 86400)).catch(() => []))])
            .then(([plant, live, ...days]) => suggest(plant, live.readings, days)).catch(() => ({ estimated: [] }));
          return send(200, { ...u.settings, suggested });
        }
        case 'GET /api/alerts': return send(200, { alerts: u.alerts.list() });
        case 'GET /api/day': {
          const date = url.searchParams.get('date') ?? '', today = dateStr(u.now());
          if (!/^20\d\d-\d\d-\d\d$/.test(date) || date > today) return send(400, { error: 'Choose a day in the past.' });
          return send(200, await u.plans.day(date));
        }
        case 'GET /api/week': {
          const end = url.searchParams.get('end') ?? '', today = dateStr(u.now());
          if (!/^20\d\d-\d\d-\d\d$/.test(end) || end > today) return send(400, { error: 'Choose a week in the past.' });
          return send(200, await u.plans.week(end));
        }
        case 'GET /api/inverter': {
          const [live, device, faults, controls] = await Promise.all([u.inverter.live(), u.inverter.device(), u.inverter.faults().catch(() => null), u.inverter.controls().catch(() => null)]);
          return send(200, { device, faults, controls, readings: Object.entries(live.readings).map(([name, r]) => ({ name, ...r })) });
        }
        case 'GET /api/devices': return send(200, { plants: await u.inverter.devices() });
        case 'GET /api/records': return send(200, await d.accounts.records(u));
        case 'GET /api/control': { // one at a time: each asks the inverter itself
          const c = (await u.inverter.controls()).find((x) => x.id === url.searchParams.get('id'));
          return c ? send(200, { value: await u.inverter.readControl(c) }) : send(404, { error: 'This inverter does not have that setting.' });
        }
        case 'GET /api/push': return send(200, u.push.status());
      }
      if (u.mock) return send(403, { error: 'This is the demo. Sign in with your Knox account to do that.' });
      switch (at) {
        case 'POST /api/logout': await d.accounts.signOut(token); return send(200, { ok: true });
        case 'DELETE /api/account': await d.accounts.deleteAccount(u); await d.accounts.signOut(token); return send(200, { ok: true });
        case 'PUT /api/control': { const b = await readJson(req); return send(200, await d.accounts.setControl(u, b.id, b.value)); }
        case 'PUT /api/device': await d.accounts.pickDevice(u, (await readJson(req)).key); return send(200, { ok: true });
        case 'POST /api/plug': { const b = await readJson(req); await d.accounts.addPlug(u, b.plug, b.name); return send(200, { ok: true }); }
        case 'GET /api/plug': return send(200, { online: await d.accounts.plugOnline(u, url.searchParams.get('plug')) });
        case 'PUT /api/plug': { const b = await readJson(req); await d.accounts.renamePlug(u, b.plug, b.name); return send(200, { ok: true }); }
        case 'POST /api/plug/restart': await d.accounts.restartPlug(u, (await readJson(req)).plug); return send(200, { ok: true });
        case 'PUT /api/settings': return send(200, await d.accounts.saveSettings(u, await readJson(req)));
        case 'POST /api/push/register': case 'POST /api/push/unregister': case 'POST /api/push/test': {
          if (!u.push.ready) return send(409, { error: 'Phone alerts are not set up on this server.' });
          const b = await readJson(req);
          if (typeof b.token !== 'string' || !/^[\w:.-]{20,4096}$/.test(b.token)) return send(400, { error: 'That is not a valid phone.' });
          if (at.endsWith('unregister')) { await d.accounts.removeDevice(u, b.token); return send(200, { ok: true }); }
          if (at.endsWith('/register')) { await d.accounts.addDevice(u, b.token, typeof b.name === 'string' ? b.name : 'Phone'); return send(200, { ok: true }); }
          if (!u.push.export().some((x) => x.token === b.token)) return send(404, { error: 'Turn alerts on for this phone first.' });
          const r = await u.push.deliver({ id: 0, level: 'warn', key: 'test', title: 'Alerts are on', text: 'This phone will hear from your inverter, even with the app closed.' }, b.token);
          return r.sent ? send(200, { ok: true }) : send(502, { error: r.error ?? 'The alert could not be sent.' });
        }
        case 'POST /api/ask': {
          if (!d.assistant?.enabled) return send(501, { error: 'Questions are not turned on for this server.' });
          const b = await readJson(req);
          if (!(await d.accounts.mayAsk(u, ASKS_PER_DAY))) return send(429, { error: `You can ask ${ASKS_PER_DAY} questions a day. Try again tomorrow.` });
          return send(200, { answer: await d.assistant.ask(b.question, await u.plans.plan(), b.history), model: d.assistant.model });
        }
      }
      return send(404, { error: 'Not found' });
    } catch (e) {
      if (e instanceof HttpError && e.status === 413) {
        // The rest of an oversized body is not read, so this connection cannot carry another request.
        headers.Connection = 'close';
        send(413, { error: e.message });
        req.socket?.destroySoon?.();
        return;
      }
      if (e instanceof HttpError || e instanceof AiError) return send(e.status, { error: e.message });
      if (e instanceof LoginRefused && user) { await d.accounts.refuse(user.id).catch(() => {}); return send(401, { error: 'Knox no longer accepts this login. Sign in again.' }); }
      if (e instanceof NoInverter) return send(409, { error: "Your account works, but Knox has no readings from your inverter yet. Make sure its Wi-Fi plug is online. New inverters can take 15 minutes to appear" });
      // Details stay in the log; people get a plain sentence.
      console.error('Request failed:', e instanceof Error ? e.message : 'unknown');
      return send(user ? 502 : 500, { error: user ? 'Knox did not answer. Trying again shortly' : 'Something went wrong. Try again.' });
    }
  };
}
