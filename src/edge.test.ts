/**
 * Edge cases: unusual but realistic situations, checked against first principles (energy is conserved and never
 * negative, percentages stay within 0..100, nothing is NaN, words do not contradict numbers, the same input gives the
 * same answer). A test that fails here marks something the product gets wrong; each such test says so in its name
 * with "DEFECT".
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeDay, applyLearned, assess, calibrate, dailyOutlook, dayYield, durationsH, freeSolarWindows, hourlyLoadProfile, learnYield,
  panelHealth, parseOpenMeteo, sanitizeSettings, simulate, skyOf, trimToAvoidGrid, weatherOf,
  type HourForecast, type ReturnRule, type Sample,
} from './planner.js';
import { countersOf, interpret, shapeOf } from './readings.js';
import { FLOW_KEYS, flowOf, sumFlow } from './flow.js';
import { composePlan, dayDetail, voltageRule, type Plan, type PlanInputs } from './plan.js';
import { buildHero, wapdaSince } from './voice.js';
import { AlertCenter, evaluateAlerts, type AlertEvent } from './alerts.js';
import { buildReview } from './review.js';
import { batteryKwhFrom, suggest } from './guess.js';
import { detectLoads } from './appliances.js';
import { skyKind, sunAlt } from './sky.js';
import { Accounts, type Past, type User } from './accounts.js';
import { LocalStore } from './store.js';
import { parseHistory, parseLive, summarise } from './inverter.js';
import { MockTransport, MockWeather, MockWorld } from './mock.js';
import { dateStr, fmtFull, hhmm, nowNaive, parseNaive } from './naive.js';
import { clearDay, n, series, settings } from './helpers.test-util.js';

// ── Helpers ─────────────────────────────────────────────────────────
/** A small seeded generator, so a failing random case can be run again. */
function lcg(seed: number) {
  let s = seed >>> 0;
  const next = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
  return { next, int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)), pick: <T>(v: T[]) => v[Math.floor(next() * v.length)] };
}

const p2 = (v: number) => String(v).padStart(2, '0');
const mk = (ts: number, pvW: number, loadW: number, battPct: number | null, onBattery: boolean, more: Partial<Sample> = {}): Sample =>
  ({ ts, pvW, loadW, battPct, loadPct: null, gridV: 230, onBattery, ...more });
/** Samples from `from` every `stepS` seconds, `count` of them. */
const every = (from: string, stepS: number, count: number, f: (k: number, ts: number) => Sample | [number, number, number | null, boolean]): Sample[] =>
  Array.from({ length: count }, (_, k) => { const ts = n(from) + k * stepS, v = f(k, ts); return Array.isArray(v) ? mk(ts, v[0], v[1], v[2], v[3]) : v; });
/** An ordinary sunny day on battery and sun, up to hour `to`. */
const sunny = (date: string, to = 24): Sample[] => series(date, 0, to, (h) => [h >= 8 && h < 17 ? 2500 : 0, 450, h < 8 ? 55 : h < 17 ? 90 : 75, true]);
const fcFor = (...dates: string[]): HourForecast[] => dates.flatMap((d) => clearDay(d));
const addDays = (date: string, k: number) => dateStr(Date.parse(`${date}T00:00:00Z`) / 1000 + k * 86400);

/** One live reading as the portal sends it: title -> value, or [value, unit]. */
const reading = (o: Record<string, string | [string, string]>, now = n('2026-06-15 12:00:00')) =>
  parseLive(Object.entries(o).map(([title, v]) => ({ title, val: Array.isArray(v) ? v[0] : v, unit: Array.isArray(v) ? v[1] : '' })), now);

const BAD_TEXT = /NaN|undefined|Infinity|\bnull\b|–%|(^|[\s(~:,])-0(\.0+)?(?![\d.])|(?<![\d\w])-\d+(\.\d+)? ?(min|minutes|hours?|h\b|m\b|W\b|kW|kWh|%|Rs|V\b)|Rs -/;
const WITHIN_100 = /^(battPct|socPct|selfSufficiencyPct|cloudPct|avgCloudPct|onGridPct|rainPct|batteryMinPct|batteryMaxPct|battStart|battEnd)$/;
const NOT_NEGATIVE = /(Kwh|KwhEst|Minutes|Min|Rs|W|kwh|minutes|samples|unused|sunToHouse|sunToBattery|batteryToHouse|wapdaToHouse|wapdaToBattery|sunToWapda|swaps|points|learnedFrom|calibration)$/;
/** Everything wrong with a value the app would show: numbers that are not numbers, levels outside 0..100, energy below zero, broken words. */
function audit(v: unknown, path = '$', out: string[] = []): string[] {
  const key = path.slice(path.lastIndexOf('.') + 1).replace(/\[\d+\]$/, '');
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) out.push(`${path} = ${v}`);
    else if (WITHIN_100.test(key) && (v < 0 || v > 100)) out.push(`${path} = ${v} is outside 0..100`);
    else if (NOT_NEGATIVE.test(key) && v < 0) out.push(`${path} = ${v} is negative`);
    // A reading before a hole in the data is given up to 15 minutes, and the day's last one 5: tests of their own (marked
    // DEFECT) hold the app to 60 minutes an hour and 1440 a day. Here that much slack is left so that other faults show.
    else if (key === 'gridMinutes' && v > 1445) out.push(`${path} = ${v} minutes in one day`);
    else if (key === 'wapdaMin' && v > 75) out.push(`${path} = ${v} minutes in one hour`);
  } else if (typeof v === 'string') {
    if (BAD_TEXT.test(v)) out.push(`${path}: "${v}"`);
  } else if (Array.isArray(v)) v.forEach((x, k) => audit(x, `${path}[${k}]`, out));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) audit(x, `${path}.${k}`, out);
  return out;
}
const clean = (v: unknown, what = '') => assert.deepEqual(audit(v), [], what);
/** The words of a plan, in one string. */
const words = (p: Plan) => [p.hero.title, p.hero.body, ...p.actions.flatMap((a) => [a.when, a.title, a.body]), ...p.review.flatMap((r) => [r.title, r.body]), ...p.recommendations.map((r) => r.text), p.assessment.headline, ...p.assessment.details, ...p.today.insights.map((x) => x.text), ...p.yesterday.insights.map((x) => x.text)].join(' | ');

const base: Omit<PlanInputs, 'settings' | 'now' | 'today'> = { yesterday: [], dayBefore: [], live: null, forecast: null, location: null, weatherError: null };
const LAHORE = { lat: 31.55, lon: 74.34, label: 'Lahore' };

test('the checker itself catches what it is meant to catch', () => {
  assert.equal(audit({ a: NaN, b: [Infinity], c: 'about NaN W', battPct: 101, loadKwh: -1, t: 'took -5 min', u: 'saved Rs -4', gridMinutes: 1500 }).length, 8);
  assert.deepEqual(audit({ date: '2026-12-05', when: 'Today, 10 am to 3 pm', alt: -12.5, tempC: -3, at: '2026-12-05 00:00', body: '2026-12-05 midnight', battPct: null, loadPct: 140 }), []);
});

// ── 1. Degenerate days ──────────────────────────────────────────────
test('1. a day with no readings: zeros, not NaN', () => {
  const r = analyzeDay([], settings(), '2026-12-25');
  assert.deepEqual([r.samples, r.solarKwh, r.loadKwh, r.gridKwhEst, r.gridMinutes, r.gridSpans.length, r.outages, r.batteryMinPct], [0, 0, 0, 0, 0, 0, null, null]);
  clean(r); clean(dayDetail([], settings({ tariffPerKwh: 40 }), '2026-12-25'));
  assert.deepEqual(detectLoads([]), []);
  assert.deepEqual(durationsH([]), []);
});

test('1. one reading counts for five minutes and no more', () => {
  const r = analyzeDay([mk(n('2026-12-25 12:00:00'), 1200, 600, 80, false)], settings(), '2026-12-25');
  assert.deepEqual([r.solarKwh, r.loadKwh, r.gridKwhEst, r.gridMinutes], [0.1, 0.05, 0.05, 5]);
  assert.deepEqual([r.gridSpans[0].start, r.gridSpans[0].end], ['12:00', '12:05']);
  clean(r);
});

test('1. two readings a second apart', () => {
  const r = analyzeDay([mk(n('2026-12-25 12:00:00'), 3600, 3600, 80, true), mk(n('2026-12-25 12:00:01'), 3600, 3600, 80, true)], settings(), '2026-12-25');
  assert.ok(r.loadKwh >= 0.3 && r.loadKwh <= 0.31, `301 seconds at 3.6 kW is 0.30 kWh, got ${r.loadKwh}`);
  clean(r);
});

test('1. a six-hour hole in the middle of the day is not billed', () => {
  const day = [...series('2026-12-25', 0, 9, () => [0, 1000, 50, false]), ...series('2026-12-25', 15, 24, () => [0, 1000, 50, false])];
  const r = analyzeDay(day, settings(), '2026-12-25');
  assert.ok(r.loadKwh >= 18 && r.loadKwh <= 18.3, `18 hours of data at 1 kW, got ${r.loadKwh}`);
  assert.equal(r.gridSpans.length, 2, 'the hole splits the stretch on WAPDA');
  assert.ok(r.gridMinutes <= 18 * 60 + 15);
  assert.equal(detectLoads(day).length, 0, 'the hole is not an appliance switching');
  clean(r);
});

test('1. rows out of order or sent twice are put right before anything is added up', () => {
  const TITLES = ['Timestamp', 'Model', 'PV1 Charging Power', 'AC Output Active Power', 'Grid Voltage', 'Battery Capacity'];
  const row = (t: string, load: number) => ({ field: [`2026-12-25 ${t}:00`, 'Battery Mode', '0', String(load), '230', '70'] });
  const rows = [row('00:10', 600), row('00:00', 600), row('00:05', 600), row('00:05', 600), row('00:10', 600), row('00:15', 600)];
  const h = parseHistory({ title: TITLES.map((title) => ({ title })), row: rows });
  assert.deepEqual(h.map((s) => hhmm(s.ts)), ['00:00', '00:05', '00:10', '00:15']);
  assert.equal(analyzeDay(h, settings(), '2026-12-25').loadKwh, 0.2);
});

test('1. even unsorted samples never give negative energy or time', () => {
  const rnd = lcg(7), day = sunny('2026-12-25');
  for (let k = day.length - 1; k > 0; k--) { const j = rnd.int(0, k); [day[k], day[j]] = [day[j], day[k]]; }
  const r = analyzeDay(day.map((s, k) => ({ ...s, onBattery: k % 3 !== 0 })), settings(), '2026-12-25');
  clean(r); clean(dayDetail(day, settings(), '2026-12-25'));
});

test('1. a day whose only reading is at 23:55', () => {
  const day = [mk(n('2026-12-25 23:55:00'), 0, 400, 50, false, { gridV: 0 })];
  const r = analyzeDay(day, settings(), '2026-12-25');
  assert.deepEqual([r.gridSpans[0].start, r.gridSpans[0].end, r.gridSpans[0].minutes], ['23:55', '00:00', 5]);
  assert.deepEqual([r.hourly[23].samples, r.hourly[0].samples], [1, 0]);
  clean(r);
});

test('1. readings every 30 seconds: a day on WAPDA has at most 1440 minutes', () => {
  const day = every('2026-12-25 00:00:00', 30, 2880, () => [0, 1000, 50, false]);
  const r = analyzeDay(day, settings(), '2026-12-25');
  assert.ok(Math.abs(r.loadKwh - 24) <= 0.1, `1 kW for a day is 24 kWh, got ${r.loadKwh}`);
  assert.ok(r.gridMinutes <= 1440, `${r.gridMinutes} minutes on WAPDA in one day ("${r.insights[0].text}")`);
});

test('1. an hour holds at most sixty minutes on WAPDA, also when the logger drops out after it', () => {
  // Ordinary five-minute readings, on WAPDA from 07:00; the logger misses everything between 07:55 and 09:00.
  const day = [...series('2026-12-25', 7, 8, () => [0, 1000, 30, false]), ...series('2026-12-25', 9, 10, () => [0, 1000, 30, false])];
  const d = dayDetail(day, settings(), '2026-12-25');
  assert.deepEqual([d.hours[7].samples, d.hours[8].samples], [12, 0]);
  assert.ok(d.hours[7].wapdaMin <= 60, `the hour from 7 to 8 shows WAPDA for ${d.hours[7].wapdaMin} minutes`);
});

test('1. readings every 30 seconds: hours, spans and loads stay sane', () => {
  const day = every('2026-12-25 00:00:00', 30, 2880, (k) => [0, k >= 1200 && k < 1320 ? 2500 : 500, 50, k < 600]);
  const r = analyzeDay(day, settings(), '2026-12-25'), d = dayDetail(day, settings(), '2026-12-25');
  assert.ok(r.hourly.slice(0, 23).every((h) => h.gridMinutes <= 60 && h.samples === 120));
  assert.equal(r.gridSpans.length, 1);
  assert.ok(Math.abs(r.gridSpans[0].minutes - (2880 - 600) / 2) <= 5);
  assert.ok(d.loads.every((e) => e.minutes > 0 && e.kwh > 0 && e.onGridPct >= 0 && e.onGridPct <= 100));
});

test('1. readings only every 30 minutes: a steady 1 kW is still 24 kWh a day', () => {
  const day = every('2026-12-25 00:00:00', 1800, 48, () => [0, 1000, 50, false]);
  const r = analyzeDay(day, settings(), '2026-12-25');
  clean(r);
  assert.ok(Math.abs(r.loadKwh - 24) <= 1, `1 kW all day read every 30 minutes came to ${r.loadKwh} kWh and ${r.gridMinutes} minutes on WAPDA`);
});

