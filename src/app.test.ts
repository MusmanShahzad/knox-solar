import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Accounts, KEEP_S } from './accounts.js';
import { Assistant } from './ai.js';
import { createHandler } from './app.js';
import { MockTransport, MockWeather, MockWorld } from './mock.js';
import { n } from './helpers.test-util.js';
import { nowNaive, fmtFull } from './naive.js';
import type { FirebaseSetup } from './push.js';
import { LocalStore, RedisStore } from './store.js';
import { ApiError, LoginRefused } from './transport.js';
import { Vault } from './vault.js';

const sha1 = (s: string) => createHash('sha1').update(s).digest('hex');
const SECRET = 's'.repeat(40);
const firebase: FirebaseSetup = { problem: null, client: { apiKey: 'AIza', appId: '1:2:android:3', projectId: 'p', senderId: '2' }, account: { projectId: 'p', clientEmail: 'robot@p', privateKey: 'PRIVATE' } };

/** The whole service against a pretend Knox with three customers. */
async function boot(o: { maxUsers?: number; assistant?: Assistant } = {}) {
  let ms = Date.UTC(2026, 11, 17, 10, 20); // 15:20 in Karachi
  const people: Record<string, string> = { ali: 'pw-ali', sara: 'pw-sara', omar: 'pw-omar' };
  const homes = new Map<string, MockTransport>(), hashes: Record<string, string> = {}, empty = new Set<string>(), ctrl: { fail?: string; ignore?: boolean } = {};
  const asked: string[] = [], broken = new Set<string>(), raw: LocalStore = new LocalStore(null, () => ms), writes = new Map<string, string>();
  const store = new Proxy(raw, { get(t, k) { if (k === 'write') return async (key: string, v: string, ttl: number) => { writes.set(key, v); assert.ok(ttl > 0 && ttl <= KEEP_S, 'everything expires'); return t.write(key, v, ttl); }; const v = (t as any)[k]; return typeof v === 'function' ? v.bind(t) : v; } });
  const now = () => nowNaive(new Date(ms), 'Asia/Karachi');
  const accounts = new Accounts({
    store, secret: SECRET, firebase, maxUsers: o.maxUsers ?? 10, settleMs: 0, nowMs: () => ms, weather: new MockWeather(new MockWorld(now)),
    transport: (user, pass) => { const t = homes.get(user) ?? new MockTransport(now); homes.set(user, t); return { register: async (pn: string) => {
      if (people[user]) throw new ApiError('Sign-up failed: ERR_USR_EXISTED');
      if (pn !== 'W0099999999999') throw new ApiError(pn === 'W0000000000001' ? 'Sign-up failed: ERR_PN_REGISTER' : 'Sign-up failed: ERR_INVALID_PN');
      hashes[user] = pass;
    }, call: async (a, p) => {
      asked.push(`${user} ${a}`);
      if (broken.has(user)) throw new ApiError('queryPlants: network error to http://secret-internal/?sign=abc');
      if (a === 'ctrlDevice') { if (ctrl.fail) throw new ApiError(ctrl.fail); if (ctrl.ignore) return { status: 0 }; }
      if (empty.has(user) && a === 'queryCollectors') return { collector: [] };
      if ((hashes[user] ?? sha1(people[user.toLowerCase()] ?? '?')) !== pass) throw new LoginRefused('Login failed: ERR_PASSWORD');
      const r = await t.call(a, p);
      if (a === 'queryPlants') r.plant[0].name = `${user}'s home`;
      return r;
    } }; },
  });
  const s = createServer(createHandler({ accounts, assistant: o.assistant ?? null, publicDir: join(dirname(fileURLToPath(import.meta.url)), '..', 'public'), behindProxy: true }));
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  const call = async (at: string, token = '', body?: unknown, headers: Record<string, string> = {}) => {
    const [method, path] = at.split(' ');
    const r = await fetch(base + path, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, headers: r.headers, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() as any };
  };
  const login = async (user: string, password = people[user]) => (await call('POST /api/login', '', { user, password, zone: 'Asia/Karachi' }, { 'x-real-ip': `10.0.0.${user.length}` })).json.token as string;
  return { ctrl, empty, call, login, accounts, people, asked, broken, writes, store: raw, base, advance: (s2: number) => { ms += s2 * 1000; }, close: () => new Promise((r) => s.close(r)) };
}

