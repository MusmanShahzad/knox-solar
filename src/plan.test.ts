import test from 'node:test';
import assert from 'node:assert/strict';
import { composePlan, PlanService } from './plan.js';
import { InverterClient } from './inverter.js';
import { MockTransport, MockWeather } from './mock.js';
import { clearDay, n, series, settings } from './helpers.test-util.js';
import type { WeatherProvider } from './weather.js';

const base = { yesterday: [], dayBefore: [], live: null, forecast: null, location: null, weatherError: null };

test('full plan has every section and serialises cleanly', () => {
  const today = series('2026-12-25', 0, 14, (h) => [h >= 8 && h < 17 ? 2000 : 0, 500, 60, true]);
  const yest = series('2026-12-24', 0, 24, () => [0, 400, 50, true]);
  const p = composePlan({ ...base, settings: settings(), now: n('2026-12-25 14:02:00'), today, yesterday: yest,
    forecast: [...clearDay('2026-12-25'), ...clearDay('2026-12-26')], location: { lat: 31.5, lon: 74.3, label: 'Lahore' } });
  assert.deepEqual(p.needsSetup, []);
  assert.equal(p.location?.label, 'Lahore');
  assert.equal(p.forecast.hours.length, 36);
  assert.ok(p.forecast.outlook.length >= 2);
  assert.ok(p.today.solarKwh > 10);
  assert.equal(p.yesterday.date, '2026-12-24');
  assert.equal(p.latest?.onBattery, true);
  JSON.parse(JSON.stringify(p)); // no NaN/Infinity surprises
});

test('missing panel/battery size still returns the day analysis', () => {
  const p = composePlan({ ...base, settings: settings({ panelKw: 0, batteryKwh: 0 }), now: n('2026-12-25 06:00:00'), today: series('2026-12-25', 0, 6, () => [0, 300, 70, true]) });
  assert.deepEqual(p.needsSetup, ['panelKw', 'batteryKwh']);
  assert.equal(p.forecast.hours.length, 0);
  assert.equal(p.today.samples, 72);
});

test('weather failure skips the forecast instead of predicting darkness', () => {
  const p = composePlan({ ...base, settings: settings(), now: n('2026-12-25 06:00:00'), today: series('2026-12-25', 0, 6, () => [0, 300, 70, true]), weatherError: 'offline' });
  assert.equal(p.weatherError, 'offline');
  assert.equal(p.forecast.hours.length, 0);
  assert.equal(p.assessment.firstGridHour, null);
});

test('stale data adds a warning; a newer live reading is merged into today', () => {
  const today = series('2026-12-25', 0, 6, () => [0, 300, 70, true]);
  const stale = composePlan({ ...base, settings: settings({ panelKw: 0 }), now: n('2026-12-25 09:00:00'), today });
  assert.ok(stale.recommendations.some((r) => r.text.includes('min old')));
  const live = { ...today[today.length - 1], ts: n('2026-12-25 08:55:00'), loadW: 999 };
  const fresh = composePlan({ ...base, settings: settings({ panelKw: 0 }), now: n('2026-12-25 09:00:00'), today, live });
  assert.equal(fresh.latest?.loadW, 999);
  assert.equal(fresh.latest?.ageMin, 5);
});

test('overLimit is set from load % or inverter size', () => {
  const today = series('2026-12-25', 10, 11, () => [3000, 4500, 90, true]);
  const p = composePlan({ ...base, settings: settings({ panelKw: 0 }), now: n('2026-12-25 11:00:00'), today });
  assert.equal(p.latest?.overLimit, true);
});

function service(nowStr: string, w?: WeatherProvider) {
  const now = () => n(nowStr);
  const t = new MockTransport(now);
  const calls = { forecast: 0, geocode: 0 };
  const weather: WeatherProvider = w ?? {
    forecast: async () => { calls.forecast++; return t.world.forecast(); },
    geocode: async () => { calls.geocode++; return { lat: 31.55, lon: 74.34 }; },
  };
  const inv = new InverterClient(t, () => now(), now);
  let cfg = settings({ panelKw: 5, batteryKwh: 4.8, city: 'Lahore' });
  const svc = new PlanService({ inverter: inv, weather, getSettings: () => cfg, now, nowS: () => now() });
  return { svc, calls, setCfg: (c: typeof cfg) => { cfg = c; } };
}

test('end-to-end on the simulated Knox: coherent numbers, cached, invalidated on settings change', async () => {
  const { svc, calls, setCfg } = service('2026-12-17 15:20:00');
  const p = await svc.plan();
  assert.equal(p.plantName, 'Demo Home (simulated)');
  assert.equal(p.today.date, '2026-12-17');
  assert.ok(p.today.samples > 150 && p.today.samples <= 288);
  assert.ok(p.calibration > 0.6 && p.calibration < 1.5, `calibration ${p.calibration}`);
  assert.ok(p.latest && p.latest.ageMin <= 10);
  assert.ok(p.today.solarKwh > 0 && p.today.loadKwh > 0);
  assert.ok(p.today.selfSufficiencyPct >= 0 && p.today.selfSufficiencyPct <= 100);
  assert.equal(p.forecast.hours.length, 36);
  assert.equal(calls.geocode, 1);
  assert.equal(calls.forecast, 1);

  assert.equal(await svc.plan(), p, 'second call served from cache');
  assert.equal(calls.forecast, 1);

  setCfg(settings({ panelKw: 8, batteryKwh: 4.8, city: 'Lahore' }));
  svc.invalidate();
  const p2 = await svc.plan();
  assert.equal(p2.settings.panelKw, 8);
  // Telling it the array is bigger than it really is must not inflate the forecast:
  // calibration against today's real output pulls it back.
  assert.ok(p2.calibration < p.calibration * 0.8, `calibration ${p.calibration} -> ${p2.calibration}`);
  const e1 = p.forecast.outlook[1].expectedSolarKwh, e2 = p2.forecast.outlook[1].expectedSolarKwh;
  assert.ok(Math.abs(e2 - e1) / e1 < 0.15, `forecast ${e1} vs ${e2}`);
});