test('1. readings every 10 and every 15 minutes lose nothing', () => {
  for (const step of [600, 900]) {
    const r = analyzeDay(every('2026-12-25 00:00:00', step, 86400 / step, () => [0, 1000, 50, false]), settings(), '2026-12-25');
    assert.ok(Math.abs(r.loadKwh - 24) <= 0.3 && r.gridMinutes <= 1440 && r.gridSpans.length === 1, `step ${step}: ${r.loadKwh} kWh, ${r.gridMinutes} min`);
  }
});

test('1. the same day analysed twice gives the same answer and leaves its input alone', () => {
  const day = sunny('2026-12-25').map((s, k) => ({ ...s, onBattery: k < 200 })), before = JSON.stringify(day);
  day.forEach((s) => Object.freeze(s)); Object.freeze(day);
  assert.deepEqual(analyzeDay(day, settings(), '2026-12-25'), analyzeDay(day, settings(), '2026-12-25'));
  assert.deepEqual(dayDetail(day, settings(), '2026-12-25'), dayDetail(day, settings(), '2026-12-25'));
  assert.equal(JSON.stringify(day), before);
});

// ── 2. Extreme or bad values ────────────────────────────────────────
const MODEL = (o: Record<string, string | [string, string]>) => reading({ Timestamp: '2026-06-15 12:00:00', Model: 'Battery Mode', 'PV1 Charging Power': '1500', 'AC Output Active Power': '600', 'Grid Voltage': '230', 'Battery Capacity': '80', 'Battery Voltage': '26.4', ...o }).sample;

test('2. negative watts are never passed on', () => {
  const s = MODEL({ 'PV1 Charging Power': '-40', 'AC Output Active Power': '-15', 'Battery Charging Current': '-3', 'Battery Discharge Current': '-2' })!;
  assert.deepEqual([s.pvW, s.loadW, s.chargeW, s.dischargeW], [0, 0, 0, 0]);
  clean(s); clean(flowOf(s));
});

test('2. empty, dashed and garbled readings do not become NaN', () => {
  for (const junk of ['', ' ', '-', '--', 'NaN', 'null', 'undefined', 'N/A', '1e999', '0x', '∞', '12..5']) {
    const s = MODEL({ 'PV1 Charging Power': junk, 'Battery Capacity': junk, 'Grid Voltage': junk, 'Battery Voltage': junk });
    assert.ok(s, `"${junk}" still leaves the house reading`);
    clean(s, `"${junk}"`); clean(flowOf(s!));
    assert.equal(s!.pvW, 0);
    assert.equal(s!.battPct, null, `"${junk}" is no battery level`);
  }
  assert.equal(reading({ Timestamp: '2026-06-15 12:00:00', 'Battery Capacity': '', 'AC Output Active Power': '', 'PV1 Charging Power': '' }).sample, null, 'nothing readable at all');
  assert.equal(reading({}).sample, null);
  assert.equal(reading({ Timestamp: 'yesterday-ish', 'AC Output Active Power': '300', 'Battery Capacity': '50' }, null as never).sample, null, 'no time at all');
});

test('2. battery level 0 and 100 are kept; 101, 538 and -1 are not believed', () => {
  assert.equal(MODEL({ 'Battery Capacity': '0' })!.battPct, 0);
  assert.equal(MODEL({ 'Battery Capacity': '100' })!.battPct, 100);
  for (const v of ['101', '538', '-1', '1e3']) {
    const s = MODEL({ 'Battery Capacity': v })!;
    assert.ok(s.battPct === null || (s.battPct >= 0 && s.battPct <= 100), `${v} became ${s.battPct}`);
    assert.equal(s.battEst, true, 'it falls back to the voltage and says so');
  }
});

test('2. kilowatt units are turned into watts', () => {
  const s = MODEL({ 'PV1 Charging Power': ['3.2', 'kW'], 'AC Output Active Power': ['1.25', 'KW'], 'Battery Charging Power': ['0.8', 'kw'], 'Battery Discharge Power': ['0', 'kW'] })!;
  assert.deepEqual([s.pvW, s.loadW, s.chargeW, s.dischargeW], [3200, 1250, 800, 0]);
});

test('2. a garbled load percent (the loggers send such things) does not raise an overload alarm', () => {
  for (const garbled of ['538', '-17']) {
    const s = MODEL({ 'AC Output Active Power': '300', 'Output Load Percent': garbled })!;
    const p = composePlan({ ...base, settings: settings({ inverterKw: 5 }), now: s.ts + 60, today: [s] });
    const alarm = evaluateAlerts(p, s.ts + 60).find((c) => c.key === 'overload');
    assert.equal(alarm, undefined, `300 W on a 5 kW inverter: "${alarm?.title}. ${alarm?.text}"`);
    assert.doesNotMatch(words(p), BAD_TEXT);
    assert.ok(!p.actions.some((a) => /heavy/.test(a.title)), JSON.stringify(p.actions));
  }
});

test('2. a value written with a thousands comma or a space is never NaN (it is read as missing)', () => {
  for (const v of ['1,250', '1 250', '1.250,5']) {
    const s = MODEL({ 'PV1 Charging Power': v })!;
    clean(s);
    assert.ok(s.pvW === 0 || s.pvW === 1250 || s.pvW === 1250.5, `${v} became ${s.pvW}`);
  }
});

test('2. a house that uses nothing all day', () => {
  const day = series('2026-12-25', 0, 24, (h) => [h >= 8 && h < 17 ? 2000 : 0, 0, 100, true]);
  const r = analyzeDay(day, settings(), '2026-12-25');
  assert.deepEqual([r.loadKwh, r.gridKwhEst, r.selfSufficiencyPct], [0, 0, 100]);
  clean(r);
  const p = composePlan({ ...base, settings: settings({ tariffPerKwh: 50 }), now: n('2026-12-26 00:00:00'), today: [], yesterday: day, forecast: fcFor('2026-12-25', '2026-12-26', '2026-12-27'), location: LAHORE });
  clean(p); assert.doesNotMatch(words(p), BAD_TEXT);
  assert.ok(p.forecast.hours.every((h) => h.gridW === 0), 'no load needs no WAPDA');
});

test('2. the battery level unknown all day', () => {
  const day = series('2026-12-25', 0, 14, (h) => [h >= 8 ? 2000 : 0, 500, 0, h >= 6]).map((s) => ({ ...s, battPct: null }));
  const r = analyzeDay(day, settings(), '2026-12-25');
  assert.deepEqual([r.batteryMinPct, r.batteryMaxPct], [null, null]);
  clean(r);
  const p = composePlan({ ...base, settings: settings(), now: n('2026-12-25 14:02:00'), today: day, forecast: fcFor('2026-12-25', '2026-12-26'), location: LAHORE });
  clean(p); assert.doesNotMatch(words(p), BAD_TEXT);
});

test('2. panels reported far above their size, and absurd loads', () => {
  const day = series('2026-12-25', 0, 24, (h) => [h >= 8 && h < 17 ? 50_000 : 0, h === 12 ? 1e7 : 400, 90, true]);
  const s = settings(), fc = fcFor('2026-12-24', '2026-12-25', '2026-12-26', '2026-12-27');
  const c = calibrate([day], fc, s, n('2026-12-26 00:00:00'));
  assert.ok(c >= 0.3 && c <= 1.6, `calibration ${c}`);
  const p = composePlan({ ...base, settings: s, now: n('2026-12-26 00:02:00'), today: [], yesterday: day, forecast: fc, location: LAHORE });
  clean(p); assert.doesNotMatch(words(p), BAD_TEXT);
  assert.ok(p.calibration >= 0.3 && p.calibration <= 1.6);
});

test('2. the inverter counters: units, junk and very large lifetime figures', () => {
  const E = (name: string, text: string, unit: string) => ({ name, text, unit });
  assert.deepEqual(countersOf([E('pvenergytoday', '12345', 'Wh'), E('pvenergytotal', '12.5', 'MWh'), E('pvenergymonth', '310.44', 'kWh'), E('pvenergyyear', '4000', 'kWh')]), { todayKwh: 12.35, monthKwh: 310.4, yearKwh: 4000, totalKwh: 12500 });
  assert.deepEqual(countersOf([E('pvenergytoday', '-3', 'kWh'), E('pvenergytotal', 'NaN', 'kWh'), E('pvenergymonth', '-', 'kWh'), E('pvenergyyear', '1,200', 'kWh')]), { todayKwh: null, monthKwh: null, yearKwh: null, totalKwh: null });
  // A lifetime figure labelled kWh that is really Wh.
  assert.equal(countersOf([E('pvenergytotal', '30012345', 'kWh')]).totalKwh, 30012);
  assert.equal(countersOf([E('pvenergytotal', '2000000', 'kWh'), E('pvenergyyear', '1500', 'kWh')]).totalKwh, 2000);
  assert.equal(countersOf([E('pvenergytotal', String(Number.MAX_SAFE_INTEGER), 'kWh')]).totalKwh! > 0, true);
  clean(countersOf([E('pvenergytotal', '1e308', 'kWh'), E('pvenergytoday', '1e308', 'kWh')]));
});

test('2. a counter the inverter leaves empty is no count, not a count of zero', () => {
  // The portal sends null or an empty text for a reading it does not have at that moment.
  const made = reading({ Timestamp: '2026-06-15 12:00:00', 'AC Output Active Power': '300', 'Battery Capacity': '80', 'PV energy today': ['', 'kWh'], 'PV energy total': [null as never, 'kWh'], 'PV energy year': [' ', 'kWh'] }).made;
  assert.deepEqual(made, { todayKwh: null, monthKwh: null, yearKwh: null, totalKwh: null });
});

test('2. the lifetime count does not shrink a thousand times on New Year\'s Day', () => {
  const E = (name: string, text: string) => ({ name, text, unit: 'kWh' });
  const dec31 = countersOf([E('pvenergytoday', '14.2'), E('pvenergyyear', '7010.4'), E('pvenergytotal', '30000.0')]);
  const jan1 = countersOf([E('pvenergytoday', '12.3'), E('pvenergyyear', '12.3'), E('pvenergytotal', '30012.3')]);
  assert.equal(dec31.totalKwh, 30000);
  assert.ok(jan1.totalKwh! >= dec31.totalKwh!, `a system four years old showed ${dec31.totalKwh} kWh on 31 December and ${jan1.totalKwh} kWh on 1 January`);
});

// ── 3. Kinds of system ──────────────────────────────────────────────
test('3. an inverter without a battery: only the panels are known', () => {
  const live = reading({ Timestamp: '2026-06-15 12:00:00', 'PV1 Input Power': '1800', 'PV2 Input Power': '1700', 'AC Active Power': '3400', 'Grid Voltage': '231' });
  const s = live.sample!;
  assert.deepEqual([s.pvOnly, s.pvW, s.loadW, s.battPct, s.onBattery, s.strings], [true, 3400, 3400, null, true, [1800, 1700]]);
  assert.deepEqual(live.shape, { battery: false, strings: 2, phases: 1, canExport: true });
  assert.deepEqual(flowOf(s), { sunToHouse: 3400, sunToBattery: 0, batteryToHouse: 0, wapdaToHouse: 0, wapdaToBattery: 0, unused: 0, sunToWapda: 0 });
  const day = every('2026-06-15 00:00:00', 300, 145, (k) => ({ ...s, ts: n('2026-06-15 00:00:00') + k * 300, pvW: k > 70 ? 3400 : 0, loadW: k > 70 ? 3400 : 0 }));
  const p = composePlan({ ...base, settings: settings({ batteryKwh: 0, tariffPerKwh: 40 }), now: n('2026-06-15 12:02:00'), today: day, live: s, shape: live.shape, forecast: fcFor('2026-06-15', '2026-06-16'), location: LAHORE });
  clean(p); assert.doesNotMatch(words(p), BAD_TEXT);
  assert.deepEqual(p.needsSetup, [], 'no battery size is asked of a system without a battery');
  assert.equal(p.hero.title, 'The panels are giving 3.4 kW');
  assert.deepEqual([p.bigLoads.today, p.today.gridMinutes, p.forecast.hours.length], [[], 0, 36]);
  assert.ok(p.forecast.hours.every((h) => h.gridW === 0 && h.socPct === 0 && h.loadW === h.pvW) && p.forecast.hours.some((h) => h.pvW > 500), 'the hours ahead are what the panels should make, with no battery and no WAPDA in them');
  assert.doesNotMatch(words(p), /battery (is|lasts|reaches|has)/i, 'nothing is said about a battery that is not there');
});

test('3. a battery that reports volts but no level: an estimate inside 0..100 for 12, 24 and 48 V banks', () => {
  for (const v of ['9.1', '10.5', '11.6', '12.4', '13.3', '15.9', '18.0', '23.2', '25.6', '29.0', '35.9', '36.0', '46.4', '51.2', '58.4', '70']) {
    const s = reading({ Timestamp: '2026-06-15 12:00:00', 'AC Output Active Power': '300', 'PV1 Charging Power': '0', 'Battery Voltage': v, 'Battery Discharge Current': '12', 'Battery Charging Current': '0' }).sample!;
    assert.ok(s.battPct !== null && s.battPct >= 0 && s.battPct <= 100 && Number.isInteger(s.battPct), `${v} V read as ${s.battPct}%`);
    assert.equal(s.battEst, true);
  }
  const flat = reading({ Timestamp: '2026-06-15 12:00:00', 'AC Output Active Power': '300', 'Battery Voltage': '0' }).sample!;
  assert.equal(flat.battPct, null, 'no voltage says nothing');
  // A 24 V bank at rest: 25.6 V is nearly full, 23.2 V is empty.
  const pct = (v: string) => reading({ Timestamp: '2026-06-15 12:00:00', 'AC Output Active Power': '300', 'Battery Voltage': v }).sample!.battPct!;
  assert.ok(pct('25.6') > pct('24.4') && pct('24.4') > pct('23.2'));
});