test('nothing is served without signing in', async () => {
  const a = await boot();
  try {
    for (const p of ['GET /api/plan', 'GET /api/now', 'GET /api/settings', 'PUT /api/settings', 'GET /api/alerts', 'GET /api/inverter', 'GET /api/control?id=bse_output_source_priority', 'PUT /api/control', 'GET /api/day?date=2026-12-10', 'GET /api/push', 'POST /api/push/register', 'POST /api/ask', 'DELETE /api/account', 'POST /api/logout', 'GET /api/anything'])
      for (const t of ['', 'x', 'A'.repeat(43), 'x-dashboard-key']) assert.equal((await a.call(p, t)).status, 401, `${p} with "${t}"`);
    assert.deepEqual((await a.call('GET /api/health')).json, { ok: true, app: 'knox-solar', ai: false });
  } finally { await a.close(); }
});

test('sign in, wrong password, and a server that is full', async () => {
  const a = await boot({ maxUsers: 1 });
  try {
    const bad = await a.call('POST /api/login', '', { user: 'ali', password: 'nope' });
    assert.deepEqual([bad.status, bad.json.error], [401, 'Knox did not accept that username and password.']);
    assert.equal((await a.call('POST /api/login', '', { user: 'ali' })).status, 400);
    const t = await a.login('ali');
    assert.match(t, /^[\w-]{43}$/);
    assert.equal((await a.call('GET /api/plan', t)).json.plantName, "ali's home");
    assert.equal((await a.call('POST /api/login', '', { user: 'sara', password: 'pw-sara' })).status, 503);
    assert.ok(await a.login('ali'), 'known users can still sign in');
  } finally { await a.close(); }
});

test('accounts never see each other', async () => {
  const a = await boot();
  try {
    const [ali, sara] = [await a.login('ali'), await a.login('sara')];
    await a.call('PUT /api/settings', ali, { panelKw: 7, batteryKwh: 9 });
    await a.accounts.tick();
    assert.equal((await a.call('GET /api/settings', ali)).json.panelKw, 7);
    assert.equal((await a.call('GET /api/settings', sara)).json.panelKw, 0);
    assert.equal((await a.call('GET /api/plan', sara)).json.plantName, "sara's home");
    const ids = await a.store.members('users'), v = new Vault(SECRET), k = `u:${ids[0]}:login`;
    assert.throws(() => v.open(`u:${ids[1]}:login`, a.writes.get(k)!), 'a record moved to another user does not open');
  } finally { await a.close(); }
});

test('the database holds nothing readable: no username, password, hash, token or phone', async () => {
  const a = await boot(), phone = 'phone'.repeat(20);
  try {
    const t = await a.login('ali');
    await a.call('PUT /api/settings', t, { panelKw: 5, batteryKwh: 5, city: 'Rawalpindi' });
    await a.call('POST /api/push/register', t, { token: phone, name: 'Samsung' });
    await a.accounts.tick();
    const dump = JSON.stringify([...a.writes]) + JSON.stringify(await a.store.members('users'));
    for (const secret of ['pw-ali', sha1('pw-ali'), t, phone, 'Rawalpindi', 'Samsung']) assert.ok(!dump.includes(secret), `found ${secret.slice(0, 12)}`);
    // Three letters can turn up inside encrypted text by chance, so the username is looked for as a word of its own.
    assert.ok(!/(^|[^A-Za-z0-9+/=_-])ali([^A-Za-z0-9+/=_-]|$)/.test(dump), 'found the username');
    assert.throws(() => new Vault('w'.repeat(40)).open([...a.writes][0][0], [...a.writes][0][1]), 'useless without the right secret');
  } finally { await a.close(); }
});

