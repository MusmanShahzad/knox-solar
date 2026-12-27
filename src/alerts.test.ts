import test from 'node:test';
import assert from 'node:assert/strict';
import { AlertCenter, evaluateAlerts, NtfyNotifier, AlertEvent } from './alerts.js';
import { composePlan, Plan } from './plan.js';
import { clearDay, n, series, settings } from './helpers.test-util.js';

const fc = [...clearDay('2026-12-25'), ...clearDay('2026-12-26')];
const planAt = (now: string, today: ReturnType<typeof series>, s = settings()): Plan =>
  composePlan({ settings: s, now: n(now), today, yesterday: [], dayBefore: [], live: null, forecast: fc, location: null, weatherError: null });

test('quiet when everything is fine', () => {
  const p = planAt('2026-12-25 13:00:00', series('2026-12-25', 0, 13, (h) => [h >= 8 ? 2500 : 0, 300, 90, true]));
  assert.deepEqual(evaluateAlerts(p, n('2026-12-25 13:00:00')).filter((c) => c.level !== 'info'), []);
});

test('WAPDA feeding the house for 10+ minutes alerts with the reason', () => {
  const day = [...series('2026-12-25', 0, 12, () => [0, 300, 90, true]), ...series('2026-12-25', 12, 13, () => [2500, 600, 100, false])];
  const c = evaluateAlerts(planAt('2026-12-25 13:00:00', day), n('2026-12-25 13:00:00')).find((x) => x.key.startsWith('wapda-now'));
  assert.ok(c);
  assert.match(c!.text, /Battery first on the Inverter page/);
  assert.equal(c!.key, 'wapda-now:2026-12-25 12:00', 'one key for the stretch, so it is said once');
});

test('overdoing escalates to critical and carries the plan headline', () => {
  const day = series('2026-12-25', 17, 22, (h) => [0, 1800, h === 21 ? 24 : 60, true]);
  const p = planAt('2026-12-25 22:00:00', day);
  const c = evaluateAlerts(p, n('2026-12-25 22:00:00')).find((x) => x.key === 'overdoing');
  assert.ok(c, JSON.stringify(p.assessment));
  assert.ok(c!.level === 'critical' || c!.level === 'warn');
  assert.equal(c!.text, p.hero.body, 'the alert uses the same words as the app');
});

test('inverter overload and stale-data alerts', () => {
  const heavy = planAt('2026-12-25 12:00:00', series('2026-12-25', 11, 12, () => [3000, 4500, 90, true]));
  assert.ok(evaluateAlerts(heavy, n('2026-12-25 12:00:00')).some((c) => c.key === 'overload'));
  const old = planAt('2026-12-25 15:00:00', series('2026-12-25', 8, 12, () => [1000, 300, 90, true]));
  assert.ok(evaluateAlerts(old, n('2026-12-25 15:00:00')).some((c) => c.key === 'stale'));
});

test('free-solar nudge fires when a big window is about to start / is running', () => {
  const day = series('2026-12-25', 0, 11, (h) => [h >= 8 ? 2000 : 0, 300, 100, true]);
  const p = planAt('2026-12-25 11:00:00', day);
  const c = evaluateAlerts(p, n('2026-12-25 11:00:00')).find((x) => x.key.startsWith('solar-window'));
  assert.ok(c, JSON.stringify(p.forecast.windows));
  assert.equal(c!.level, 'info');
});

test('cooldown suppresses repeats and releases afterwards; notifiers get each event; a failing notifier does not block', async () => {
  const sent: AlertEvent[] = [], errors: string[] = [];
  const center = new AlertCenter([{ send: async (e) => { sent.push(e); } }, { send: async () => { throw new Error('boom'); } }], (m) => errors.push(m));
  const p = planAt('2026-12-25 12:00:00', series('2026-12-25', 11, 12, () => [3000, 4500, 90, true]));
  const t0 = n('2026-12-25 12:00:00');
  const first = await center.process(p, t0);
  assert.ok(first.some((e) => e.key === 'overload'));
  const again = await center.process(p, t0 + 10 * 60);
  assert.ok(!again.some((e) => e.key === 'overload'), 'inside the 30-minute cooldown');
  const later = await center.process(p, t0 + 31 * 60);
  assert.ok(later.some((e) => e.key === 'overload'));
  assert.ok(sent.length >= 2);
  assert.ok(errors.every((m) => m.includes('boom')));
  assert.ok(center.list()[0].id > center.list()[center.list().length - 1].id, 'newest first');
});

test('ntfy notifier sends an ASCII-safe title and the text as body', async () => {
  let seen: { url: string; init: RequestInit } | null = null;
  const fake = (async (url: string, init: RequestInit) => { seen = { url, init }; return new Response('ok'); }) as unknown as typeof fetch;
  await new NtfyNotifier('my topic', fake).send({ id: 1, level: 'critical', title: 'Battery – almost flat ⚡', text: 'Cut 400 W – now', at: 'x', key: 'k' });
  assert.equal(seen!.url, 'https://ntfy.sh/my%20topic');
  const h = seen!.init.headers as Record<string, string>;
  assert.ok(/^[\x20-\x7e]*$/.test(h.Title), `Title must be ASCII: ${h.Title}`);
  assert.equal(h.Priority, '5');
  assert.equal(seen!.init.body, 'Cut 400 W – now');
  const bad = (async () => new Response('no', { status: 500 })) as unknown as typeof fetch;
  await assert.rejects(new NtfyNotifier('t', bad).send({ id: 1, level: 'info', title: 't', text: 'x', at: 'x', key: 'k' }), /ntfy HTTP 500/);
});

test('evening summary fires once, with the day numbers and rupees', async () => {
  const day = series('2026-12-25', 0, 21, (h) => [h >= 8 && h < 17 ? 2500 : 0, 400, 80, true]);
  const p = composePlan({ settings: settings({ tariffPerKwh: 50 }), now: n('2026-12-25 21:30:00'), today: day, yesterday: [], dayBefore: [], live: null, forecast: fc, location: null, weatherError: null });
  const none = composePlan({ settings: settings(), now: n('2026-12-25 15:00:00'), today: series('2026-12-25', 0, 15, () => [1000, 300, 80, true]), yesterday: [], dayBefore: [], live: null, forecast: fc, location: null, weatherError: null });
  assert.ok(!evaluateAlerts(none, n('2026-12-25 15:00:00')).some((c) => c.key.startsWith('daily')), 'not before 21:00');
  const c = evaluateAlerts(p, n('2026-12-25 21:30:00')).find((x) => x.key === 'daily:2026-12-25');
  assert.ok(c);
  assert.match(c!.text, /Solar .* kWh, used .* kWh, WAPDA none/);
  assert.match(c!.text, /Rs /);
  const center = new AlertCenter();
  assert.equal((await center.process(p, n('2026-12-25 21:30:00'))).filter((e) => e.key.startsWith('daily')).length, 1);
  assert.equal((await center.process(p, n('2026-12-25 23:30:00'))).filter((e) => e.key.startsWith('daily')).length, 0);
});

test('alert ids keep rising after a planner restart, so the phone never skips new alerts', async () => {
  const before = await new AlertCenter().emit('warn', 'a', 'a', 'a', n('2026-12-25 12:00:00'));
  await new Promise((r) => setTimeout(r, 5));
  const after = await new AlertCenter().emit('warn', 'b', 'b', 'b', n('2026-12-25 12:05:00'));
  assert.ok(after.id > before.id, `${after.id} > ${before.id}`);
});