test('3. three phases and two strings are added up', () => {
  const live = reading({ Timestamp: '2026-06-15 12:00:00', 'PV1 Input Power': ['2.0', 'kW'], 'PV2 Input Power': ['1.5', 'kW'], 'L1 Active Power': '700', 'L2 Active Power': '800', 'L3 Active Power': '900', 'Battery SOC': '64', 'Battery Power': '-300', 'Grid R Voltage': '229', 'Grid T Voltage': '231' });
  const s = live.sample!;
  assert.deepEqual([s.pvW, s.loadW, s.phases, s.strings, s.battPct, s.dischargeW, s.chargeW], [3500, 2400, [700, 800, 900], [2000, 1500], 64, 300, 0]);
  assert.deepEqual([live.shape?.phases, live.shape?.strings, live.shape?.battery], [3, 2, true]);
  const f = flowOf(s);
  assert.equal(f.sunToHouse + f.batteryToHouse + f.wapdaToHouse, s.loadW);
  clean(f);
});

test('3. selling spare power: what goes back is never more than the sun has to spare', () => {
  const s = reading({ Timestamp: '2026-06-15 12:00:00', 'PV1 Input Power': '4000', 'Load Power': '900', 'Battery SOC': '100', 'Battery Power': '0', 'Grid Power': '-3000', 'Grid Voltage': '232' }).sample!;
  assert.deepEqual([s.exportW, s.gridW, s.onBattery], [3000, 0, true]);
  const f = flowOf(s);
  assert.deepEqual([f.sunToHouse, f.sunToWapda, f.wapdaToHouse], [900, 3000, 0]);
  assert.ok(f.sunToHouse + f.sunToBattery + f.sunToWapda + f.unused <= s.pvW);
  // A figure that cannot be true (selling more than everything the house has) is dropped.
  const odd = reading({ Timestamp: '2026-06-15 12:00:00', 'PV1 Input Power': '500', 'Load Power': '900', 'Battery SOC': '50', 'Battery Power': '0', 'Grid Power': '-9000' }).sample!;
  assert.equal(odd.exportW, undefined);
  const p = composePlan({ ...base, settings: settings(), now: n('2026-06-15 12:02:00'), today: every('2026-06-15 06:00:00', 300, 73, (k) => ({ ...s, ts: n('2026-06-15 06:00:00') + k * 300 })) });
  assert.match(p.hero.body, /3\.0 kW, is going to WAPDA/);
  assert.ok(p.review.some((r) => /sent 18\.\d kWh back/.test(r.title)), JSON.stringify(p.review));
  clean(p);
});

test('3. grid power with a sign: taking is WAPDA, a trickle is not', () => {
  const at = (grid: string, load = '1000') => reading({ Timestamp: '2026-06-15 21:00:00', 'PV1 Input Power': '0', 'Load Power': load, 'Battery SOC': '60', 'Battery Power': '-200', 'Grid Power': grid, 'Grid Voltage': '230' }).sample!;
  assert.deepEqual([at('800').gridW, at('800').onBattery], [800, false]);
  assert.deepEqual([at('20').gridW, at('20').onBattery], [0, true]);
  assert.deepEqual([at(['0.8', 'kW'] as never).gridW], [800]);
  const charging = at('2000', '500'), f = flowOf(charging);
  assert.deepEqual([f.wapdaToHouse, f.wapdaToBattery], [500, 1500]);
  // With no WAPDA at the terminals a grid figure is noise.
  const out = reading({ Timestamp: '2026-06-15 21:00:00', 'Load Power': '1000', 'Battery SOC': '60', 'Battery Power': '-1000', 'Grid Power': '700', 'Grid Voltage': '0' }).sample!;
  assert.deepEqual([out.onBattery, out.gridW], [true, 0]);
});

test('3. WAPDA charging the battery at night is counted as WAPDA, on both kinds of inverter', () => {
  const line = reading({ Timestamp: '2026-06-15 02:00:00', Model: 'Line Mode', 'PV1 Charging Power': '0', 'AC Output Active Power': '300', 'Grid Voltage': '228', 'Battery Capacity': '40', 'Battery Voltage': '25.0', 'Battery Charging Current': '40', 'Battery Discharge Current': '0' }).sample!;
  assert.deepEqual([line.onBattery, line.chargeW], [false, 1000]);
  assert.deepEqual([flowOf(line).wapdaToHouse, flowOf(line).wapdaToBattery], [300, 1000]);
  const day = every('2026-06-15 00:00:00', 300, 12, (k) => ({ ...line, ts: n('2026-06-15 00:00:00') + k * 300 }));
  const d = dayDetail(day, settings({ tariffPerKwh: 50 }), '2026-06-15');
  assert.deepEqual([d.loadKwh, d.gridKwh, d.gridRs, d.flow.wapdaToBattery, d.selfSufficiencyPct], [0.3, 1.3, 65, 1, 0]);
  clean(d);
});

test('3. no mode field: WAPDA is worked out from the balance, and small gaps are not WAPDA', () => {
  const at = (pv: number, load: number, chargeA: number, disA: number, gridV = 230) => reading({ Timestamp: '2026-06-15 12:00:00', 'Machine type': 'Off Grid Tie', 'PV1 Input Power': String(pv), 'AC output active power': String(load), 'Battery Voltage': '50', 'Battery Capacity': '70', 'Battery Charging Current': String(chargeA), 'Battery Discharging Current': String(disA), 'Grid voltage': String(gridV) }).sample!;
  assert.deepEqual([at(0, 1000, 0, 0).gridW, at(0, 1000, 0, 0).onBattery], [1000, false]);
  assert.deepEqual([at(0, 1000, 0, 20).gridW, at(0, 1000, 0, 20).onBattery], [0, true]);
  assert.deepEqual([at(950, 1000, 0, 0).gridW], [0], '50 W is rounding');
  assert.deepEqual([at(0, 1000, 0, 0, 0).gridW, at(0, 1000, 0, 0, 0).onBattery], [0, true], 'no WAPDA to take from');
  for (const s of [at(0, 1000, 0, 0), at(3000, 500, 30, 0), at(500, 2000, 0, 10), at(0, 0, 0, 0)]) {
    const f = flowOf(s);
    assert.equal(f.sunToHouse + f.batteryToHouse + f.wapdaToHouse, s.loadW);
    clean(f);
  }
});

// ── 4. Time ─────────────────────────────────────────────────────────
test('4. a stretch on WAPDA is followed back over midnight', () => {
  const yest = series('2026-12-24', 0, 24, (h) => [0, 400, 60, h < 21]), today = series('2026-12-25', 0, 3, () => [0, 400, 60, false]);
  const s = settings(), span = wapdaSince(analyzeDay(today, s, '2026-12-25'), analyzeDay(yest, s, '2026-12-24'))!;
  assert.deepEqual([span.start, span.yesterday, span.minutes, span.allDay], ['21:00', true, 360, false]);
  const p = composePlan({ ...base, settings: s, now: n('2026-12-25 03:01:00'), today, yesterday: yest });
  assert.equal(p.hero.title, 'On WAPDA since yesterday, 9 pm');
  const c = evaluateAlerts(p, n('2026-12-25 03:01:00')).find((x) => x.key.startsWith('wapda-now'))!;
  assert.match(c.text, /On WAPDA for 6 hours/);
  // A stretch that ended yesterday evening is not carried into today.
  const fresh = wapdaSince(analyzeDay(today, s, '2026-12-25'), analyzeDay(series('2026-12-24', 0, 24, (h) => [0, 400, 60, h !== 20]), s, '2026-12-24'))!;
  assert.deepEqual([fresh.start, fresh.yesterday], ['00:00', undefined]);
});

test('4. just after midnight, before the first reading of the new day, the app still knows since when it is on WAPDA', () => {
  const yest = series('2026-12-24', 0, 24, (h) => [0, 400, 85, h < 21]), s = settings();
  const before = composePlan({ ...base, settings: s, now: n('2026-12-24 23:58:00'), today: yest });
  const after = composePlan({ ...base, settings: s, now: n('2026-12-25 00:02:00'), today: [], yesterday: yest });
  assert.equal(before.hero.title, 'On WAPDA since 9 pm');
  assert.match(before.hero.body, /still has 85%/);
  assert.equal(after.latest?.ageMin, 7);
  assert.match(after.hero.title, /since yesterday, 9 pm/, `four minutes later the headline is "${after.hero.title}: ${after.hero.body}"`);
});

test('4. month and year ends: the days of the week are seven days in a row', () => {
  for (const now of ['2027-01-01 00:02:00', '2026-12-31 23:59:59', '2027-03-01 08:00:00', '2028-02-29 12:00:00', '2028-03-01 00:00:00', '2026-11-01 00:00:00']) {
    const t = n(now), today = dateStr(t);
    const p = composePlan({ ...base, settings: settings({ tariffPerKwh: 30 }), now: t, today: sunny(today, 0), yesterday: sunny(addDays(today, -1)), dayBefore: sunny(addDays(today, -2)), older: [3, 4, 5, 6].map((k) => sunny(addDays(today, -k))), forecast: [-2, -1, 0, 1, 2].flatMap((k) => clearDay(addDays(today, k))), location: LAHORE });
    assert.deepEqual(p.week.map((d) => d.date), [6, 5, 4, 3, 2, 1, 0].map((k) => addDays(today, -k)), now);
    assert.equal(p.yesterday.date, addDays(today, -1));
    assert.equal(new Set(p.forecast.hours.map((h) => h.time)).size, 36);
    assert.ok(p.forecast.hours.every((h) => parseNaive(`${h.time}:00`) !== null));
    clean(p, now); assert.doesNotMatch(words(p), BAD_TEXT);
  }
  assert.deepEqual([addDays('2026-12-31', 1), addDays('2027-02-28', 1), addDays('2028-02-28', 1), addDays('2028-03-01', -1)], ['2027-01-01', '2027-03-01', '2028-02-29', '2028-02-29']);
  assert.equal(composePlan({ ...base, settings: settings(), now: n('2027-01-01 00:02:00'), today: [], yesterday: sunny('2026-12-31') }).latest?.ts, '2026-12-31 23:55:00');
});

test('4. the hour of sunrise and of sunset: the forecast for a part hour stays inside its bounds', () => {
  const s = settings(), fc = fcFor('2026-12-25', '2026-12-26'), profile = new Array(24).fill(600);
  for (const now of ['2026-12-25 06:59:59', '2026-12-25 07:00:00', '2026-12-25 07:59:59', '2026-12-25 16:59:59', '2026-12-25 17:00:01', '2026-12-25 23:59:59']) {
    const sim = simulate(n(now), 50, fc, profile, 1, s, 36);
    clean(sim, now);
    assert.ok(sim.every((h) => h.socPct >= 20 && h.socPct <= 100 && h.gridW <= h.loadW + 1 && h.spareW <= h.pvW + 1), now);
    assert.equal(sim[0].time, `${now.slice(0, 13)}:00`);
  }
});

test('4. the sun is up at noon and down at midnight wherever the house is', () => {
  const places: Array<[string, number, number, number]> = [['Lahore', 31.5, 74.3, 5], ['London', 51.5, -0.1, 0], ['Los Angeles', 34, -118.2, -8], ['Kathmandu', 27.7, 85.3, 5.75], ['Sydney', -33.9, 151.2, 10], ['Quito', -0.2, -78.5, -5]];
  for (const [name, lat, lon, off] of places) for (const date of ['2026-03-20', '2026-06-21', '2026-12-21', '2028-02-29', '2026-12-31', '2027-01-01']) {
    const noon = sunAlt({ lat, lon }, off, n(`${date} 12:00:00`)), night = sunAlt({ lat, lon }, off, n(`${date} 00:00:00`));
    assert.ok(Number.isFinite(noon) && Number.isFinite(night) && Math.abs(noon) <= 90 && Math.abs(night) <= 90);
    assert.ok(noon > 10 && night < -10, `${name} ${date}: noon ${noon.toFixed(1)}, midnight ${night.toFixed(1)}`);
  }
  // The same moment of the sun's day, whatever the clock's offset says, as long as offset and longitude agree.
  assert.ok(Math.abs(sunAlt({ lat: 30, lon: 75 }, 5, n('2026-06-21 12:00:00')) - sunAlt({ lat: 30, lon: 86.25 }, 5.75, n('2026-06-21 12:00:00'))) < 0.01);
});

