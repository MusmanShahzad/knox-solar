import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeDay, assess, calibrate, dailyOutlook, expectedPvW, freeSolarWindows, hourlyLoadProfile, missingForPlanning,
  parseOpenMeteo, recommendations, sanitizeSettings, simulate, SimHour,
} from './planner.js';
import { parseHistory } from './inverter.js';
import { clearDay, n, sample, series, settings } from './helpers.test-util.js';

test('zero-WAPDA day is reported as good', () => {
  const day = series('2026-12-25', 0, 24, (h) => [h >= 8 && h < 17 ? 2500 : 0, 400, 70, true]);
  const r = analyzeDay(day, settings(), '2026-12-25');
  assert.equal(r.gridMinutes, 0);
  assert.equal(r.gridKwhEst, 0);
  assert.equal(r.selfSufficiencyPct, 100);
  assert.equal(r.gridSpans.length, 0);
  assert.equal(r.insights[0].level, 'good');
  assert.ok(Math.abs(r.loadKwh - 9.6) < 0.05, `400 W x 24 h = 9.6 kWh, got ${r.loadKwh}`);
});

test('grid span detected with correct reason, energy and self-sufficiency', () => {
  const day = series('2026-12-25', 0, 24, (h) => (h < 6 ? [0, 500, 15, false] : [0, 500, 60, true]));
  const r = analyzeDay(day, settings(), '2026-12-25');
  assert.equal(r.gridSpans.length, 1);
  const g = r.gridSpans[0];
  assert.equal(g.start, '00:00');
  assert.equal(g.end, '06:00');
  assert.ok(Math.abs(g.minutes - 360) < 1);
  assert.equal(g.reason, 'battery_low');
  assert.ok(Math.abs(r.gridKwhEst - 3) < 0.05);
  assert.ok(Math.abs(r.selfSufficiencyPct - 75) < 0.5);
});

test('full battery on WAPDA with sun is flagged as a priority problem', () => {
  const r = analyzeDay(series('2026-12-25', 10, 13, () => [2000, 600, 100, false]), settings(), '2026-12-25');
  assert.equal(r.gridSpans[0].reason, 'battery_full_on_grid');
  assert.ok(r.insights.some((i) => i.level === 'bad' && i.text.includes('Battery first')));
});

test('night on WAPDA with a charged battery is a priority problem too', () => {
  const r = analyzeDay(series('2026-12-25', 1, 3, () => [0, 300, 80, false]), settings(), '2026-12-25');
  assert.equal(r.gridSpans[0].reason, 'grid_priority');
});

test('data gaps split spans and are not billed as energy', () => {
  const day = [...series('2026-12-25', 1, 2, () => [0, 1000, 15, false]), ...series('2026-12-25', 5, 6, () => [0, 1000, 15, false])];
  const r = analyzeDay(day, settings(), '2026-12-25');
  assert.equal(r.gridSpans.length, 2);
  assert.ok(r.gridKwhEst < 2.2, `got ${r.gridKwhEst}`);
});

test('overload events detected', () => {
  const day = series('2026-12-25', 12, 14, (h) => [3000, h === 12 ? 4500 : 800, 90, true]);
  const r = analyzeDay(day, settings(), '2026-12-25');
  assert.equal(r.overloadEvents.length, 1);
  assert.equal(r.overloadEvents[0].peakW, 4500);
  assert.ok(Math.abs(r.overloadEvents[0].minutes - 60) < 1);
});

test('empty day does not throw', () => {
  const r = analyzeDay([], settings(), '2026-12-25');
  assert.equal(r.samples, 0);
  assert.equal(r.insights.length, 1);
  assert.equal(r.selfSufficiencyPct, 100);
});

test('load profile averages days and falls back to the overall average', () => {
  const a = series('2026-12-24', 0, 12, () => [0, 200, 50, true]);
  const b = series('2026-12-25', 0, 12, () => [0, 400, 50, true]);
  const p = hourlyLoadProfile([a, b]);
  assert.ok(Math.abs(p[3] - 300) < 1);
  assert.ok(Math.abs(p[20] - 300) < 1);
  assert.equal(hourlyLoadProfile([])[0], 300);
});

test('Open-Meteo parsing shifts radiation to the start of its hour and tolerates junk', () => {
  const f = parseOpenMeteo({ hourly: { time: ['2026-12-25T12:00', '2026-12-25T13:00', 'bad'], shortwave_radiation: [800, 900.5, 1], cloud_cover: [10, 20, 1], temperature_2m: [24, 25.5, 1] } });
  assert.equal(f.length, 2);
  assert.equal(f[0].time, n('2026-12-25 11:00:00'));
  assert.equal(f[1].radiationWm2, 900.5);
  assert.deepEqual(parseOpenMeteo({}), []);
  assert.deepEqual(parseOpenMeteo(null), []);
});