test('weather outage degrades the plan, location failure explains how to fix it', async () => {
  const bad = service('2026-12-17 15:20:00', { forecast: async () => { throw new Error('Weather request failed: offline'); }, geocode: async () => ({ lat: 1, lon: 1 }) });
  const p = await bad.svc.plan();
  assert.match(p.weatherError ?? '', /offline/);
  assert.equal(p.forecast.hours.length, 0);
  assert.ok(p.today.samples > 0, 'inverter analysis still works');

  const noWhere = service('2026-12-17 15:20:00', { forecast: async () => [], geocode: async () => { throw new Error('nope'); } });
  const { svc } = noWhere;
  // city set but geocode fails
  const q = await svc.plan();
  assert.match(q.weatherError ?? '', /nope/);
});

test('simultaneous requests share one build', async () => {
  const { svc, calls } = service('2026-12-17 15:20:00');
  const [a, b] = await Promise.all([svc.plan(true), svc.plan(true)]);
  assert.equal(a, b);
  assert.equal(calls.forecast, 1);
});

test('week trend, money and big loads are produced', () => {
  const mkDay = (date: string, gridHours: number) => series(date, 0, 24, (h) => [h >= 8 && h < 17 ? 2500 : 0, h >= 13 && h < 15 ? 1400 : 400, 60, h >= 24 - gridHours ? false : true]);
  const today = series('2026-12-25', 0, 15, (h) => [h >= 8 ? 2500 : 0, h >= 13 ? 1400 : 400, 60, true]);
  const older = [mkDay('2026-12-22', 2), mkDay('2026-12-21', 0), mkDay('2026-12-20', 0), mkDay('2026-12-19', 0)];
  const p = composePlan({ ...base, settings: settings({ tariffPerKwh: 50 }), now: n('2026-12-25 15:00:00'), today, yesterday: mkDay('2026-12-24', 0), dayBefore: mkDay('2026-12-23', 4), older, forecast: [...clearDay('2026-12-25'), ...clearDay('2026-12-26')] });
  assert.equal(p.week.length, 7);
  assert.equal(p.week[0].date, '2026-12-19');
  assert.equal(p.week[6].date, '2026-12-25');
  assert.ok(p.week[4].gridKwh > 0 && p.week[4].gridRs! > 0, 'WAPDA day shows grid kWh and rupees');
  assert.equal(p.week[5].gridKwh, 0);
  assert.ok(p.money && p.money.tariffPerKwh === 50 && p.money.weekGridRs > 0 && p.money.monthGridRs !== null);
  assert.ok(p.money!.todaySavedRs > 0);
  assert.ok(p.bigLoads.today.some((e) => e.start === '13:00' && e.watts > 900));
  assert.ok(p.bigLoads.yesterday.length > 0);
});

test('no tariff means no money figures', () => {
  const p = composePlan({ ...base, settings: settings({ tariffPerKwh: 0 }), now: n('2026-12-25 10:00:00'), today: series('2026-12-25', 0, 10, () => [0, 300, 70, true]) });
  assert.equal(p.money, null);
  assert.ok(p.week.every((d) => d.gridRs === null));
});

test('a big load that ran on WAPDA is called out first in the advice', () => {
  const today = series('2026-12-25', 0, 23, (h) => [0, h >= 21 && h < 23 ? 1600 : 400, h >= 21 ? 22 : 60, h < 21]);
  const p = composePlan({ ...base, settings: settings({ tariffPerKwh: 50 }), now: n('2026-12-25 23:00:00'), today });
  assert.match(p.recommendations[0].text, /mostly on WAPDA/);
  assert.match(p.recommendations[0].text, /Rs /);
});

test('calibration uses the past days, so it works before the sun is up today', () => {
  const s = settings();
  const fc = [...clearDay('2026-12-24'), ...clearDay('2026-12-25')];
  const yday = series('2026-12-24', 7, 17, (h) => {
    const f = fc.find((x) => x.time === n(`2026-12-24 ${String(h).padStart(2, '0')}:00:00`))!;
    return [(f.radiationWm2 / 1000) * s.panelKw * 1000 * 0.6, 300, 80, true];
  });
  const p = composePlan({ ...base, settings: s, now: n('2026-12-25 06:00:00'), today: series('2026-12-25', 0, 6, () => [0, 300, 80, true]), yesterday: yday, forecast: fc });
  assert.ok(Math.abs(p.calibration - 0.8) < 0.05, `calibration ${p.calibration} (panels at 0.6 vs model 0.75)`);
});