test('4. a plan for houses at +5, 0, -8 and +5:45 from universal time', () => {
  for (const [offsetH, lat, lon] of [[5, 31.5, 74.3], [0, 51.5, -0.1], [-8, 34, -118.2], [5.75, 27.7, 85.3]]) {
    const today = sunny('2026-12-25', 14);
    const p = composePlan({ ...base, settings: settings(), now: n('2026-12-25 14:02:00'), today, yesterday: sunny('2026-12-24'), forecast: fcFor('2026-12-24', '2026-12-25', '2026-12-26'), location: { lat, lon, label: 'x' }, offsetH });
    clean(p, `offset ${offsetH}`);
    const alt = (h: number) => p.days[p.days.length - 1].hours[h].alt!;
    assert.ok(alt(12) > 0 && alt(0) < 0 && alt(23) < 0, `offset ${offsetH}: noon ${alt(12)}, midnight ${alt(0)}`);
    assert.ok(p.forecast.hours.every((h) => typeof h.alt === 'number' && Math.abs(h.alt) <= 90));
  }
  // The clock of a named zone, including a quarter-hour one and a day when clocks go back.
  assert.equal(fmtFull(nowNaive(new Date(Date.UTC(2026, 11, 31, 19, 30)), 'Asia/Karachi')), '2027-01-01 00:30:00');
  assert.equal(fmtFull(nowNaive(new Date(Date.UTC(2026, 11, 31, 19, 30)), 'Asia/Kathmandu')), '2027-01-01 01:15:00');
  assert.equal(fmtFull(nowNaive(new Date(Date.UTC(2026, 10, 1, 9, 30)), 'America/Los_Angeles')), '2026-11-01 01:30:00');
});

test('4. a clock that jumps back an hour: the repeated hour is not counted twice and nothing goes negative', () => {
  // 01:00 to 02:00 comes twice. The portal's rows carry clock time only, so the second pass lands on the first.
  const TITLES = ['Timestamp', 'Model', 'PV1 Charging Power', 'AC Output Active Power', 'Grid Voltage', 'Battery Capacity'];
  const stamp = (k: number) => { const t = n('2026-11-01 00:00:00') + (k < 24 ? k : k - 12) * 300; return `${dateStr(t)} ${hhmm(t)}:00`; };
  const rows = Array.from({ length: 48 }, (_, k) => ({ field: [stamp(k), 'Line Mode', '0', '1200', '230', '50'] }));
  const h = parseHistory({ title: TITLES.map((title) => ({ title })), row: rows });
  const r = analyzeDay(h, settings(), '2026-11-01');
  assert.equal(h.length, 36);
  assert.ok(r.loadKwh <= 3.6 + 0.01 && r.gridMinutes <= 180, `${r.loadKwh} kWh in ${r.gridMinutes} min`);
  clean(r);
});

// ── 5. Forecast ─────────────────────────────────────────────────────
const NOW = n('2026-12-25 14:02:00');
test('5. no forecast, or sizes missing: no predictions at all', () => {
  const today = sunny('2026-12-25', 14);
  for (const s of [settings(), settings({ batteryKwh: 0 }), settings({ panelKw: 0 }), settings({ panelKw: 0, batteryKwh: 0, inverterKw: 0 })]) {
    const p = composePlan({ ...base, settings: s, now: NOW, today, forecast: s.panelKw && s.batteryKwh ? null : fcFor('2026-12-25', '2026-12-26') });
    assert.deepEqual([p.forecast.hours, p.forecast.windows, p.forecast.outlook, p.assessment.firstGridHour, p.calibration, p.learnedFrom], [[], [], [], null, 1, 0]);
    clean(p); assert.doesNotMatch(words(p), BAD_TEXT);
    assert.equal(p.hero.title, 'Running without WAPDA');
  }
  assert.deepEqual(simulate(NOW, 50, fcFor('2026-12-25'), new Array(24).fill(500), 1, settings({ batteryKwh: 0 }), 36), []);
});

test('5. a forecast with holes and missing fields is read without NaN', () => {
  const body = { hourly: { time: ['2026-12-25T00:00', '2026-12-25T01:00', 'garbage', '2026-12-25T03:00', null], shortwave_radiation: [null, 'x', 5, -20], cloud_cover: [150, null], temperature_2m: [null, undefined, 3, 'cold'], weather_code: [null, 'x', 3], precipitation_probability: [null] } };
  const fc = parseOpenMeteo(body);
  assert.equal(fc.length, 3);
  clean(fc);
  assert.ok(fc.every((f) => f.radiationWm2 >= 0 && f.cloudPct >= 0 && f.cloudPct <= 100));
  for (const junk of [null, undefined, {}, { hourly: null }, { hourly: { time: 'x' } }, { hourly: { time: [] } }, 'text', 7]) assert.deepEqual(parseOpenMeteo(junk), []);
  assert.equal(weatherOf(fc, '2026-12-25'), null, 'three hours do not make a day');
  assert.equal(skyOf([]), '');
  const p = composePlan({ ...base, settings: settings(), now: n('2026-12-25 02:10:00'), today: sunny('2026-12-25', 2), forecast: fc, location: LAHORE });
  clean(p); assert.doesNotMatch(words(p), BAD_TEXT);
  assert.equal(p.forecast.hours.length, 36);
});

test('5. a forecast shorter than the hours looked ahead gives numbers, not NaN', () => {
  const fc = clearDay('2026-12-25').slice(0, 16), p = composePlan({ ...base, settings: settings(), now: NOW, today: sunny('2026-12-25', 14), forecast: fc, location: LAHORE });
  clean(p); assert.doesNotMatch(words(p), BAD_TEXT);
  assert.equal(p.forecast.hours.length, 36);
});

test('5. a week of no sun at all in the forecast', () => {
  const dark = fcFor('2026-12-24', '2026-12-25', '2026-12-26', '2026-12-27').map((f) => ({ ...f, radiationWm2: 0, cloudPct: 100 }));
  const p = composePlan({ ...base, settings: settings(), now: NOW, today: sunny('2026-12-25', 14).map((s) => ({ ...s, pvW: 0 })), yesterday: sunny('2026-12-24').map((s) => ({ ...s, pvW: 0 })), forecast: dark, location: LAHORE });
  clean(p); assert.doesNotMatch(words(p), BAD_TEXT);
  assert.deepEqual([p.forecast.outlook, p.forecast.windows, p.calibration, p.learnedFrom], [[], [], 1, 0]);
  assert.ok(p.forecast.hours.every((h) => h.pvW === 0 && h.spareW === 0));
  assert.ok(p.forecast.hours.some((h) => h.gridW > 0), 'a battery cannot last 36 hours of 450 W on 5 kWh');
  assert.deepEqual(learnYield([sunny('2026-12-24')], dark, NOW), { perHour: new Array(24).fill(null), overall: null, points: 0 });
  assert.equal(dayYield(sunny('2026-12-24'), dark), null);
  assert.deepEqual(dailyOutlook(dark, new Array(24).fill(500), 1, settings()), []);
});

test('5. the battery already below its floor is not drained further, and is not shown as negative', () => {
  const s = settings({ batteryFloorPct: 30 }), profile = new Array(24).fill(700), fc = fcFor('2026-12-25', '2026-12-26');
  const sim = simulate(n('2026-12-25 20:00:00'), 12, fc, profile, 1, s, 12);
  assert.ok(sim.every((h) => h.socPct === 12 && h.gridW === 700), JSON.stringify(sim.slice(0, 2)));
  assert.equal(trimToAvoidGrid(n('2026-12-25 20:00:00'), 12, fc, profile, 1, s, sim), null, 'nothing to cut that would avoid it');
  for (const soc of [-5, 0, 100, 101, 250]) { const v = simulate(n('2026-12-25 20:00:00'), soc, fc, profile, 1, s, 30); clean(v); assert.ok(v.every((h) => h.socPct >= 0 && h.socPct <= 100)); }
});

test('5. a floor of 0 uses the whole battery, a floor of 100 none of it', () => {
  const profile = new Array(24).fill(500), fc = fcFor('2026-12-25', '2026-12-26'), now = n('2026-12-25 18:00:00');
  const all = simulate(now, 100, fc, profile, 1, settings({ batteryFloorPct: 0 }), 12), none = simulate(now, 100, fc, profile, 1, settings({ batteryFloorPct: 100 }), 12);
  // 5 kWh at 92% gives 4.6 kWh: nine hours of 500 W and a bit.
  assert.deepEqual([all.findIndex((h) => h.gridW > 0), all[11].socPct], [9, 0]);
  assert.ok(none.every((h) => h.gridW === 500 && h.socPct === 100));
  assert.equal(sanitizeSettings({ batteryFloorPct: 100 }).batteryFloorPct, 90, 'the form does not allow a floor that leaves nothing');
  assert.equal(sanitizeSettings({ batteryFloorPct: -5 }).batteryFloorPct, 0);
});

test('5. settings from a form: junk becomes a default, never NaN', () => {
  for (const junk of [null, undefined, {}, { panelKw: 'abc', batteryKwh: NaN, inverterKw: Infinity, batteryFloorPct: '', performanceRatio: null, overloadPct: [], tariffPerKwh: {}, latitude: 'x', longitude: '', city: 5, device: '../etc' }, { latitude: 91, longitude: 10 }, { latitude: 10 }, { panelKw: -3, batteryKwh: 1e9, tariffPerKwh: 1e9 }]) {
    const s = sanitizeSettings(junk as never);
    clean(s);
    assert.ok(s.panelKw >= 0 && s.batteryKwh >= 0 && s.batteryKwh <= 10000 && s.tariffPerKwh >= 0 && s.tariffPerKwh <= 1000 && s.performanceRatio >= 0.3 && s.performanceRatio <= 1);
    assert.ok((s.latitude === null) === (s.longitude === null), 'half a position is no position');
  }
  assert.deepEqual(sanitizeSettings(sanitizeSettings({ panelKw: '5.5', city: '  Lahore ', latitude: '31.5', longitude: 74.3 })), sanitizeSettings({ panelKw: 5.5, city: 'Lahore', latitude: 31.5, longitude: 74.3 }));
});

test('5. a house that usually uses nothing: no WAPDA and no cut is suggested', () => {
  const zero = new Array(24).fill(0), fc = fcFor('2026-12-25', '2026-12-26'), s = settings();
  const sim = simulate(NOW, 20, fc, zero, 1, s, 36);
  assert.ok(sim.every((h) => h.gridW === 0 && h.loadW === 0));
  assert.equal(trimToAvoidGrid(NOW, 20, fc, zero, 1, s, sim), null);
  assert.ok(freeSolarWindows(sim).length >= 1);
  const a = assess(mk(NOW, 0, 0, 20, true), sim, s, zero, NOW, null);
  assert.equal(a.status, 'ok'); clean(a);
});

test('5. a battery the inverter holds back: WAPDA carries the house until it has charged up again', () => {
  const s = settings(), profile = new Array(24).fill(400), fc = fcFor('2026-12-25', '2026-12-26'), now = n('2026-12-25 05:00:00');
  const rule: ReturnRule = { returnPct: 90, locked: true };
  const sim = simulate(now, 40, fc, profile, 1, s, 30, rule), free = sim.findIndex((h) => h.gridW === 0);
  assert.ok(free > 0, 'it does come back');
  assert.ok(sim.slice(0, free).every((h) => h.gridW === 400), 'until then the whole house is on WAPDA');
  assert.ok(sim[free - 1].socPct >= 90, `it came back at ${sim[free - 1].socPct}%`);
  assert.ok(sim.every((h, k) => k === 0 || k >= free || h.socPct >= sim[k - 1].socPct), 'a held battery is not drained');
  assert.equal(trimToAvoidGrid(now, 40, fc, profile, 1, s, sim, rule), null, 'using less does not bring a held battery back');
  clean(sim);
  // With no sun to charge it, it stays held for as far as the forecast looks.
  assert.ok(simulate(now, 40, [], profile, 1, s, 30, rule).every((h) => h.gridW === 400 && h.socPct === 40));
  // The rule itself, from voltages: a return level is never below the floor plus ten.
  const days = [every('2026-12-24 00:00:00', 300, 288, (k) => mk(n('2026-12-24 00:00:00') + k * 300, 0, 300, 50 + Math.round(k / 8), true, { battV: 48 + k / 60, returnV: 52, leaveV: 46 }))];
  const v = voltageRule(s, days, { ...days[0][287], onBattery: false, battV: 49 });
  assert.ok(v.rule && v.rule.locked && v.rule.returnPct >= v.settings.batteryFloorPct + 10 && v.rule.returnPct <= 97, JSON.stringify(v.rule));
});

test('5. the simulation: same question, same answer; every hour inside its bounds (random)', () => {
  const rnd = lcg(20261225);
  for (let run = 0; run < 300; run++) {
    const s = settings({ panelKw: rnd.pick([0.5, 3, 5, 12, 1000]), batteryKwh: rnd.pick([0.1, 2.4, 4.8, 15, 10000]), batteryFloorPct: rnd.pick([0, 10, 20, 50, 90]), performanceRatio: rnd.pick([0.3, 0.75, 1]) });
    const profile = Array.from({ length: 24 }, () => rnd.pick([0, 80, 300, 900, 4000]));
    const fc = fcFor('2026-12-25', '2026-12-26').filter(() => rnd.next() > 0.1).map((f) => ({ ...f, radiationWm2: f.radiationWm2 * rnd.next() * 1.3 }));
    const now = n('2026-12-25 00:00:00') + rnd.int(0, 86399), soc = rnd.pick([0, 5, 20, 21, 50, 99.9, 100]), calib = rnd.pick([0.3, 1, 1.6]);
    const rule = rnd.next() < 0.3 ? { returnPct: rnd.pick([30, 60, 97, 100]), locked: rnd.next() < 0.5 } : null;
    const sim = simulate(now, soc, fc, profile, calib, s, 36, rule);
    assert.deepEqual(simulate(now, soc, fc, profile, calib, s, 36, rule), sim);
    assert.equal(sim.length, 36);
    const low = Math.min(soc, s.batteryFloorPct);
    for (const h of sim) {
      const where = `run ${run} ${h.time}: ${JSON.stringify(h)}`;
      assert.ok(Number.isFinite(h.socPct) && h.socPct >= low - 0.11 && h.socPct <= 100, where);
      assert.ok(h.gridW >= 0 && h.gridW <= h.loadW + 1, where);
      assert.ok(h.spareW >= 0 && h.spareW <= h.pvW + 1 && h.pvW >= 0, where);
      if (!rule) assert.ok(!(h.gridW > 0 && h.spareW > 0), `WAPDA and spare sun in the same hour: ${where}`);
    }
    const trim = trimToAvoidGrid(now, soc, fc, profile, calib, s, sim, rule);
    assert.ok(trim === null || (trim >= 0 && trim <= Math.max(...profile) + 1), `trim ${trim}`);
    clean(freeSolarWindows(sim));
  }
});

