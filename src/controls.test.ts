import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { kindOf, matchOption, modeOf, parseControls } from './controls.js';
import { flowOf, sumFlow } from './flow.js';
import { InverterClient, parseFaults } from './inverter.js';
import { MockTransport } from './mock.js';
import type { Sample } from './planner.js';
import { ApiError, HttpTransport, rc4 } from './transport.js';

const sha1 = (s: string) => createHash('sha1').update(s).digest('hex');
const s = (o: Partial<Sample>): Sample => ({ ts: 0, pvW: 0, loadW: 500, battPct: 60, loadPct: null, gridV: 230, onBattery: true, ...o });

test('only harmless settings can be changed', () => {
  for (const [id, name, kind] of [
    ['bse_output_source_priority', 'Output Source Priority', 'power'], ['x', 'Output priority', 'power'], ['los_output_source_priority', 'Priority', 'power'],
    ['bat_charger_source_priority', 'Charger Source Priority', 'charge'], ['y', 'Charging priority', 'charge'], ['b', 'Buzzer alarm', 'comfort'],
    ['a', 'Output source priority rating', null], ['a', 'Secondary Output Priority', null], ['m', 'Main Output Priority', 'power'], ['bse_output_source_priority', 'Output source priority rating', 'power'], ['a', 'Comeback utility mode voltage point (SBU priority)', null],
    ['a', 'Battery type', null], ['a', 'Bulk charging voltage', null], ['a', 'Max Utility Charge Current', null], ['a', 'Output voltage', null], ['a', 'Restore defaults', null], ['shutdown', 'Remote shutdown', null],
  ] as const) assert.equal(kindOf(id, name), kind, name);
});

test('choices are understood whatever the model calls them', () => {
  for (const [l, m] of [['Utility first', 'wapda'], ['UTI', 'wapda'], ['Mains first', 'wapda'], ['Solar first', 'solar'], ['SUB', 'solar'], ['SBU', 'battery'], ['SBU priority', 'battery'], ['Solar-Battery-Utility', 'battery'], ['Mode 7', null]] as const) assert.equal(modeOf('power', l), m, l);
  for (const [l, m] of [['Solar only', 'solaronly'], ['Only solar charging', 'solaronly'], ['Solar and Utility', 'solarwapda'], ['Solar first', 'solar'], ['Utility first', 'wapda']] as const) assert.equal(modeOf('charge', l), m, l);
  const [c] = parseControls({ field: [{ id: 'bse_output_source_priority', name: 'Output source priority', item: [{ key: '12336', val: 'Utility first' }, { key: '12338', val: 'SBU' }] }] });
  assert.deepEqual([matchOption(c, '12338'), matchOption(c, 'utility first'), matchOption(c, '9'), matchOption(c, '')], ['12338', '12336', null, null]);
  assert.deepEqual(parseControls(null), []);
  assert.equal(parseControls({ field: [{ id: 'z', name: 'Output source priority' }] })[0].kind, null, 'free-form values are never writable');
});

test('a change reaches the inverter; anything else is stopped before it is sent', async () => {
  const sent: any[] = [], t = new MockTransport();
  const i = new InverterClient({ call: (a, p) => { if (a === 'ctrlDevice') sent.push(p); return t.call(a, p); } });
  const cs = await i.controls(), power = cs.find((c) => c.kind === 'power')!, bulk = cs.find((c) => c.name.startsWith('Bulk'))!, type = cs.find((c) => c.name === 'Battery type')!;
  assert.equal(await i.readControl(power), '12338');
  assert.equal(await i.writeControl(power, '12336'), true);
  assert.equal(await i.readControl(power, true), '12336');
  for (const [c, v] of [[bulk, '30'], [type, '0'], [power, '99']] as const) await assert.rejects(i.writeControl(c, v), /Not allowed/);
  assert.deepEqual(sent.map((p) => [p.id, p.val, p.pn, p.sn]), [['bse_output_source_priority', '12336', 'W0000000000001', 'MOCKSN0001']]);
});

test('power paths for every situation', () => {
  const f = (o: Partial<Sample>) => Object.fromEntries(Object.entries(flowOf(s(o))).filter(([, v]) => v));
  assert.deepEqual(f({ pvW: 2000 }), { sunToHouse: 500, sunToBattery: 1500 });
  assert.deepEqual(f({ pvW: 200 }), { sunToHouse: 200, batteryToHouse: 300 });
  assert.deepEqual(f({}), { batteryToHouse: 500 });
  assert.deepEqual(f({ pvW: 800, battPct: 100 }), { sunToHouse: 500, unused: 300 });
  assert.deepEqual(f({ onBattery: false }), { wapdaToHouse: 500 });
  assert.deepEqual(f({ onBattery: false, pvW: 300, chargeW: 280 }), { wapdaToHouse: 500, sunToBattery: 300 });
  assert.deepEqual(f({ onBattery: false, pvW: 300, chargeW: 900 }), { wapdaToHouse: 500, sunToBattery: 300, wapdaToBattery: 600 });
  const day = sumFlow([s({ pvW: 2000 }), s({ onBattery: false })], [2, 1]);
  assert.deepEqual([day.sunToHouse, day.sunToBattery, day.wapdaToHouse], [1, 3, 0.5]);
});

test('sign-up follows the documented signature', async () => {
  assert.equal(rc4('Key', 'Plaintext').toString('hex'), 'bbf316e8d940af0ad3', 'published RC4 test vector');
  const PN = 'W0012345678901', PW = 'my password'; let hits = 0, answer: unknown = { err: 0, dat: {} };
  const srv = createServer((req, res) => {
    hits++;
    const q = new URL(req.url!, 'http://x').searchParams, tail = req.url!.slice(req.url!.indexOf('&action='));
    assert.equal(q.get('pwd'), rc4(sha1(PN), sha1(PW)).toString('hex'));
    assert.equal(q.get('sign'), sha1(q.get('salt')! + sha1(PW) + tail));
    assert.deepEqual([q.get('action'), q.get('usr'), q.get('sn'), q.get('email'), q.get('company-key')], ['reg', 'ammi', PN, 'a@b.pk', 'KEY']);
    assert.ok(!req.url!.includes('password'));
    res.end(JSON.stringify(answer));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`;
  const t = new HttpTransport({ user: 'ammi', passwordSha1: sha1(PW), companyKey: 'KEY', appId: 'app', baseUrl: base });
  try {
    await t.register(PN, 'a@b.pk');
    answer = { err: 520, desc: 'ERR_PN_REGISTER' };
    await assert.rejects(t.register(PN, 'a@b.pk'), (e) => e instanceof ApiError && /PN_REGISTER/.test(e.message));
    assert.equal(hits, 2);
  } finally { srv.closeAllConnections(); srv.close(); }
  await assert.rejects(new HttpTransport({ user: 'a', passwordSha1: 'x', companyKey: 'K', appId: 'a', fetchImpl: (async () => { hits++; throw new Error('down'); }) as unknown as typeof fetch }).register(PN), /1 try/);
  assert.equal(hits, 3, 'never sent twice');
});

test('fault log', () => {
  assert.deepEqual(parseFaults({ warning: [{ desc: 'Overload', gts: '2026-12-01 10:00:00', handle: false }, { desc: 'Battery low', gts: '2026-11-30 21:00:00', cts: '2026-12-01 08:00:00', handle: true }] }).map((f) => f.open), [true, false]);
  assert.deepEqual(parseFaults(null), []);
});
