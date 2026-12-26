import test from 'node:test';
import assert from 'node:assert/strict';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FcmPush, readFirebaseSetup } from './push.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const google = (pkg = 'com.knoxsolar.app', project = 'home-solar') => ({
  project_info: { project_number: '123', project_id: project },
  client: [{ client_info: { mobilesdk_app_id: '1:123:android:abc', android_client_info: { package_name: pkg } }, api_key: [{ current_key: 'AIzaX' }] }],
});
const service = { type: 'service_account', project_id: 'home-solar', client_email: 'x@home-solar.iam.gserviceaccount.com', private_key: privateKey };
const dir = (files: Record<string, unknown>) => {
  const d = mkdtempSync(join(tmpdir(), 'fb-'));
  for (const [n, c] of Object.entries(files)) writeFileSync(join(d, n), typeof c === 'string' ? c : JSON.stringify(c));
  return d;
};
const alert = { id: 7, level: 'warn' as const, title: 'T', text: 'B', key: 'wapda-now:battery_low', at: '' };
const A = 'a'.repeat(100), B = 'b'.repeat(100);

test('setup files are recognised by content and problems are explained', () => {
  const ok = readFirebaseSetup(dir({ 'google-services (1).json': google(), 'home-solar-firebase-adminsdk.json': service }));
  assert.equal(ok.problem, null);
  assert.deepEqual(ok.client, { apiKey: 'AIzaX', appId: '1:123:android:abc', projectId: 'home-solar', senderId: '123' });
  assert.equal(readFirebaseSetup('/nope').problem, null, 'not set up is not a problem');
  assert.match(readFirebaseSetup(dir({ 'a.json': google() })).problem!, /service account key is missing/);
  assert.match(readFirebaseSetup(dir({ 'b.json': service })).problem!, /google-services.json is missing/);
  assert.match(readFirebaseSetup(dir({ 'a.json': google('com.other'), 'b.json': service })).problem!, /no Android app called com.knoxsolar.app/);
  assert.match(readFirebaseSetup(dir({ 'a.json': google(undefined, 'other'), 'b.json': service })).problem!, /different projects/);
  assert.match(readFirebaseSetup(dir({ 'a.json': '{oops', 'b.json': service })).problem!, /not valid JSON/);
});

function fakeGoogle(reply: (token: string) => Response = () => new Response('{}')) {
  const log = { logins: 0, sends: [] as any[] };
  const f = (async (url: string, init: RequestInit) => {
    if (url.startsWith('https://oauth2')) {
      log.logins++;
      const jwt = new URLSearchParams(String(init.body)).get('assertion')!;
      const [h, p, s] = jwt.split('.');
      assert.ok(createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, s, 'base64url'), 'signature verifies');
      const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
      assert.equal(claims.scope, 'https://www.googleapis.com/auth/firebase.messaging');
      assert.equal(claims.iss, service.client_email);
      return new Response(JSON.stringify({ access_token: 'ACCESS', expires_in: 3600 }));
    }
    const { message } = JSON.parse(String(init.body));
    assert.equal(url, 'https://fcm.googleapis.com/v1/projects/home-solar/messages:send');
    assert.equal((init.headers as any).Authorization, 'Bearer ACCESS');
    log.sends.push(message);
    return reply(message.token);
  }) as unknown as typeof fetch;
  return { f, log };
}
const setup = () => readFirebaseSetup(dir({ 'a.json': google(), 'b.json': service }));

test('delivers to every phone with one login, high priority and the right channel', async () => {
  const g = fakeGoogle();
  const p = new FcmPush({ setup: setup(), devices: [], fetchImpl: g.f });
  p.register(A, 'one'); p.register(B, 'two');
  assert.deepEqual(await p.deliver(alert), { sent: 2, failed: 0, error: null });
  await p.send(alert);
  assert.equal(g.log.logins, 1);
  const m = g.log.sends[0];
  assert.deepEqual(m.notification, { title: 'T', body: 'B' });
  assert.equal(m.android.priority, 'HIGH');
  assert.deepEqual(m.android.notification, { channel_id: 'solar-alerts', tag: 'wapda-now' });
  assert.ok(Object.values(m.data).every((v) => typeof v === 'string'), 'FCM data must be strings');
});

test('phones that uninstalled are forgotten, others survive', async () => {
  const g = fakeGoogle((t) => (t === A ? new Response(JSON.stringify({ error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } }), { status: 404 }) : new Response('{}')));
  const p = new FcmPush({ setup: setup(), devices: [], fetchImpl: g.f });
  p.register(A, 'one'); p.register(B, 'two');
  const r = await p.deliver(alert);
  assert.equal(r.sent, 1); assert.equal(r.failed, 1); assert.match(r.error!, /UNREGISTERED/);
  assert.deepEqual(p.export().map((d) => d.token), [B]);
});

test('a rejected key and an unreachable Google are reported, not thrown', async () => {
  const bad = new FcmPush({ setup: setup(), devices: [], fetchImpl: (async () => new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Invalid JWT Signature.' }), { status: 400 })) as unknown as typeof fetch });
  bad.register(A, 'x');
  assert.match((await bad.deliver(alert)).error!, /rejected the service account key \(Invalid JWT Signature/);
  const off = new FcmPush({ setup: { client: null, account: null, problem: null }, devices: [] });
  assert.equal(off.ready, false);
  assert.match((await off.deliver(alert)).error!, /not set up/);
});