test('5. what the panels are learned to give stays within reason whatever the past looked like (random)', () => {
  const rnd = lcg(99);
  for (let run = 0; run < 60; run++) {
    const dates = ['2026-12-25', '2026-12-24', '2026-12-23', '2026-12-22'];
    const days = dates.map((d) => series(d, 0, 24, (h) => [h >= 7 && h < 17 ? rnd.pick([0, 5, 800, 3000, 60000]) : 0, 400, rnd.pick([20, 96, 100]), rnd.next() > 0.2]));
    const fc = dates.flatMap((d) => clearDay(d, rnd.pick([0.05, 0.4, 1])));
    const s = settings({ panelKw: rnd.pick([0.3, 5, 40]) }), now = n('2026-12-25 23:30:00');
    const l = learnYield(days, fc, now), c = calibrate(days, fc, s, now);
    clean(l); assert.ok(c >= 0.3 && c <= 1.6);
    assert.ok(l.perHour.every((v) => v === null || (v > 0.05 && v < 60)) && (l.overall === null || (l.overall > 0.05 && l.overall < 60)));
    const applied = applyLearned(fc, l, s);
    assert.ok(applied.every((f, k) => f.radiationWm2 >= 0 && f.radiationWm2 <= fc[k].radiationWm2 * 4 + 1e-9 && f.radiationWm2 >= fc[k].radiationWm2 * 0.15 - 1e-9));
    for (const d of days) { const y = dayYield(d, fc); assert.ok(y === null || (Number.isFinite(y) && y >= 0)); }
  }
});

test('5. panel health: too little history says nothing; equal days say no drop; a real drop is a percentage', () => {
  assert.deepEqual(panelHealth([]), { days: 0, recent: null, usual: null, dropPct: null });
  const steady = Array.from({ length: 20 }, (_, k) => [addDays('2026-12-01', k), 3.5] as [string, number]);
  assert.equal(panelHealth(steady).dropPct, 0);
  const dusty = steady.map(([d, v], k) => [d, k >= 17 ? v * 0.6 : v] as [string, number]);
  assert.equal(panelHealth(dusty).dropPct, 40);
  assert.equal(panelHealth([...dusty].reverse()).dropPct, 40, 'the order they are kept in does not matter');
  const rnd = lcg(5);
  for (let run = 0; run < 200; run++) {
    const v = Array.from({ length: rnd.int(0, 60) }, (_, k) => [addDays('2026-10-01', k), rnd.pick([0.001, 0.5, 3, 3.2, 9])] as [string, number]);
    const h = panelHealth(v); clean(h);
    assert.ok(h.dropPct === null || (h.dropPct >= 0 && h.dropPct <= 100), JSON.stringify(h));
  }
});

// ── 6. The whole plan, in every combination of what can be missing ──
test('6. every combination of missing live reading, days, sizes and place gives a clean plan', () => {
  const now = n('2026-12-25 14:02:00'), fc = [-3, -2, -1, 0, 1, 2].flatMap((k) => clearDay(addDays('2026-12-25', k)));
  const todayFull = sunny('2026-12-25', 14), yestFull = sunny('2026-12-24');
  const lives: Array<[string, Sample | null]> = [['no live', null], ['fresh live', { ...todayFull[todayFull.length - 1], ts: now - 60, loadW: 700 }], ['live from yesterday', { ...yestFull[100], ts: n('2026-12-24 09:10:00') }], ['live on WAPDA', { ...todayFull[0], ts: now - 120, onBattery: false, battPct: 22 }], ['live from tomorrow', { ...todayFull[0], ts: now + 86400 }]];
  let count = 0;
  for (const [liveName, live] of lives) for (const today of [todayFull, []]) for (const yesterday of [yestFull, []]) for (const sized of [true, false]) for (const placed of [true, false]) for (const tariff of [0, 45]) {
    const what = `${liveName}, today ${today.length}, yesterday ${yesterday.length}, sizes ${sized}, place ${placed}, tariff ${tariff}`;
    const inputs: PlanInputs = { ...base, settings: settings(sized ? { tariffPerKwh: tariff } : { panelKw: 0, batteryKwh: 0, inverterKw: 0, tariffPerKwh: tariff }), now, today, yesterday, live, forecast: placed ? fc : null, location: placed ? LAHORE : null, weatherError: placed ? null : 'The app does not know where your house is yet.' };
    const frozen = JSON.stringify(inputs), p = composePlan(inputs);
    assert.equal(JSON.stringify(inputs), frozen, `${what}: the inputs were changed`);
    clean(p, what);
    assert.doesNotMatch(words(p), BAD_TEXT, what);
    assert.deepEqual(JSON.parse(JSON.stringify(composePlan(inputs))), JSON.parse(JSON.stringify(p)), `${what}: asked twice, two answers`);
    assert.equal(p.week.length, 3); assert.equal(p.days.length, 3); // as many days as were handed in
    assert.equal((p.money === null), tariff === 0);
    assert.ok(p.latest === null || p.latest.ageMin >= 0, what);
    assert.ok(['free', 'wapda', 'stale', 'waiting'].includes(p.hero.state) && p.hero.title.length > 3 && p.hero.body.length > 3, what);
    if (!today.length && !yesterday.length && (!live || dateStr(live.ts) !== dateStr(now))) assert.equal(p.latest, null, what);
    clean(evaluateAlerts(p, now), what);
    count++;
  }
  assert.equal(count, 160);
});

test('6. the same, around midnight and with odd systems', () => {
  const systems: Array<[string, (s: Sample) => Sample]> = [
    ['plain', (s) => s], ['no level', (s) => ({ ...s, battPct: null })], ['level 0', (s) => ({ ...s, battPct: 0 })], ['level 100 on WAPDA', (s) => ({ ...s, battPct: 100, onBattery: false })],
    ['no grid voltage', (s) => ({ ...s, gridV: null })], ['load-shedding', (s) => ({ ...s, gridV: 0 })], ['selling', (s) => ({ ...s, gridW: 0, exportW: Math.max(0, s.pvW - s.loadW), chargeW: 0, dischargeW: 0 })],
    ['mixing with WAPDA', (s) => ({ ...s, gridW: 200, onBattery: false, chargeW: 0, dischargeW: 0 })], ['panels only', (s) => ({ ...s, pvOnly: true, loadW: s.pvW, battPct: null, gridW: 0 })],
    ['held back', (s) => ({ ...s, onBattery: false, battPct: 70, battV: 50.1, returnV: 52, leaveV: 46 })], ['overloaded', (s) => ({ ...s, loadW: 6000, loadPct: 120 })],
  ];
  for (const nowS of ['2026-12-25 00:00:00', '2026-12-25 00:02:00', '2026-12-25 00:07:30', '2026-12-25 12:00:00', '2026-12-25 23:59:59', '2027-01-01 00:01:00']) for (const [name, f] of systems) {
    const now = n(nowS), date = dateStr(now), secs = now - n(`${date} 00:00:00`);
    const today = sunny(date).filter((s) => s.ts <= now - 60).map(f), yesterday = sunny(addDays(date, -1)).map(f);
    const p = composePlan({ ...base, settings: settings({ tariffPerKwh: 45 }), now, today, yesterday, dayBefore: sunny(addDays(date, -2)).map(f), forecast: [-2, -1, 0, 1, 2].flatMap((k) => clearDay(addDays(date, k))), location: LAHORE, faults: [{ text: 'Battery low', at: `${addDays(date, -1)} 21:40:12`, open: false }] });
    const what = `${name} at ${nowS} (${secs}s into the day)`;
    clean(p, what); assert.doesNotMatch(words(p), BAD_TEXT, what);
    clean(evaluateAlerts(p, now), what);
    assert.ok(p.latest && p.latest.ageMin <= 6, what);
    const f0 = p.latest!.flow;
    assert.ok(Math.abs(f0.sunToHouse + f0.batteryToHouse + f0.wapdaToHouse - p.latest!.loadW) <= 1, `${what}: ${JSON.stringify(f0)} for a house using ${p.latest!.loadW} W`);
  }
});

test('6. the headline never speaks of a battery level it does not have', () => {
  const l = { ts: '2026-12-25 21:00:00', ageMin: 1, pvW: 0, loadW: 400, battPct: null, loadPct: null, onBattery: false, overLimit: false, flow: flowOf(mk(0, 0, 400, null, false)), gridW: 400, gridUp: true, gridV: 230, battV: null, chargeW: null, dischargeW: null, returnV: null, exportW: 0, pvOnly: false, battEst: false, strings: null, phases: null };
  const day = series('2026-12-25', 18, 21, () => [0, 400, 0, false]).map((s) => ({ ...s, battPct: null }));
  const hero = buildHero({ now: n('2026-12-25 21:01:00'), latest: l, today: analyzeDay(day, settings(), '2026-12-25'), yesterday: analyzeDay([], settings(), '2026-12-24'), hours: [], trimW: null });
  assert.equal(hero.state, 'wapda');
  assert.doesNotMatch(`${hero.title} ${hero.body}`, BAD_TEXT);
});

// ── 7. Alerts ───────────────────────────────────────────────────────
const cooldowns = (p: Plan, now: number) => new Map(evaluateAlerts(p, now).map((c) => [c.key, c.cooldownMin]));

test('7. the same plan checked a thousand times: cooldowns hold and nothing piles up', async () => {
  const day = [...series('2026-12-25', 0, 12, () => [0, 300, 90, true]), ...series('2026-12-25', 12, 13, () => [2500, 4600, 100, false])];
  const p = composePlan({ ...base, settings: settings(), now: n('2026-12-25 13:00:00'), today: day, forecast: fcFor('2026-12-25', '2026-12-26'), location: LAHORE, setup: { 'Battery bulk voltage': '56.4' }, faults: [{ text: 'Over temperature', at: '2026-12-25 12:40:00', open: true }] });
  const center = new AlertCenter(), t0 = n('2026-12-25 13:00:00'), lastAt = new Map<string, number>(), fired: AlertEvent[] = [];
  for (let k = 0; k < 1000; k++) {
    const now = t0 + k * 300, cd = cooldowns(p, now);
    for (const e of await center.process(p, now)) {
      const prev = lastAt.get(e.key);
      assert.ok(prev === undefined || now - prev >= (cd.get(e.key) ?? 0) * 60, `${e.key} fired again after ${(now - (prev ?? 0)) / 60} min`);
      lastAt.set(e.key, now); fired.push(e);
    }
  }
  assert.ok(fired.some((e) => e.key === 'overload') && fired.some((e) => e.key.startsWith('fault:')));
  assert.equal(fired.filter((e) => e.key.startsWith('fault:')).length, 1, 'one fault, one notice');
  assert.equal(new Set(fired.map((e) => e.id)).size, fired.length, 'every notice has its own id');
  const state = center.export();
  assert.ok(state.events.length <= 50 && Object.keys(state.last).length <= 40 && JSON.stringify(state).length < 30_000, `${state.events.length} events, ${Object.keys(state.last).length} keys, ${JSON.stringify(state).length} bytes`);
  clean(state);
});

test('7. what is remembered survives being stored and read back', async () => {
  const p = composePlan({ ...base, settings: settings(), now: n('2026-12-25 12:00:00'), today: series('2026-12-25', 11, 12, () => [3000, 4500, 90, true]), setup: { 'Battery bulk voltage': '56.4' } });
  const a = new AlertCenter(), t0 = n('2026-12-25 12:00:00');
  assert.ok((await a.process(p, t0)).length >= 1);
  const stored = JSON.parse(JSON.stringify(a.export())), b = new AlertCenter();
  b.import(stored);
  assert.deepEqual(JSON.parse(JSON.stringify(b.export())), stored);
  assert.deepEqual(await b.process(p, t0 + 60), [], 'nothing is said a second time after a restart');
  assert.deepEqual(b.list().map((e) => e.key), a.list().map((e) => e.key));
  // A changed inverter setting is noticed across the restart, once.
  const changed = { ...p, watch: { ...p.watch, setup: { 'Battery bulk voltage': '58.0' } } };
  assert.deepEqual((await b.process(changed, t0 + 120)).map((e) => e.key), ['setup']);
  assert.deepEqual(await b.process(changed, t0 + 180), []);
  // Another inverter is chosen: its settings are not compared with the old one's.
  const other = { ...changed, settings: settings({ device: 'W2,1,1,SN2' }), watch: { ...p.watch, setup: { 'Battery bulk voltage': '28.2' }, yields: [['2026-12-24', 3.1]] as Array<[string, number]> } };
  assert.deepEqual((await b.process(other, t0 + 240)).filter((e) => e.key === 'setup'), []);
  assert.deepEqual(b.yields(), [['2026-12-24', 3.1]]);
  // Junk in storage does not break the next check.
  for (const junk of [undefined, {}, { events: 'x', last: null, perf: { bad: 1, '2026-12-01': 'x' }, setup: 5 }] as never[]) { const c = new AlertCenter(); c.import(junk); clean(await c.process(p, t0)); }
});