test('expected PV scales with panel size and performance ratio', () => {
  const f = { time: n('2026-12-25 12:00:00'), radiationWm2: 1000, cloudPct: 0, tempC: 25 };
  assert.equal(expectedPvW(f, settings()), 3750);
});

test('calibration compares real output with the model for finished hours', () => {
  const fc = clearDay('2026-12-25');
  const s = settings();
  const today = fc.filter((f) => { const h = new Date(f.time * 1000).getUTCHours(); return h >= 7 && h < 13; }).flatMap((f) =>
    [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55].map((m) => {
      const h = new Date(f.time * 1000).getUTCHours();
      return sample(`2026-12-25 ${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00`, expectedPvW(f, s) * 0.5, 300, 80, true);
    }));
  assert.ok(Math.abs(calibrate([today], fc, s, n('2026-12-25 13:10:00')) - 0.5) < 0.02);
  assert.equal(calibrate([], fc, s, n('2026-12-25 06:30:00')), 1);
});

test('simulation charges by day, drains at night, never goes below the floor', () => {
  const fc = [...clearDay('2026-12-25'), ...clearDay('2026-12-26')];
  const s = settings();
  const sim = simulate(n('2026-12-25 06:00:00'), 30, fc, new Array(24).fill(400), 1, s, 30);
  assert.equal(sim.length, 30);
  assert.ok(sim.find((h) => h.hour === 12)!.socPct > 30);
  assert.ok(Math.abs(Math.max(...sim.map((h) => h.socPct)) - 100) < 0.2);
  assert.ok(sim.some((h) => h.spareW > 300));
  assert.ok(sim.some((h) => h.gridW > 0 && (h.hour >= 20 || h.hour < 6)), 'WAPDA needed late at night');
  assert.ok(sim.every((h) => h.socPct >= s.batteryFloorPct - 0.1));
});

test('simulation conserves energy', () => {
  const sim = simulate(n('2026-12-25 00:00:00'), 100, [], new Array(24).fill(1000), 1, settings(), 8);
  const grid = sim.reduce((a, h) => a + h.gridW, 0);
  // 5 kWh x 80% usable x 0.92 delivered = 3.68 kWh from the battery, rest from WAPDA
  assert.ok(Math.abs(grid - (8000 - 3680)) < 15, `grid ${grid}`);
  assert.ok(Math.abs(sim[sim.length - 1].socPct - 20) < 0.2);
});

test('partial first hour is prorated; no battery size means no simulation', () => {
  const sim = simulate(n('2026-12-25 00:30:00'), 100, [], new Array(24).fill(1000), 1, settings(), 1);
  assert.ok(Math.abs(sim[0].socPct - (100 - (500 / 0.92 / 5000) * 100)) < 0.2);
  assert.deepEqual(simulate(n('2026-12-25 00:00:00'), 50, [], new Array(24).fill(300), 1, settings({ batteryKwh: 0 }), 5), []);
});

test('free-solar windows group consecutive spare hours', () => {
  const mk = (hour: number, spareW: number): SimHour => ({ time: `2026-12-25 ${String(hour).padStart(2, '0')}:00`, hour, pvW: 0, loadW: 0, socPct: 100, gridW: 0, spareW, cloudPct: 0 });
  const w = freeSolarWindows([mk(9, 0), mk(10, 500), mk(11, 1500), mk(12, 2000), mk(13, 100), mk(14, 900)]);
  assert.equal(w.length, 2);
  assert.equal(w[0].start, '2026-12-25 10:00');
  assert.equal(w[0].end, '2026-12-25 13:00');
  assert.equal(w[0].minSpareW, 500);
  assert.equal(w[1].end, '2026-12-25 15:00');
});

test('assessment: overdoing it when the battery will not reach sunrise', () => {
  const s = settings();
  const fc = [...clearDay('2026-12-25'), ...clearDay('2026-12-26')];
  const sim = simulate(n('2026-12-25 22:00:00'), 50, fc, new Array(24).fill(1000), 1, s, 24);
  const a = assess(sample('2026-12-25 22:00:00', 0, 1000, 50, true), sim, s);
  assert.ok(a.status === 'warn' || a.status === 'critical');
  assert.ok(a.overByW > 0);
  assert.match(a.headline, /Overdoing it: WAPDA will be needed from today/);
  assert.ok(a.firstGridHour);
});

test('assessment: fine when the battery is enough', () => {
  const s = settings();
  const fc = [...clearDay('2026-12-25'), ...clearDay('2026-12-26')];
  const sim = simulate(n('2026-12-25 22:00:00'), 95, fc, new Array(24).fill(150), 1, s, 24);
  const a = assess(sample('2026-12-25 22:00:00', 0, 150, 95, true), sim, s);
  assert.equal(a.status, 'ok');
  assert.equal(a.overByW, 0);
  assert.equal(a.firstGridHour, null);
});