test('password guessing is limited per person and per address', async () => {
  const a = await boot();
  try {
    const go = (user: string, ip: string) => a.call('POST /api/login', '', { user, password: 'guess' }, { 'x-real-ip': ip });
    const one = []; for (let i = 0; i < 9; i++) one.push((await go('ali', `1.1.1.${i}`)).status);
    assert.deepEqual(one, [...Array(8).fill(401), 429]);
    assert.equal((await a.call('POST /api/login', '', { user: 'ali', password: 'pw-ali' })).status, 429, 'the right password does not reveal itself');
    const many = []; for (let i = 0; i < 21; i++) many.push((await go(`user${i}`, '2.2.2.2')).status);
    assert.equal(many[20], 429);
    a.advance(901);
    assert.ok(await a.login('ali'), 'opens again after 15 minutes');
  } finally { await a.close(); }
});

test('sign out ends one session; deleting the account removes everything', async () => {
  const a = await boot(), phone = 'p'.repeat(50);
  try {
    const [t1, t2] = [await a.login('ali'), await a.login('ali')];
    await a.call('POST /api/logout', t1);
    assert.equal((await a.call('GET /api/settings', t1)).status, 401);
    assert.equal((await a.call('GET /api/settings', t2)).status, 200);
    await a.call('PUT /api/settings', t2, { panelKw: 5, batteryKwh: 5 });
    await a.call('POST /api/push/register', t2, { token: phone });
    await a.accounts.tick();
    const [id] = await a.store.members('users');
    assert.equal((await a.call('DELETE /api/account', t2)).status, 200);
    assert.equal((await a.call('GET /api/settings', t2)).status, 401);
    await a.accounts.tick();
    assert.deepEqual(await a.store.read(['login', 'settings', 'devices', 'alerts'].map((p) => `u:${id}:${p}`)), [null, null, null, null]);
    assert.deepEqual(await a.store.members('users'), []);
  } finally { await a.close(); }
});

test('unused accounts disappear by themselves', async () => {
  const a = await boot();
  try {
    const t = await a.login('ali');
    a.advance(KEEP_S + 1);
    assert.equal((await a.call('GET /api/plan', t)).status, 401);
    await a.accounts.tick();
    assert.deepEqual(await a.store.members('users'), []);
  } finally { await a.close(); }
});

test('a phone hears from one account only, and tests go only to registered phones', async () => {
  const a = await boot(), phone = 'q'.repeat(50);
  try {
    const [ali, sara] = [await a.login('ali'), await a.login('sara')];
    await a.call('POST /api/push/register', ali, { token: phone });
    assert.equal((await a.call('POST /api/push/test', sara, { token: phone })).status, 404, 'cannot message a stranger');
    await a.call('POST /api/push/register', sara, { token: phone });
    assert.equal((await a.call('GET /api/push', ali)).json.devices, 0);
    assert.equal((await a.call('GET /api/push', sara)).json.devices, 1);
    assert.ok(!(await a.call('GET /api/push', sara)).text.includes('PRIVATE'));
  } finally { await a.close(); }
});

test('a changed Knox password stops background checks and asks to sign in; others carry on', async () => {
  const a = await boot();
  try {
    const [ali, sara] = [await a.login('ali'), await a.login('sara')];
    a.people.ali = 'new-password'; a.advance(7 * 3600);
    assert.deepEqual({ ...(await a.accounts.tick()), alerts: 0 }, { checked: 1, failed: 1, alerts: 0 });
    a.asked.length = 0; await a.accounts.tick();
    assert.ok(!a.asked.some((x) => x.startsWith('ali')), 'no more tries with the old password');
    assert.equal((await a.call('GET /api/plan', ali)).status, 401);
    assert.equal((await a.call('GET /api/plan', sara)).status, 200);
    assert.equal((await a.call('GET /api/plan', await a.login('ali'))).status, 200);
  } finally { await a.close(); }
});

test('errors tell people what to do without exposing internals', async () => {
  const a = await boot();
  try {
    const t = await a.login('ali');
    a.broken.add('ali');
    const r = await a.call('GET /api/plan', t);
    assert.equal(r.status, 502); assert.ok(!/internal|sign=/.test(r.text), r.text);
    a.broken.add('omar');
    assert.equal((await a.call('POST /api/login', '', { user: 'omar', password: 'pw-omar' })).status, 502);
    assert.equal((await a.call('PUT /api/settings', t, 'junk')).status, 400);
    assert.equal((await a.call('PUT /api/settings', t, '[1]')).status, 400);
    assert.equal((await a.call('PUT /api/settings', t, 'x'.repeat(20_000))).status, 413);
  } finally { await a.close(); }
});