test('7. a clock that jumps backwards does not make everything fire again', async () => {
  const p = composePlan({ ...base, settings: settings(), now: n('2026-11-01 01:50:00'), today: series('2026-11-01', 0, 2, () => [0, 4500, 90, true]) });
  const c = new AlertCenter(), t = n('2026-11-01 01:50:00');
  assert.ok((await c.process(p, t)).some((e) => e.key === 'overload'));
  assert.deepEqual(await c.process(p, t - 3000), [], 'the clock went back an hour: the cooldown still holds');
  assert.ok((await c.process(p, t + 31 * 60)).some((e) => e.key === 'overload'), 'and it ends when it should');
});

test('7. ten days of a simulated house, checked every fifteen minutes: quiet enough, and bounded', async () => {
  const start = n('2026-12-10 00:00:00'), world = new MockWorld(() => start), center = new AlertCenter(), s = settings({ batteryKwh: 4.8, tariffPerKwh: 45 });
  const TITLES = ['Timestamp', 'Model', 'PV1 Charging Power', 'AC Output Active Power', 'Grid Voltage', 'Battery Capacity'];
  const dayOf = (date: string, upTo = Infinity) => parseHistory({ title: TITLES.map((title) => ({ title })), row: world.day(date).filter((r) => r.ts <= upTo).map((r) => ({ field: [`${dateStr(r.ts)} ${hhmm(r.ts)}:00`, r.line ? 'Line Mode' : 'Battery Mode', String(r.pvW), String(r.loadW), r.out ? '0' : '230', String(Math.round(r.soc))] })) });
  const fired: AlertEvent[] = [], lastAt = new Map<string, number>();
  let biggest = 0;
  for (let k = 0; k < 960; k++) {
    const now = start + k * 900 + 120, date = dateStr(now);
    const p = composePlan({ ...base, settings: s, now, today: dayOf(date, now), yesterday: dayOf(addDays(date, -1)), dayBefore: dayOf(addDays(date, -2)), forecast: new MockWorld(() => now).forecast(), location: LAHORE, perf: center.yields() });
    if (k % 40 === 0) { clean(p, fmtFull(now)); assert.doesNotMatch(words(p), BAD_TEXT, fmtFull(now)); }
    const cd = cooldowns(p, now);
    for (const e of await center.process(p, now)) {
      const prev = lastAt.get(e.key);
      assert.ok(prev === undefined || now - prev >= (cd.get(e.key) ?? 0) * 60, `${e.key} twice within its cooldown at ${fmtFull(now)}`);
      lastAt.set(e.key, now); fired.push(e); clean(e); assert.doesNotMatch(`${e.title} ${e.text}`, BAD_TEXT);
    }
    biggest = Math.max(biggest, JSON.stringify(center.export()).length);
  }
  const perDay = fired.length / 10, daily = fired.filter((e) => e.key.startsWith('daily:'));
  assert.equal(daily.length, 10, 'one evening summary a day');
  assert.equal(new Set(daily.map((e) => e.key)).size, 10);
  assert.ok(perDay <= 25, `${perDay} notices a day: ${JSON.stringify(Object.fromEntries([...new Set(fired.map((e) => e.key.split(':')[0]))].map((key) => [key, fired.filter((e) => e.key.split(':')[0] === key).length])))}`);
  assert.ok(biggest < 40_000 && Object.keys(center.export().last).length < 200, `state grew to ${biggest} bytes`);
});

/** A day with WAPDA off between two moments; `upTo` cuts it at the latest reading. */
const withCut = (date: string, off: (t: number) => boolean, upTo = Infinity) => series(date, 0, 24, () => [0, 500, 70, true]).map((s) => ({ ...s, gridV: off(s.ts) ? 0 : 230 })).filter((s) => s.ts <= upTo);
/** `from` and `to` are moments; WAPDA is off between them. */
const outagePlan = (now: number, from: string, to: string) => { const off = (t: number) => t >= n(from) && t < n(to); return composePlan({ ...base, settings: settings(), now, today: withCut(dateStr(now), off, now), yesterday: withCut(addDays(dateStr(now), -1), off) }); };

test('7. load-shedding in the afternoon: said once when it starts, once when WAPDA is back', async () => {
  const c = new AlertCenter(), keys: string[] = [];
  for (let now = n('2026-12-25 13:30:00') + 120; now < n('2026-12-25 17:00:00'); now += 300) keys.push(...(await c.process(outagePlan(now, '2026-12-25 14:00:00', '2026-12-25 15:00:00'), now)).map((e) => e.key).filter((k) => k.startsWith('outage')));
  assert.deepEqual(keys, ['outage:2026-12-25 14:00', 'outage-end:2026-12-25 15:00']);
  assert.match(c.list()[0].text, /lasted 60 minutes, from 14:00 to 15:00\. The battery went from 70% to 70%/);
});

test('7. load-shedding that runs through midnight: WAPDA coming back is still announced', async () => {
  const c = new AlertCenter(), keys: string[] = [];
  for (let now = n('2026-12-24 21:30:00') + 120; now < n('2026-12-25 02:00:00'); now += 300) keys.push(...(await c.process(outagePlan(now, '2026-12-24 22:00:00', '2026-12-25 00:30:00'), now)).map((e) => e.key).filter((k) => k.startsWith('outage')));
  assert.equal(keys.filter((k) => k.startsWith('outage:')).length, 1, `one cut, one notice that it began: ${keys}`);
  assert.equal(keys[0], 'outage:2026-12-24 22:00');
  assert.ok(keys.some((k) => k.startsWith('outage-end:')), `the cut from 22:00 to 00:30 ended and nothing said so: ${keys}`);
});

test('7. load-shedding that ends exactly at midnight: WAPDA coming back is still announced', async () => {
  const c = new AlertCenter(), keys: string[] = [];
  for (let now = n('2026-12-24 21:30:00') + 120; now < n('2026-12-25 01:00:00'); now += 300) keys.push(...(await c.process(outagePlan(now, '2026-12-24 22:00:00', '2026-12-25 00:00:00'), now)).map((e) => e.key).filter((k) => k.startsWith('outage')));
  assert.equal(keys[0], 'outage:2026-12-24 22:00');
  assert.ok(keys.some((k) => k.startsWith('outage-end:')), `the cut from 22:00 to midnight ended and nothing said so: ${keys}`);
});

test('7. a warning about the battery running out is not sent with the words of the "no reading" headline', () => {
  // The last reading is two hours old: in the evening, on battery, with a heavy load.
  const today = series('2026-12-25', 14, 20, (h) => [0, 1800, h >= 19 ? 26 : 60, true]), now = n('2026-12-25 22:00:00');
  const p = composePlan({ ...base, settings: settings(), now, today, forecast: fcFor('2026-12-25', '2026-12-26'), location: LAHORE });
  assert.equal(p.hero.state, 'stale');
  assert.equal(p.latest?.ageMin, 125);
  const c = evaluateAlerts(p, now).filter((x) => x.key !== 'stale');
  for (const a of c) assert.ok(!/Wi-Fi logger/.test(a.text), `"${a.title}" (${a.level}) says: "${a.text}"`);
});

test('7. with no reading at all, the app does not predict when a battery it has never seen will run out', () => {
  // Sizes and place are set, but the inverter has sent nothing today or yesterday (its logger is off).
  const now = n('2026-12-25 23:30:00');
  const p = composePlan({ ...base, settings: settings(), now, today: [], forecast: fcFor('2026-12-25', '2026-12-26', '2026-12-27'), location: LAHORE });
  assert.equal(p.latest, null);
  assert.equal(p.hero.title, 'Waiting for the inverter');
  const said = [...p.actions.map((a) => `${a.when}: ${a.title}. ${a.body}`), ...evaluateAlerts(p, now).filter((c) => c.level !== 'info').map((c) => `ALERT ${c.title}: ${c.text}`)];
  assert.deepEqual(said.filter((t) => /battery|WAPDA/i.test(t)), [], 'said while still waiting for the first reading');
});

test('7. with the battery level unknown, no hour is given for when the battery runs out', () => {
  const now = n('2026-12-25 20:01:00'), today = series('2026-12-25', 0, 20, (h) => [h >= 8 && h < 17 ? 2500 : 0, 500, 0, true]).map((s) => ({ ...s, battPct: null }));
  const p = composePlan({ ...base, settings: settings(), now, today, forecast: fcFor('2026-12-24', '2026-12-25', '2026-12-26'), location: LAHORE });
  assert.equal(p.latest?.battPct, null);
  assert.doesNotMatch(`${p.hero.title}. ${p.hero.body}`, /Battery lasts until|reaches its reserve/, 'the inverter gives no level, so this hour comes from an assumed 50%');
});

test('7. one unbroken night on WAPDA is one event: it is not announced again every hour and a half until morning', async () => {
  // The battery reaches its reserve at 22:00 and WAPDA carries a steady 500 W until the sun is up. Nothing changes in between.
  const y = series('2026-12-24', 0, 24, (h) => [h >= 8 && h < 17 ? 1500 : 0, 500, h >= 22 ? 20 : 60, h < 22]), t = series('2026-12-25', 0, 8, (h) => [0, 500, 20, h >= 7]);
  const c = new AlertCenter(), said: string[] = [];
  for (let now = n('2026-12-24 21:00:00') + 120; now < n('2026-12-25 08:00:00'); now += 300) {
    const first = now < n('2026-12-25 00:00:00');
    const p = composePlan({ ...base, settings: settings(), now, today: (first ? y : t).filter((s) => s.ts <= now), yesterday: first ? [] : y, forecast: fcFor('2026-12-24', '2026-12-25', '2026-12-26'), location: LAHORE });
    said.push(...(await c.process(p, now)).filter((e) => e.key.startsWith('wapda-now')).map((e) => `${e.at.slice(11, 16)} ${e.text}`));
  }
  assert.ok(said.length >= 1, 'it is said when it starts');
  assert.equal(said.length, 1, `the phone rang ${said.length} times for the same stretch, at ${said.map((x) => x.slice(0, 5)).join(', ')}`);
});

test('7. a house whose battery size is not known is not told its battery is at the reserve limit', () => {
  const now = n('2026-12-25 21:00:00'), today = series('2026-12-25', 18, 21, () => [0, 400, 80, true]);
  const p = composePlan({ ...base, settings: settings({ batteryKwh: 0, panelKw: 0 }), now, today });
  assert.deepEqual([p.latest?.battPct, p.latest?.onBattery, p.hero.body], [80, true, 'The battery is at 80%.']);
  assert.notEqual(p.assessment.status, 'critical', `at 80%: "${p.assessment.headline}"`);
  assert.doesNotMatch(p.assessment.headline, /reserve limit/);
});

// ── 8. The long-term record ─────────────────────────────────────────
const firebase = { problem: null, client: null, account: null };
function house(start: string, has: (date: string) => boolean = () => true) {
  const clock = { t: n(start) }, asked: string[] = [];
  const accounts = new Accounts({ store: new LocalStore(null), secret: 's'.repeat(40), firebase, maxUsers: 5 });
  const full = (d: string) => series(d, 0, 24, (h) => [h >= 8 && h < 16 ? 2000 : 0, 300, 80, true]); // 16 kWh a day
  const u = {
    id: 'u1', now: () => clock.t, settings: settings(), mock: false,
    inverter: { history: async (d: string) => { asked.push(d); return d < dateStr(clock.t) && has(d) ? full(d) : []; }, records: async () => { throw new Error('this platform keeps no daily totals'); } },
    plans: { plan: async () => { throw new Error('not needed'); } },
  } as unknown as User;
  const save = (p: Past) => (accounts as unknown as { save(id: string, part: string, v: unknown): Promise<void> }).save('u1', 'past', p);
  /** Checks every five minutes for `minutes`. */
  const run = async (p: Past, minutes: number, made: ((t: number) => number) | null = null) => { for (let k = 0; k < minutes / 5; k++) { await accounts.collect(u, p, 6, made ? { kwh: made(clock.t), date: dateStr(clock.t) } : null); clock.t += 300; } };
  return { accounts, u, clock, asked, run, save };
}
/** What the panels have made by this time of day: 2 kW from 8 to 16. */
const madeBy = (t: number) => Math.round(Math.min(8, Math.max(0, (t % 86400) / 3600 - 8)) * 2 * 10) / 10;

test('8. the record fills backwards to where the history starts, then stops asking', async () => {
  const h = house('2026-12-01 10:00:00', (d) => d >= '2026-10-20'), p: Past = { days: {} };
  await h.run(p, 120);
  const dates = Object.keys(p.days).sort();
  assert.deepEqual([dates[0], dates[dates.length - 1], dates.length, p.done], ['2026-10-20', '2026-11-30', 42, true]);
  assert.deepEqual(p.days['2026-11-15'], [16, 2000, '08:10']);
  const asked = h.asked.length;
  await h.run(p, 60);
  assert.ok(h.asked.length - asked <= 12, `${h.asked.length - asked} more requests for days already known`);
  clean(p);
});