test('assessment: WAPDA with full battery and sun; inverter overload; no data', () => {
  const s = settings();
  const a = assess(sample('2026-12-25 12:00:00', 3000, 800, 100, false), [], s);
  assert.equal(a.status, 'warn');
  assert.match(a.headline, /full battery/);
  const hot = { ...sample('2026-12-25 12:00:00', 3000, 4400, 100, true), loadPct: 88 };
  const b = assess(hot, [], s);
  assert.equal(b.status, 'warn');
  assert.ok(b.details.some((d) => d.includes('over your')));
  assert.match(assess(null, [], s).headline, /Waiting/);
});

test('outlook labels cloudy days and scales energy with sun', () => {
  const cloudy = clearDay('2026-12-26', 0.25);
  const o = dailyOutlook([...clearDay('2026-12-25'), ...cloudy], new Array(24).fill(400), 1, settings());
  assert.equal(o.length, 2);
  assert.equal(o[0].label, 'clear');
  assert.equal(o[1].label, 'cloudy');
  assert.ok(Math.abs(o[1].expectedSolarKwh / o[0].expectedSolarKwh - 0.25) < 0.01);
  assert.ok(Math.abs(o[0].expectedLoadKwh - 9.6) < 0.01);
});

test('recommendations cover free solar, WAPDA gaps and dusty panels', () => {
  const s = settings();
  const fc = [...clearDay('2026-12-25'), ...clearDay('2026-12-26')];
  const profile = new Array(24).fill(400);
  const sim = simulate(n('2026-12-25 06:00:00'), 30, fc, profile, 1, s, 30);
  const recs = recommendations(sim, freeSolarWindows(sim), dailyOutlook(fc, profile, 1, s), s, 0.5, n('2026-12-25 06:00:00'));
  assert.ok(recs.some((r) => r.text.startsWith('Free solar')));
  assert.ok(recs.some((r) => r.text.startsWith('WAPDA gap')));
  assert.ok(recs.some((r) => r.text.includes('dust')));
});

test('settings are clamped and coordinates only accepted as a valid pair', () => {
  const s = sanitizeSettings({ panelKw: -3, batteryKwh: 'abc', performanceRatio: 9, overloadPct: 5, latitude: 31.5, longitude: null, city: '  Lahore  ' });
  assert.equal(s.panelKw, 0);
  assert.equal(s.batteryKwh, 0);
  assert.equal(s.performanceRatio, 1);
  assert.equal(s.overloadPct, 30);
  assert.equal(s.latitude, null);
  assert.equal(s.city, 'Lahore');
  assert.deepEqual(missingForPlanning(s), ['panelKw', 'batteryKwh']);
  const ok = sanitizeSettings({ panelKw: '5.5', batteryKwh: '4.8', latitude: '31.5', longitude: '74.3' });
  assert.equal(ok.panelKw, 5.5);
  assert.equal(ok.latitude, 31.5);
  assert.deepEqual(sanitizeSettings(null).latitude, null);
  assert.equal(sanitizeSettings({ latitude: 999, longitude: 1 }).latitude, null);
});

test('history parsing: portal payload with strings, duplicates, junk rows', () => {
  const raw = {
    title: [{ title: 'Timestamp' }, { title: 'Model' }, { title: 'PV1 Charging Power' }, { title: 'AC Output Active Power' }, { title: 'Battery Capacity' }, { title: 'Output Load Percent' }, { title: 'Grid Voltage' }],
    row: [
      { field: ['2026-12-25 10:05:00', 'Battery Mode', '1200', 800, '85', '16', '0.0'] },
      { field: ['2026-12-25 10:00:00', 'Line Mode', '900.5', '700', '80', '14', '231.2'] },
      { field: ['2026-12-25 10:00:00', 'Line Mode', '900.5', '700', '80', '14', '231.2'] },
      { field: ['garbage', 'Line Mode', '1', '1', '1', '1', '1'] },
      { nofield: true },
    ],
  };
  const s = parseHistory(raw);
  assert.equal(s.length, 2);
  assert.ok(s[0].ts < s[1].ts);
  assert.equal(s[0].onBattery, false);
  assert.equal(s[1].onBattery, true);
  assert.equal(s[0].pvW, 900.5);
  assert.equal(s[1].loadW, 800);
  assert.equal(s[1].battPct, 85);
  assert.deepEqual(parseHistory({}), []);
  assert.deepEqual(parseHistory({ title: [{ title: 'Model' }], row: [] }), []);
});

test('assessment: sunny right now but WAPDA predicted this evening gives a heads-up, not a cheerful all-clear', () => {
  const s = settings();
  const fc = [...clearDay('2026-12-25'), ...clearDay('2026-12-26')];
  const now = n('2026-12-25 15:00:00');
  const sim = simulate(now, 100, fc, new Array(24).fill(1500), 1, s, 36);
  const a = assess(sample('2026-12-25 15:00:00', 2400, 900, 100, true), sim, s, new Array(24).fill(1500), now);
  assert.match(a.headline, /^Heads-up: WAPDA will be needed from today/);
  assert.equal(a.status, 'warn');
  assert.ok(a.overByW > 0);
});
