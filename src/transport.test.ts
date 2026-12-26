import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, Server } from 'node:http';
import { createHash } from 'node:crypto';
import { AddressInfo } from 'node:net';
import { ApiError, HttpTransport } from './transport.js';

const sha1 = (s: string) => createHash('sha1').update(s).digest('hex');
const PASSWORD = 'p@ss w0rd&1';

/** A stand-in portal that verifies signatures exactly the way the protocol defines them. */
function fakePortal(opts: { expireFirstTokenOnce?: boolean } = {}) {
  const log = { logins: 0, calls: 0, urls: [] as string[], badSigns: 0 };
  let tokenN = 0, expireNext = !!opts.expireFirstTokenOnce;
  const server: Server = createServer((req, res) => {
    log.urls.push(req.url ?? '');
    const q = new URL(req.url ?? '/', 'http://x');
    const tail = (req.url ?? '').slice((req.url ?? '').indexOf('&action='));
    const salt = q.searchParams.get('salt') ?? '';
    const sign = q.searchParams.get('sign');
    const reply = (o: unknown) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(o)); };
    if (q.searchParams.get('action') === 'auth') {
      log.logins++;
      if (q.searchParams.get('usr') !== 'alice@example.com') return reply({ err: 3, desc: 'ERR_NO_SUCH_USER' });
      if (sign !== sha1(salt + sha1(PASSWORD) + tail)) { log.badSigns++; return reply({ err: 4, desc: 'ERR_WRONG_PASSWORD' }); }
      tokenN++;
      return reply({ err: 0, dat: { token: `tok${tokenN}`, secret: `sec${tokenN}`, expire: 3600 } });
    }
    log.calls++;
    const token = q.searchParams.get('token') ?? '';
    if (expireNext) { expireNext = false; return reply({ err: 12, desc: 'ERR_TOKEN_EXPIRED' }); }
    if (sign !== sha1(salt + `sec${tokenN}` + token + tail) || token !== `tok${tokenN}`) { log.badSigns++; return reply({ err: 5, desc: 'ERR_SIGN' }); }
    return reply({ err: 0, dat: { echo: q.searchParams.get('action'), pn: q.searchParams.get('pn') } });
  });
  return new Promise<{ base: string; log: typeof log; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, log,
      close: () => new Promise((r) => server.close(() => r())),
    }));
  });
}

const mk = (base: string, password = PASSWORD, extra: object = {}) =>
  new HttpTransport({ user: 'alice@example.com', passwordSha1: sha1(password), companyKey: 'KEY', appId: 'com.app', baseUrl: base, sleep: async () => {}, ...extra });

test('login + signed call verify against the protocol, and the session is reused', async () => {
  const p = await fakePortal();
  try {
    const t = mk(p.base);
    assert.equal((await t.call('queryPlants', { page: 0 })).echo, 'queryPlants');
    assert.equal((await t.call('queryCollectors', { pn: 'a b&c' })).pn, 'a b&c', 'values are URL-encoded');
    assert.equal(p.log.logins, 1);
    assert.equal(p.log.calls, 2);
    assert.equal(p.log.badSigns, 0);
    assert.ok(p.log.urls.every((u) => !u.includes(PASSWORD) && !u.includes(encodeURIComponent(PASSWORD))), 'password never sent');
  } finally { await p.close(); }
});

test('concurrent first calls share one login', async () => {
  const p = await fakePortal();
  try {
    const t = mk(p.base);
    await Promise.all([t.call('a'), t.call('b'), t.call('c')]);
    assert.equal(p.log.logins, 1);
  } finally { await p.close(); }
});

test('wrong password gives a clear error', async () => {
  const p = await fakePortal();
  try {
    await assert.rejects(mk(p.base, 'nope').call('queryPlants'), (e: Error) => e instanceof ApiError && /Login failed: ERR_WRONG_PASSWORD/.test(e.message) && !e.message.includes('nope'));
  } finally { await p.close(); }
});

test('a token the server expired early triggers one re-login and retry', async () => {
  const p = await fakePortal({ expireFirstTokenOnce: true });
  try {
    const t = mk(p.base);
    assert.equal((await t.call('queryPlants')).echo, 'queryPlants');
    assert.equal(p.log.logins, 2);
  } finally { await p.close(); }
});

test('session renews itself after it expires locally', async () => {
  const p = await fakePortal();
  try {
    let now = 1_000_000;
    const t = mk(p.base, PASSWORD, { nowMs: () => now });
    await t.call('x');
    now += 3 * 3600_000;
    await t.call('x');
    assert.equal(p.log.logins, 2);
    assert.equal(p.log.badSigns, 0);
  } finally { await p.close(); }
});

test('network errors are retried, then reported', async () => {
  let n = 0;
  const flaky = (async () => { n++; if (n <= 2) throw new Error('ECONNRESET'); return new Response(JSON.stringify({ err: 0, dat: { token: 't', secret: 's', expire: 3600 } })); }) as typeof fetch;
  const t = new HttpTransport({ user: 'u', passwordSha1: 'p', companyKey: 'k', appId: 'a', baseUrl: 'http://x/', fetchImpl: flaky, sleep: async () => {} });
  // Login succeeds on its 3rd attempt; the data call then reuses the same stub (and is signed with the issued secret).
  const out = await t.call('x');
  assert.equal(n, 4, 'two failed tries + successful login + one data call');
  assert.equal(out.token, 't');

  const dead = (async () => { throw new Error('ENOTFOUND'); }) as typeof fetch;
  const t2 = new HttpTransport({ user: 'u', passwordSha1: 'p', companyKey: 'k', appId: 'a', baseUrl: 'http://x/', fetchImpl: dead, sleep: async () => {} });
  await assert.rejects(t2.call('x'), /network error after 3 tries \(ENOTFOUND\)/);
});