test('8. days with nothing in them are noted and not asked for at every check', async () => {
  const h = house('2026-12-10 10:00:00', (d) => d >= '2026-11-20' && !['2026-12-05', '2026-12-06', '2026-12-09'].includes(d)), p: Past = { days: {} };
  await h.run(p, 24 * 60);
  assert.equal(p.days['2026-12-05'], undefined);
  assert.deepEqual(p.miss, ['2026-12-05', '2026-12-06', '2026-12-09'], 'days with nothing in them are noted, so they are not asked for again');
  const asked = h.asked.filter((d) => d === '2026-12-05').length;
  assert.ok(asked <= 2, `5 December was asked for ${asked} times`);
  assert.equal(Object.keys(p.days).length, 18);
});

test('8. the inverter\'s own daily count: kept through the day, moved to the record at midnight, a reset noticed', async () => {
  const h = house('2026-12-01 06:00:00', (d) => d >= '2026-11-25'), p: Past = { days: {} };
  await h.run(p, 20 * 60, madeBy); // to 02:00 the next day
  assert.deepEqual(p.metered, { '2026-12-01': 16 });
  assert.deepEqual(p.meter, { date: '2026-12-02', kwh: 0 });
  // A reading still stamped yesterday is not taken for today's count.
  assert.equal(await h.accounts.collect(h.u, p, 0, { kwh: 16, date: '2026-12-01' }), false);
  assert.deepEqual(p.meter, { date: '2026-12-02', kwh: 0 });
  // A count that is a hair lower is noise; one that falls is a new start.
  p.meter = { date: '2026-12-02', kwh: 5 };
  await h.accounts.collect(h.u, p, 0, { kwh: 4.8, date: '2026-12-02' }); assert.equal(p.meter.kwh, 5);
  await h.accounts.collect(h.u, p, 0, { kwh: 0.2, date: '2026-12-02' }); assert.equal(p.meter.kwh, 0.2);
  await h.accounts.collect(h.u, p, 0, { kwh: -1, date: '2026-12-02' }); assert.equal(p.meter.kwh, 0.2);
});

test('8. a pause of two weeks with no checks leaves no hole in the record', async () => {
  const h = house('2026-12-01 10:00:00', (d) => d >= '2026-11-01'), p: Past = { days: {} };
  await h.run(p, 120);
  assert.equal(p.done, true);
  h.clock.t = n('2026-12-15 10:00:00');
  await h.run(p, 24 * 60);
  const missing = Array.from({ length: 14 }, (_, k) => addDays('2026-12-01', k)).filter((d) => !p.days[d]);
  assert.deepEqual(missing, [], 'a day later these days, which the inverter has in full, are still not in the record');
});

test('8. an inverter whose own clock runs ten minutes fast: its days are still in the record', async () => {
  // Its counter starts again at 23:50 by the house's clock. Nothing is made at night, so the day's total is not in doubt.
  const h = house('2026-12-01 06:00:00', (d) => d >= '2026-11-25'), p: Past = { days: {} };
  await h.run(p, 44 * 60, (t) => madeBy(t + 600)); // two nights
  await h.save(p);
  const r = await h.accounts.records(h.u), days = Object.fromEntries(r.days);
  assert.deepEqual([days['2026-11-30'], days['2026-12-01'], days['2026-12-02']], [16, 16, 16], `the inverter counted 16 kWh on each of these days and its readings add up to 16; kept from the counter: ${JSON.stringify(p.metered)}`);
});

test('8. after a pause, a half-day count from the inverter is not kept as that day\'s total', async () => {
  const h = house('2026-12-01 06:00:00', (d) => d >= '2026-11-25'), p: Past = { days: {} };
  await h.run(p, 4 * 60, madeBy); // checks stop at 10:00, when the panels have made 4 kWh of the day's 16
  assert.ok(p.meter?.date === '2026-12-01' && p.meter.kwh >= 3.5 && p.meter.kwh <= 4, JSON.stringify(p.meter));
  h.clock.t = n('2026-12-02 09:00:00');
  await h.run(p, 30, madeBy);
  assert.deepEqual(p.days['2026-12-01'], [16, 2000, '08:10'], 'the readings of the whole day are there');
  await h.save(p);
  const r = await h.accounts.records(h.u), day = r.days.find((d) => d[0] === '2026-12-01');
  assert.ok(day && day[1] >= 15, `1 December made 16 kWh; the record says ${day?.[1]}`);
});

test('8. another inverter is chosen: the record starts again', async () => {
  const h = house('2026-12-01 12:00:00', (d) => d >= '2026-11-20'), p: Past = { days: {} };
  await h.run(p, 60, madeBy);
  assert.ok(Object.keys(p.days).length >= 10 && p.meter && p.device === '');
  h.u.settings = settings({ device: 'W2,1,1,SN2' });
  assert.equal(await h.accounts.collect(h.u, p, 0, null), true);
  assert.deepEqual([p.days, p.meter, p.metered, p.back, p.done, p.device], [{}, undefined, undefined, undefined, undefined, 'W2,1,1,SN2']);
});

test('8. the record over a year end, and what the app makes of it', async () => {
  const h = house('2027-01-02 09:00:00', (d) => d >= '2026-12-20'), p: Past = { days: {} };
  await h.run(p, 60, madeBy);
  await h.save(p);
  const r = await h.accounts.records(h.u);
  assert.deepEqual([r.since, r.days.length, r.months, r.bestMonth, r.peak?.[1], r.peaks, r.totalKwh, r.filling], ['2026-12-20', 13, [['2026-12', 192], ['2027-01', 16]], ['2026-12', 192], 2000, [['2026-12', 2000], ['2027-01', 2000]], null, false]);
  clean(r);
  assert.deepEqual(summarise([], null), { days: [], months: [], totalKwh: null, bestDay: null, bestMonth: null, since: null });
  const leap = summarise([['2028-02-29', 5], ['2028-03-01', 7], ['2028-02-28', 1]], 13);
  assert.deepEqual([leap.months, leap.bestDay, leap.since], [[['2028-02', 6], ['2028-03', 7]], ['2028-03-01', 7], '2028-02-28']);
});

test('8. scheduled checks on a simulated house through New Year\'s night: none fails, and the new day starts clean', async () => {
  let ms = Date.UTC(2026, 11, 31, 15, 0); // 20:00 in Karachi
  const now = () => nowNaive(new Date(ms), 'Asia/Karachi'), store = new LocalStore(null, () => ms);
  const accounts = new Accounts({ store, secret: 's'.repeat(40), firebase, maxUsers: 3, nowMs: () => ms, weather: new MockWeather(new MockWorld(now)), transport: () => new MockTransport(now) });
  const token = await accounts.signIn('ali', 'pw', 'Asia/Karachi', '10.0.0.1');
  await accounts.saveSettings((await accounts.who(token))!, { panelKw: 5, batteryKwh: 4.8, inverterKw: 5, city: 'Lahore', tariffPerKwh: 45 });
  const warn = console.warn; console.warn = () => {}; // no phone is registered, and each notice says so
  try {
    for (let k = 0; k < 8 * 12; k++) {
      const r = await accounts.tick();
      assert.deepEqual([r.checked, r.failed], [1, 0], `check at ${fmtFull(now())}`);
      ms += 300_000;
    }
  } finally { console.warn = warn; }
  const u = (await accounts.who(token))!, plan = await u.plans.plan(true), events = u.alerts.list();
  assert.deepEqual([plan.today.date, plan.yesterday.date, plan.week.map((d) => d.date)], ['2027-01-01', '2026-12-31', [6, 5, 4, 3, 2, 1, 0].map((k) => addDays('2027-01-01', -k))]);
  clean(plan); assert.doesNotMatch(words(plan), BAD_TEXT);
  assert.ok(plan.latest && plan.latest.ageMin <= 10 && plan.latest.ts.startsWith('2027-01-01'));
  assert.equal(events.filter((e) => e.key === 'daily:2026-12-31').length, 1, 'one evening summary');
  assert.equal(new Set(events.map((e) => e.id)).size, events.length);
  for (const e of events) assert.doesNotMatch(`${e.title} ${e.text}`, BAD_TEXT);
  assert.ok(events.length <= 30, `${events.length} notices in eight hours: ${events.map((e) => e.key)}`);
  const rec = await accounts.records(u);
  assert.ok(rec.days.length > 300 && rec.days.every(([d, v]) => d <= '2027-01-01' && v > 0) && rec.days.some(([d]) => d === '2026-12-31'), `${rec.days.length} days, last ${rec.days[rec.days.length - 1]}`);
  // Any day and any week can be opened across the year end.
  const week = await u.plans.week('2027-01-03'), day = await u.plans.day('2026-12-31');
  assert.deepEqual([week.from, week.to, week.days.map((d) => d.date)], ['2026-12-28', '2027-01-03', [0, 1, 2, 3, 4, 5, 6].map((k) => addDays('2026-12-28', k))]);
  assert.deepEqual(week.days.map((d) => d.samples > 0), [true, true, true, true, true, false, false], 'days still to come are empty');
  assert.deepEqual([day.date, day.samples, day.hours.length], ['2026-12-31', 288, 24]);
  clean(week); clean(day);
});

// ── 9. Money ────────────────────────────────────────────────────────
const moneyPlan = (tariff: number) => {
  const day = (d: string, wapdaHours: number) => series(d, 0, 24, (h) => [h >= 8 && h < 17 ? 2500 : 0, 437, 60, h >= wapdaHours]);
  return composePlan({ ...base, settings: settings({ tariffPerKwh: tariff }), now: n('2026-12-25 23:58:00'), today: day('2026-12-25', 3), yesterday: day('2026-12-24', 5), dayBefore: day('2026-12-23', 0), older: [day('2026-12-22', 7), [], day('2026-12-20', 24), day('2026-12-19', 1)] });
};

test('9. no tariff: no money anywhere', () => {
  const p = moneyPlan(0);
  assert.equal(p.money, null);
  assert.ok(p.week.every((d) => d.gridRs === null) && p.days.every((d) => d.gridRs === null));
  assert.doesNotMatch(words(p), /Rs/);
  assert.equal(sanitizeSettings({ tariffPerKwh: -4 }).tariffPerKwh, 0);
});

test('9. the week is the sum of its days, today is one of them, and the month is thirty average days', () => {
  for (const tariff of [0.01, 1, 37.5, 45, 1000]) {
    const p = moneyPlan(tariff), m = p.money!;
    clean(p, `tariff ${tariff}`);
    const days = p.week.reduce((a, d) => a + d.gridRs!, 0);
    assert.ok(Math.abs(m.weekGridRs - days) <= 4, `tariff ${tariff}: the week says Rs ${m.weekGridRs}, its seven days add up to Rs ${days}`);
    assert.equal(m.todayGridRs, p.week[6].gridRs);
    assert.ok(m.weekGridRs >= m.todayGridRs && m.weekSavedRs >= m.todaySavedRs);
    const kwh = p.week.reduce((a, d) => a + d.gridKwh, 0), used = p.week.reduce((a, d) => a + d.loadKwh, 0);
    assert.ok(Math.abs(m.weekGridRs - kwh * tariff) <= 1 && Math.abs(m.weekGridRs + m.weekSavedRs - used * tariff) <= 2, 'what was paid and what was saved make up what was used');
    // Five whole days before today: their average, thirty times.
    const whole = p.week.slice(0, 6).filter((d) => d.samples >= 200);
    assert.equal(whole.length, 5);
    assert.ok(Math.abs(m.monthGridRs! - (whole.reduce((a, d) => a + d.gridKwh, 0) / 5) * 30 * tariff) <= 1);
    assert.ok(m.monthGridRs! <= 30 * 24 * 0.437 * tariff + 1, 'never more than the house uses in a month');
  }
  assert.equal(sanitizeSettings({ tariffPerKwh: 1e12 }).tariffPerKwh, 1000);
});

test('9. a month estimate needs at least one whole day', () => {
  const p = composePlan({ ...base, settings: settings({ tariffPerKwh: 45 }), now: n('2026-12-25 09:00:00'), today: series('2026-12-25', 0, 9, () => [0, 500, 50, false]), yesterday: series('2026-12-24', 20, 24, () => [0, 500, 50, false]) });
  assert.deepEqual([p.money?.monthGridRs, p.money?.monthSavedRs], [null, null]);
  assert.deepEqual([p.money?.todayGridRs, p.money?.todaySavedRs, p.money?.weekGridRs], [203, 0, 293]);
});