test('the demo can look but not touch', async () => {
  const a = await boot();
  try {
    const p = await a.call('GET /api/plan', 'demo');
    assert.equal(p.status, 200); assert.equal(p.json.demo, true); assert.match(p.json.plantName, /simulated/);
    for (const x of ['PUT /api/control', 'PUT /api/settings', 'POST /api/push/register', 'POST /api/ask', 'DELETE /api/account']) assert.equal((await a.call(x, 'demo', {})).status, 403);
    assert.equal(a.writes.size, 0);
  } finally { await a.close(); }
});

test('widget, questions, web pages and browser rules', async () => {
  const assistant = new Assistant({ beta: { messages: { create: async () => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Yes.' }] }) } } });
  const a = await boot({ assistant });
  try {
    const t = await a.login('ali'), w = (await a.call('GET /api/now', t)).json;
    assert.deepEqual([w.source, w.time, w.ageMin], ['battery', '15:15', 5]);
    const asks = []; for (let i = 0; i < 21; i++) asks.push((await a.call('POST /api/ask', t, { question: 'AC?' })).status);
    assert.deepEqual([asks[0], asks[19], asks[20]], [200, 200, 429]);
    const page = await a.call('GET /');
    assert.equal(page.status, 200); assert.match(page.headers.get('content-security-policy')!, /script-src 'self'/);
    for (const p of ['/../package.json', '/..%2f.env', '/.env', '/data/store.json']) assert.equal((await a.call(`GET ${p}`)).status, 404);
    const pre = await a.call('OPTIONS /api/plan', '', undefined, { Origin: 'http://localhost' });
    assert.equal(pre.status, 204); assert.match(pre.headers.get('access-control-allow-headers')!, /authorization/);
    assert.equal((await a.call('GET /api/plan', t, undefined, { Origin: 'https://evil.example' })).headers.get('access-control-allow-origin'), null);
  } finally { await a.close(); }
});

test('switching the power source: confirmed, announced to the phones, and guarded', async () => {
  const a = await boot(), id = 'bse_output_source_priority';
  try {
    const [t, sara] = [await a.login('ali'), await a.login('sara')];
    const inv = (await a.call('GET /api/inverter', t)).json;
    assert.equal(inv.device.online, true); assert.ok(inv.readings.length > 8); assert.equal(inv.faults[0].text, 'Battery low');
    assert.deepEqual(inv.controls.filter((c: any) => c.kind).map((c: any) => c.kind), ['power', 'charge', 'comfort']);
    assert.equal((await a.call(`GET /api/control?id=${id}`, t)).json.value, '12338');
    assert.deepEqual((await a.call('PUT /api/control', t, { id, value: '12336' })).json, { value: '12336', confirmed: true });
    assert.match((await a.call('GET /api/alerts', t)).json.alerts[0].text, /Set to Utility first/);
    assert.equal((await a.call(`GET /api/control?id=${id}`, sara)).json.value, '12338', 'the other house is untouched');
    for (const b of [{ id: 'bat_charging_bulk_voltage', value: '30' }, { id: 'bat_type', value: '0' }, { id, value: '1' }, { id: 'shutdown', value: '1' }, {}]) assert.equal((await a.call('PUT /api/control', t, b)).status, 403);
    a.ctrl.ignore = true;
    const no = await a.call('PUT /api/control', t, { id, value: '12338' });
    assert.equal(no.status, 409); assert.match(no.json.error, /still set to Utility first/);
    a.ctrl.fail = 'ctrlDevice: ERR_NO_PERMISSION';
    assert.match((await a.call('PUT /api/control', t, { id, value: '12338' })).json.error, /does not let this account/);
    const many = []; for (let i = 0; i < 12; i++) many.push((await a.call('PUT /api/control', t, { id, value: '12338' })).status);
    assert.equal(many.at(-1), 429);
  } finally { await a.close(); }
});

test('sign-up makes an account and signs in, and explains every refusal', async () => {
  const a = await boot(), ok = { user: 'ammi', password: 'long-enough', plug: 'w00 9999-9999999', email: '', zone: 'Asia/Karachi' };
  try {
    const go = (o: object) => a.call('POST /api/signup', '', { ...ok, ...o });
    for (const [o, status, re] of [[{ user: 'a b' }, 400, /username/], [{ password: 'short' }, 400, /8 characters/], [{ plug: '123' }, 400, /Wi-Fi plug/], [{ email: 'x' }, 400, /email/],
      [{ user: 'sara' }, 422, /taken/], [{ plug: 'W0000000000001' }, 422, /already has a Knox account/], [{ plug: 'W0000000000002' }, 422, /does not know/]] as Array<[object, number, RegExp]>) {
      const r = await go(o); assert.equal(r.status, status); assert.match(r.json.error, re);
    }
    a.empty.add('ammi');
    const t = (await go({})).json.token;
    const p = await a.call('GET /api/plan', t);
    assert.equal(p.status, 409); assert.match(p.json.error, /no readings from your inverter yet/);
    a.empty.clear();
    assert.equal((await a.call('GET /api/plan', t)).json.plantName, "ammi's home");
    assert.ok(!JSON.stringify([...a.writes]).includes('ammi'));
    const many = []; for (let i = 0; i < 6; i++) many.push((await go({ user: 'sara' })).status);
    assert.equal(many.at(-1), 429);
  } finally { await a.close(); }
});

test('devices: listed per account, another plug can be added and chosen, the demo cannot', async () => {
  const a = await boot();
  try {
    const t = await a.login('ali'), sara = await a.login('sara'), list = async (who = t) => (await a.call('GET /api/devices', who)).json.plants[0].plugs;
    assert.equal((await a.call('GET /api/devices')).status, 401);
    assert.deepEqual((await list()).map((g: any) => [g.plug, g.inverters[0].current]), [['W0000000000001', true]]);
    const glance = (await list())[0].inverters[0].now;
    assert.ok(glance && ['wapda', 'solar', 'battery'].includes(glance.source) && glance.loadW > 0 && glance.battPct > 0 && glance.ageMin < 10, 'each inverter comes with a glance at what it is doing');
    for (const [body, status, say] of [[{ plug: 'short' }, 400, /printed on the Wi-Fi plug/], [{ plug: 'W0000000000001' }, 409, /already on your account/], [{ plug: 'X0099999999999' }, 422, /already belongs/], [{ plug: 'W0012345678901', name: '<b>' }, 400, /letters and numbers/]] as const) {
      const r = await a.call('POST /api/plug', t, body); assert.equal(r.status, status); assert.match(r.json.error, say);
    }
    assert.equal((await a.call('POST /api/plug', t, { plug: 'w00 1234-5678901', name: 'Roof' })).status, 200);
    const plugs = await list(), key = plugs[1].inverters[0].key;
    assert.equal(plugs[1].name, 'Second plug'); assert.equal((await list(sara)).length, 1, 'other accounts are untouched');
    assert.equal((await a.call('PUT /api/device', t, { key: 'W9,1,1,nope' })).status, 404);
    assert.equal((await a.call('PUT /api/device', t, { key })).status, 200);
    assert.equal((await a.call('GET /api/inverter', t)).json.device.serial, 'MOCKSN0002');
    assert.equal((await a.call('PUT /api/settings', t, { panelKw: 5, batteryKwh: 5, device: 'x' })).json.device, key, 'saving settings keeps the chosen inverter');
    assert.deepEqual((await a.call('GET /api/plug?plug=W0012345678901', t)).json, { online: true });
    assert.equal((await a.call('PUT /api/plug', t, { plug: 'W0012345678901', name: 'Tube well' })).status, 200);
    assert.equal((await list())[1].name, 'Tube well');
    assert.equal((await a.call('PUT /api/plug', t, { plug: 'W0012345678901', name: '<b>' })).status, 400);
    assert.equal((await a.call('POST /api/plug/restart', t, { plug: 'W0012345678901' })).status, 200);
    for (const [at, body] of [['PUT /api/plug', { plug: 'W0012345678901', name: 'Mine' }], ['POST /api/plug/restart', { plug: 'W0012345678901' }], ['GET /api/plug?plug=W0012345678901', undefined]] as const) {
      assert.equal((await a.call(at, sara, body)).status, 404, `${at}: someone else's plug`);
      assert.equal((await a.call(at, 'demo', body)).status, 403);
    }
    assert.equal((await a.call('POST /api/plug/restart', t, { plug: ['W0012345678901'] })).status, 404);
    for (let k = 0; k < 3; k++) await a.call('POST /api/plug/restart', t, { plug: 'W0012345678901' });
    assert.equal((await a.call('POST /api/plug/restart', t, { plug: 'W0012345678901' })).status, 429);
    assert.equal((await a.call('POST /api/plug', 'demo', { plug: 'W0012345678901' })).status, 403);
    assert.equal((await a.call('PUT /api/device', 'demo', { key })).status, 403);
    assert.equal((await a.call('GET /api/devices', 'demo')).json.plants[0].plugs.length, 1);
  } finally { await a.close(); }
});

test('advanced settings: changed from the inverter\'s own list, guarded, and the risky ones stay locked', async () => {
  const a = await boot(), back = 'bat_battery_dischargevoltage', leave = 'bat_battery_charging_voltage';
  try {
    const t = await a.login('ali'), cs = (await a.call('GET /api/inverter', t)).json.controls, by = (id: string) => cs.find((c: any) => c.id === id);
    assert.deepEqual([by(back).level, by(back).role, by(leave).role, by('bse_output_source_priority').level], ['advanced', 'return', 'leave', 'everyday']);
    for (const id of ['gd_bse_output_frequency', 'std_feed', 'sys_set_default', 'bat_type', 'bat_charging_bulk_voltage', 'bat_max_charging_current']) {
      assert.equal(by(id).level, null, id);
      assert.equal((await a.call('PUT /api/control', t, { id, value: by(id).options[0]?.value ?? '30' })).status, 403, id);
    }
    assert.deepEqual((await a.call('PUT /api/control', t, { id: back, value: '260' })).json, { value: '260', confirmed: true });
    let r = await a.call('PUT /api/control', t, { id: back, value: '250' });
    assert.equal(r.status, 409); assert.match(r.json.error, /at least 3 V between leaving the battery \(23 V\) and going back to it \(25 V\)/);
    r = await a.call('PUT /api/control', t, { id: leave, value: '240' });
    assert.equal(r.status, 409); assert.match(r.json.error, /24 V.*26 V/);
    assert.equal((await a.call('PUT /api/control', t, { id: leave, value: '220' })).status, 200);
    assert.equal((await a.call('PUT /api/control', t, { id: back, value: '250' })).status, 200, 'now there is room');
    assert.equal((await a.call('PUT /api/control', t, { id: back, value: '000' })).status, 200, 'FULL is always allowed');
    assert.equal((await a.call('PUT /api/control', t, { id: back, value: '255' })).status, 403, 'only values from the list');
    assert.equal((await a.call('PUT /api/control', 'demo', { id: back, value: '260' })).status, 403);
    assert.ok(a.asked.filter((x) => x === 'ali ctrlDevice').length === 4, 'refused changes never reach the inverter');
  } finally { await a.close(); }
});

test('nonsense from the outside never breaks the server', async () => {
  const a = await boot();
  try {
    const t = await a.login('ali'), evil = '<img src=x onerror=alert(1)>"\'; DROP TABLE users;--';
    const tries: Array<[string, unknown]> = [
      ['POST /api/login', '{not json'], ['POST /api/login', '[]'], ['POST /api/login', 'null'], ['POST /api/login', { user: {}, password: [] }], ['POST /api/login', { user: 'x'.repeat(5000), password: 'y' }],
      ['POST /api/signup', { user: evil, password: evil, plug: evil }], ['POST /api/signup', '"text"'],
      ['PUT /api/settings', { panelKw: 'NaN', batteryKwh: -5, city: evil.repeat(40), latitude: 1e99, device: evil }], ['PUT /api/settings', '{'], ['PUT /api/settings', 'null'],
      ['PUT /api/control', { id: evil, value: evil }], ['PUT /api/control', { id: { $ne: 1 }, value: null }], ['PUT /api/control', '[1,2,3]'],
      ['PUT /api/device', { key: evil }], ['PUT /api/device', 'null'], ['POST /api/plug', { plug: evil, name: evil }], ['POST /api/plug', { plug: ['W0012345678901'] }],
      ['POST /api/push/register', { token: evil }], ['POST /api/push/test', {}], ['POST /api/ask', { question: evil }],
      ['GET /api/day?date=' + encodeURIComponent(evil), undefined], ['GET /api/day?date=2026-13-45', undefined], ['GET /api/control?id=' + encodeURIComponent(evil), undefined],
      ['GET /api/../../etc/passwd', undefined], ['GET /%2e%2e/%2e%2e/package.json', undefined], ['PATCH /api/plan', undefined], ['DELETE /api/settings', undefined],
    ];
    for (const [at, body] of tries) {
      const r = await a.call(at, t, body);
      assert.ok(r.status >= 400 && r.status < 500 || (at.startsWith('PUT /api/settings') && r.status === 200) || r.status === 501, `${at} ${JSON.stringify(body)?.slice(0, 40)} gave ${r.status}`);
      assert.ok(!/at .*\.js:\d+|node:internal|secret-internal/.test(r.text), 'no stack traces or internals');
    }
    // The server answers 413 and stops reading; a client still sending may only see the connection close.
    const big = await a.call('PUT /api/settings', t, JSON.stringify({ city: 'x'.repeat(2_000_000) })).then((r) => r.status, () => 413);
    assert.equal(big, 413, 'an oversized body is refused');
    const kept = (await a.call('GET /api/settings', t).catch(() => a.call('GET /api/settings', t))).json; // the refused upload's connection is closed
    assert.ok(kept.city.length <= 80 && kept.device === '' && Number.isFinite(kept.panelKw) && kept.batteryKwh >= 0, 'settings stay sane');
    assert.equal((await a.call('GET /api/plan', t)).status, 200, 'still serving');
    assert.equal((await a.call('GET /api/devices', t)).json.plants[0].plugs.length, 1, 'nothing was added');
  } finally { await a.close(); }
});

test('any past day can be opened', async () => {
  const a = await boot();
  try {
    const t = await a.login('ali'), d = (await a.call('GET /api/day?date=2026-11-02', t)).json;
    assert.equal(d.date, '2026-11-02'); assert.ok(d.loadKwh > 3 && d.hours.length === 24);
    assert.ok(Math.abs(d.flow.sunToHouse + d.flow.batteryToHouse + d.flow.wapdaToHouse - d.loadKwh) < 0.1, 'paths into the house add up to what it used');
    for (const x of ['2027-01-01', 'junk', '']) assert.equal((await a.call(`GET /api/day?date=${x}`, t)).status, 400);
  } finally { await a.close(); }
});

test('Redis store speaks the Upstash format and reports failures', async () => {
  const sent: any[] = [];
  const s = new RedisStore('https://db.example/', 'T', (async (u: string, i: RequestInit) => { sent.push([u, JSON.parse(String(i.body)), (i.headers as any).Authorization]); return new Response(JSON.stringify([{ result: ['v', null] }, { result: 1 }])); }) as unknown as typeof fetch);
  assert.deepEqual(await s.read(['a', 'b'], 60), ['v', null]);
  assert.deepEqual(sent[0], ['https://db.example/multi-exec', [['MGET', 'a', 'b'], ['EXPIRE', 'a', 60], ['EXPIRE', 'b', 60]], 'Bearer T']);
  await assert.rejects(new RedisStore('https://x', 'T', (async () => new Response('[{"error":"WRONGPASS"}]')) as unknown as typeof fetch).write('a', 'b', 1), /Storage command failed/);
});

test('signing in abroad still uses the time at the house', async () => {
  const a = await boot();
  try {
    const t = (await a.call('POST /api/login', '', { user: 'ali', password: 'pw-ali', zone: 'America/New_York' })).json.token;
    assert.match((await a.call('GET /api/plan', t)).json.generatedAt, /15:20:00$/);
  } finally { await a.close(); }
});

test('time zones are applied to the clock', () => {
  assert.equal(fmtFull(nowNaive(new Date('2026-12-25T20:30:05Z'), 'Asia/Karachi')), '2026-12-26 01:30:05');
  assert.equal(fmtFull(nowNaive(new Date('2026-12-25T20:30:05Z'), 'Asia/Dubai')), '2026-12-26 00:30:05');
  assert.ok(n('2026-12-25 00:00:00'));
});