// ── 10. Random days ─────────────────────────────────────────────────
/** One random reading in the words of a kind of inverter, sometimes with something wrong in it. */
function randomRows(rnd: ReturnType<typeof lcg>, kind: number, date: string) {
  const TITLES: Array<[string, string]> = kind === 0
    ? [['Timestamp', ''], ['Model', ''], ['PV1 Charging Power', 'W'], ['AC Output Active Power', 'W'], ['Grid Voltage', 'V'], ['Battery Capacity', '%'], ['Battery Voltage', 'V'], ['Battery Charging Current', 'A'], ['Battery Discharge Current', 'A'], ['Output Load Percent', '%']]
    : kind === 1
      ? [['Timestamp', ''], ['Machine type', ''], ['PV1 Input Power', 'W'], ['PV2 Input Power', 'W'], ['AC output active power', 'W'], ['Grid voltage', 'V'], ['Battery Capacity', '%'], ['Battery Voltage', 'V'], ['Battery Charging Current', 'A'], ['Battery Discharging Current', 'A']]
      : kind === 2
        ? [['Timestamp', ''], ['PV Power', 'kW'], ['Load Power', 'kW'], ['Grid Voltage', 'V'], ['Battery SOC', '%'], ['Battery Power', 'W'], ['Grid Power', 'W']]
        : [['Timestamp', ''], ['PV1 Input Power', 'W'], ['AC Active Power', 'W'], ['Grid Voltage', 'V']];
  const step = rnd.pick([300, 300, 300, 60, 600, 900]), rows: Array<{ field: string[] }> = [];
  let soc = rnd.int(10, 100), line = rnd.next() < 0.3;
  for (let t = n(`${date} 00:00:00`) + rnd.int(0, step - 1); t < n(`${date} 00:00:00`) + 86400; t += step) {
    if (rnd.next() < 0.03) { t += rnd.int(0, 5) * 3600; continue; } // the logger drops out
    const h = (t % 86400) / 3600, pv = Math.round(Math.max(0, Math.sin(((h - 6.5) / 11) * Math.PI)) * rnd.pick([0, 800, 3000, 5200]) * (0.6 + 0.4 * rnd.next()));
    const load = Math.round(rnd.pick([0, 90, 250, 400, 400, 1200, 3800]) * (0.8 + 0.4 * rnd.next())), out = rnd.next() < 0.04;
    if (rnd.next() < 0.05) line = !line;
    soc = Math.max(0, Math.min(100, soc + (line ? 1 : pv > load ? 1 : -1) * rnd.int(0, 2)));
    const chg = !line && pv > load ? (pv - load) / 25 : line && rnd.next() < 0.3 ? 30 : 0, dis = !line && pv < load ? (load - pv) / 25 : 0;
    const junk = (v: string) => (rnd.next() < 0.02 ? rnd.pick(['', '-', 'NaN', '-17', '99999999', '1,5']) : v);
    const ts = `${dateStr(t)} ${hhmm(t)}:${p2(t % 60)}`, gv = out ? '0' : String(rnd.int(205, 245));
    rows.push({ field: kind === 0
      ? [ts, line && !out ? 'Line Mode' : 'Battery Mode', junk(String(pv)), junk(String(load)), junk(gv), junk(String(soc)), junk('25.6'), junk(chg.toFixed(1)), junk(dis.toFixed(1)), String(Math.round(load / 50))] // a garbled load percent has a test of its own
      : kind === 1
        ? [ts, 'Off Grid Tie', junk(String(Math.round(pv * 0.6))), junk(String(Math.round(pv * 0.4))), junk(String(load)), junk(gv), junk(String(soc)), junk('51.2'), junk(line ? '0' : (chg / 2).toFixed(0)), junk(line ? '0' : (dis / 2).toFixed(0))]
        : kind === 2
          ? [ts, junk((pv / 1000).toFixed(3)), junk((load / 1000).toFixed(3)), junk(gv), junk(String(soc)), junk(String(Math.round(line ? 0 : pv - load))), junk(String(line && !out ? load + rnd.int(0, 800) : pv > load + 500 ? -(pv - load - 300) : 0))]
          : [ts, junk(String(pv)), junk(String(Math.round(pv * 0.97))), junk(gv)] });
  }
  return { title: TITLES.map(([title, unit]) => ({ title, unit })), row: rows };
}

test('10. four hundred random days from four kinds of inverter: energy adds up and nothing is negative', () => {
  const rnd = lcg(424242);
  for (let run = 0; run < 400; run++) {
    const kind = run % 4, date = addDays('2026-01-01', rnd.int(0, 800)), day = parseHistory(randomRows(rnd, kind, date));
    const s = settings({ tariffPerKwh: rnd.pick([0, 45]), inverterKw: rnd.pick([0, 3, 5]) }), what = `run ${run}, kind ${kind}, ${date}, ${day.length} readings`;
    for (const x of day) {
      clean(x, what);
      assert.ok(x.pvW >= 0 && x.loadW >= 0 && (x.battPct === null || (x.battPct >= 0 && x.battPct <= 100)) && (x.gridW ?? 0) >= 0 && (x.exportW ?? 0) >= 0 && (x.chargeW ?? 0) >= 0 && (x.dischargeW ?? 0) >= 0, `${what}: ${JSON.stringify(x)}`);
      const f = flowOf(x);
      for (const k of FLOW_KEYS) assert.ok(f[k] >= 0, `${what}: ${k} ${f[k]} from ${JSON.stringify(x)}`);
      assert.ok(Math.abs(f.sunToHouse + f.batteryToHouse + f.wapdaToHouse - x.loadW) < 1e-6, `${what}: into the house ${JSON.stringify(f)}, used ${x.loadW}`);
      assert.ok(f.sunToHouse + f.sunToBattery + f.sunToWapda + f.unused <= x.pvW + 1e-6, `${what}: more sun handed out than the panels made: ${JSON.stringify(f)} of ${x.pvW}`);
    }
    const r = analyzeDay(day, s, date), d = dayDetail(day, s, date);
    clean(r, what); clean(d, what);
    assert.ok(r.loadKwh >= 0 && r.solarKwh >= 0 && r.gridKwhEst >= 0 && r.gridMinutes >= 0 && r.gridMinutes <= 1440 + 5, `${what}: ${r.gridMinutes} min`);
    assert.ok(r.selfSufficiencyPct >= 0 && r.selfSufficiencyPct <= 100);
    assert.ok(r.gridSpans.reduce((a, g) => a + g.minutes, 0) <= r.gridMinutes + 0.1 * r.gridSpans.length + 0.1 && Math.abs(r.gridSpans.reduce((a, g) => a + g.kwh, 0) - r.gridKwhEst) <= 0.005 * r.gridSpans.length + 0.011, `${what}: the stretches on WAPDA do not add up to the day's total`);
    assert.ok(Math.abs(r.hourly.reduce((a, h) => a + h.gridMinutes, 0) - r.gridMinutes) <= 1.3 && r.hourly.reduce((a, h) => a + h.samples, 0) === day.length);
    const fl = d.flow;
    assert.ok(Math.abs(fl.sunToHouse + fl.batteryToHouse + fl.wapdaToHouse - r.loadKwh) <= 0.03, `${what}: ${JSON.stringify(fl)} against ${r.loadKwh} kWh used`);
    assert.ok(fl.sunToHouse + fl.sunToBattery + fl.sunToWapda + fl.unused <= r.solarKwh + 0.03, `${what}: ${JSON.stringify(fl)} against ${r.solarKwh} kWh of sun`);
    assert.ok(fl.wapdaToHouse + fl.wapdaToBattery <= r.gridKwhEst + 0.03 && fl.wapdaToHouse + fl.wapdaToBattery >= r.gridKwhEst - 0.06 * 24 - 0.03, `${what}: ${JSON.stringify(fl)} against ${r.gridKwhEst} kWh from WAPDA`);
    assert.deepEqual(sumFlow(day, durationsH(day)), fl);
    const share = r.loadKwh > 0 ? Math.min(100, Math.max(0, (1 - r.gridKwhEst / r.loadKwh) * 100)) : 100;
    assert.ok(r.loadKwh < 0.5 || Math.abs(r.selfSufficiencyPct - share) <= 3, `${what}: ${r.selfSufficiencyPct}% own power with ${r.gridKwhEst} of ${r.loadKwh} kWh from WAPDA`);
    assert.equal(d.gridRs, s.tariffPerKwh ? Math.round(r.gridKwhEst * s.tariffPerKwh) : null);
    if (kind === 3) assert.ok(day.every((x) => x.pvOnly) && r.gridMinutes === 0);
    for (const e of d.loads) assert.ok(e.minutes >= 10 && e.watts >= 350 && e.kwh > 0 && e.onGridPct >= 0 && e.onGridPct <= 100 && /^\d\d:\d\d$/.test(e.start) && /^\d\d:\d\d$/.test(e.end), `${what}: ${JSON.stringify(e)}`);
    for (const o of r.outages ?? []) assert.ok(o.minutes >= 0 && o.kwh >= 0);
    assert.deepEqual(analyzeDay(day, s, date), r, `${what}: asked twice, two answers`);
    const prof = hourlyLoadProfile([day, []], [1, 0.88]);
    assert.ok(prof.length === 24 && prof.every((w) => Number.isFinite(w) && w >= 0));
  }
});

test('10. two hundred random weeks through the whole plan: clean, and the headline agrees with the numbers', () => {
  const rnd = lcg(777);
  for (let run = 0; run < 200; run++) {
    const kind = run % 4, date = addDays('2026-01-01', rnd.int(0, 800)), hist = [0, 1, 2, 3, 4, 5, 6].map((k) => (rnd.next() < 0.15 ? [] : parseHistory(randomRows(rnd, kind, addDays(date, -k)))));
    const now = n(`${date} 00:00:00`) + rnd.int(0, 86399), today = hist[0].filter((s) => s.ts <= now), what = `run ${run}, kind ${kind}, now ${fmtFull(now)}`;
    const s = settings({ tariffPerKwh: rnd.pick([0, 45]), batteryKwh: rnd.pick([0, 4.8, 4.8, 15]), panelKw: rnd.pick([0, 5, 5, 12]), batteryFloorPct: rnd.pick([0, 20, 50]) });
    const p = composePlan({ ...base, settings: s, now, today, yesterday: hist[1], dayBefore: hist[2], older: hist.slice(3), forecast: rnd.next() < 0.8 ? [-6, -5, -4, -3, -2, -1, 0, 1, 2].flatMap((k) => clearDay(addDays(date, k), rnd.pick([0.3, 1]))) : null, location: LAHORE, offsetH: rnd.pick([5, 0, -8, 5.75]) });
    clean(p, what); assert.doesNotMatch(words(p), BAD_TEXT, what);
    clean(evaluateAlerts(p, now), what);
    // The headline agrees with the reading and the forecast it stands on.
    const l = p.latest, dry = p.forecast.hours.find((h) => h.gridW >= 50);
    if (!l) assert.equal(p.hero.state, 'waiting', what);
    else if (l.ageMin > 45) assert.equal(p.hero.state, 'stale', what);
    else assert.equal(p.hero.state, l.onBattery ? 'free' : 'wapda', `${what}: ${p.hero.title}`);
    if (p.hero.title === 'No WAPDA needed') assert.equal(dry, undefined, what);
    if (/^Battery lasts until/.test(p.hero.title)) assert.ok(dry && parseNaive(`${dry.time}:00`)! > now - 3600, `${what}: ${p.hero.title} / ${dry?.time}`);
    if (l && l.ageMin <= 45 && !l.pvOnly && /is at (\d+)%/.test(p.hero.body)) assert.equal(Number(/is at (\d+)%/.exec(p.hero.body)![1]), Math.round(l.battPct!), what);
    const last = p.week[p.week.length - 1];
    assert.deepEqual([last.date, last.solarKwh, last.loadKwh, last.gridKwh, last.gridMinutes], [p.today.date, p.today.solarKwh, p.today.loadKwh, p.today.gridKwhEst, p.today.gridMinutes], what);
    if (p.money) assert.deepEqual([p.money.todayGridRs, p.money.weekGridRs >= p.money.todayGridRs], [Math.round(p.today.gridKwhEst * 45), true], what);
    for (const h of p.forecast.hours) assert.ok(h.socPct >= 0 && h.socPct <= 100 && h.gridW >= 0 && h.gridW <= h.loadW + 1, `${what}: ${JSON.stringify(h)}`);
    for (const w of p.forecast.windows) assert.ok(w.start < w.end && w.minSpareW >= 300 && w.avgSpareW >= w.minSpareW, JSON.stringify(w));
    for (const o of p.forecast.outlook) assert.ok(o.expectedSolarKwh >= 0 && o.avgCloudPct >= 0 && o.avgCloudPct <= 100 && o.peakPvW >= 0, JSON.stringify(o));
    assert.deepEqual(suggest(null, {}, hist).estimated.filter((k) => !['panelKw', 'batteryKwh'].includes(k)), []);
    const b = batteryKwhFrom(hist); assert.ok(b === null || (b >= 0.5 && b <= 200));
    const review = buildReview(hist.map((d, k) => ({ report: analyzeDay(d, s, addDays(date, -k)), loads: detectLoads(d) })).reverse(), s, [], now);
    clean(review, what);
    for (const item of review) assert.doesNotMatch(`${item.title} ${item.body}`, BAD_TEXT, what);
  }
});

test('10. the weather in words, for any mix of hours', () => {
  const rnd = lcg(31);
  for (let run = 0; run < 200; run++) {
    const fc = clearDay('2026-12-25').map((f) => ({ ...f, cloudPct: rnd.int(0, 100), tempC: rnd.int(-30, 52), ...(rnd.next() < 0.7 ? { code: rnd.pick([0, 1, 2, 3, 45, 48, 51, 61, 65, 71, 80, 85, 95, 99, 100, -1]) } : {}), ...(rnd.next() < 0.5 ? { rainPct: rnd.int(0, 100) } : {}) }));
    const w = weatherOf(fc, '2026-12-25')!;
    assert.ok(w.sky.length > 2 && w.tMax >= w.tMin && w.cloudPct >= 0 && w.cloudPct <= 100 && (w.rainPct === null || (w.rainPct >= 0 && w.rainPct <= 100)) && w.sunKwhM2 >= 0, JSON.stringify(w));
    assert.doesNotMatch(w.sky, BAD_TEXT);
    assert.ok(fc.every((f) => ['clear', 'partly', 'cloudy', 'rain', 'storm', 'snow', 'fog'].includes(skyKind(f))));
    assert.equal(shapeOf([]).battery, false);
  }
  assert.equal(interpret([], null), null);
});
