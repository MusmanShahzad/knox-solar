/** Readings exactly as a 6.2 kW Knox hybrid sends them: no mode field, and sun, battery and WAPDA can all run at once. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { flowOf } from './flow.js';
import { InverterClient, parseHistory, parseLive } from './inverter.js';
import { MockTransport } from './mock.js';
import { ApiError } from './transport.js';
import { composePlan, dayDetail } from './plan.js';
import { n, settings } from './helpers.test-util.js';
import { batteryKwhFrom, suggest } from './guess.js';
import { MockWorld } from './mock.js';

const TITLES = ['id', 'Timestamp', 'SN', 'Date Time', 'Machine type', 'Grid voltage', 'Grid frequency', 'PV1 Input voltage', 'PV1 Input Power', 'PV2 Input Power', 'Battery Voltage', 'Battery Capacity',
  'Battery Discharging Current', 'Battery Charging Current', 'AC output voltage', 'Output load percent', 'AC output active power', 'Back To Discharge Voltage'];
/** time, grid V, PV1 W, PV2 W, battery V, %, discharge A, charge A, house W */
const row = (t: string, ...v: number[]) => ({ field: ['x', `2026-12-25 ${t}:00`, 'SN', 'x', 'Off Grid Tie', v[0], '49.9', '120', v[1], v[2], v[3], v[4], v[5], v[6], '230', '5', v[7], '52.0'].map(String) });
const history = (...rows: ReturnType<typeof row>[]) => parseHistory({ title: TITLES.map((title) => ({ title })), row: rows });
const paths = (r: ReturnType<typeof row>) => { const [s] = history(r); return { wapda: s.onBattery ? 0 : s.gridW, ...Object.fromEntries(Object.entries(flowOf(s)).filter(([, v]) => v)) }; };

test('every situation of a hybrid that mixes its sources', () => {
  assert.deepEqual(paths(row('00:02', 255.3, 0, 0, 49.0, 80, 2, 0, 80)), { wapda: 0, batteryToHouse: 80 }, 'night on battery');
  assert.deepEqual(paths(row('04:05', 250.7, 0, 0, 48.7, 77, 0, 0, 274)), { wapda: 274, wapdaToHouse: 274 }, 'WAPDA alone');
  assert.deepEqual(paths(row('10:48', 231.3, 1421, 0, 50.0, 90, 0, 0, 3573)), { wapda: 2152, sunToHouse: 1421, wapdaToHouse: 2152 }, 'sun and WAPDA together');
  assert.deepEqual(paths(row('09:57', 236.6, 2331, 0, 51.3, 95, 0, 42, 71)), { wapda: 0, sunToHouse: 71, sunToBattery: 2155 }, 'sun runs the house and fills the battery');
  assert.deepEqual(paths(row('12:27', 240.1, 2000, 1111, 51.7, 100, 0, 41, 795)), { wapda: 0, sunToHouse: 795, sunToBattery: 2120 }, 'two strings of panels are added up');
  assert.deepEqual(paths(row('21:00', 0, 0, 0, 48.8, 78, 29, 0, 1219)), { wapda: 0, batteryToHouse: 1219 }, 'load-shedding');
  assert.deepEqual(paths(row('02:00', 230, 0, 0, 50.0, 40, 0, 20, 300)), { wapda: 1300, wapdaToHouse: 300, wapdaToBattery: 1000 }, 'WAPDA charging the battery');
  assert.deepEqual(paths(row('14:00', 242.9, 37, 0, 53.8, 100, 0, 0, 129)), { wapda: 92, sunToHouse: 37, wapdaToHouse: 92 }, 'full battery held back');
  assert.deepEqual(paths(row('14:55', 235, 685, 0, 50.6, 95, 0, 10, 350)), { wapda: 171, sunToHouse: 179, sunToBattery: 506, wapdaToHouse: 171 }, 'WAPDA helps the house while the sun fills the battery');
  assert.deepEqual(paths(row('08:54', 235.2, 750, 0, 50.2, 92, 0, 14, 79)), { wapda: 0, sunToHouse: 79, sunToBattery: 671 }, 'rounding and losses are not WAPDA');
});

test('the live reading of that model, and what the app says about it', () => {
  const live = parseLive(TITLES.map((title, i) => ({ title, val: row('16:37', 236.4, 61, 0, 50.1, 91, 0, 0, 254).field[i], unit: '' })));
  assert.deepEqual([live.sample?.pvW, live.sample?.loadW, live.sample?.battPct, live.sample?.gridW, live.sample?.onBattery, live.sample?.returnV], [61, 254, 91, 193, false, 52]);
  const before = history(row('15:40', 236, 300, 0, 50.3, 92, 0, 2, 150), row('16:05', 236, 150, 0, 50.2, 91, 0, 0, 250), row('16:18', 236, 120, 0, 50.1, 91, 0, 0, 250), row('16:30', 236, 90, 0, 50.1, 91, 0, 0, 250));
  const plan = composePlan({ settings: settings({ panelKw: 0, batteryKwh: 0 }), now: n('2026-12-25 16:39:00'), today: before, yesterday: [], dayBefore: [], live: live.sample, forecast: null, location: null, weatherError: null });
  assert.equal(plan.hero.state, 'wapda');
  assert.equal(plan.hero.title, 'On WAPDA since 4:05 pm');
  assert.match(plan.hero.body, /91% but is not being used.*52\.0 V.*50\.1 V/);
  assert.deepEqual([plan.latest?.loadW, plan.latest?.pvW, plan.latest?.gridW, plan.latest?.gridUp, plan.latest?.battV], [254, 61, 193, true, 50.1]);
  assert.deepEqual([plan.latest?.flow.sunToHouse, plan.latest?.flow.wapdaToHouse], [61, 193]);
  assert.ok(plan.actions.some((a) => /waits for 52\.0 V/.test(a.title)));
  // Only the WAPDA part is billed, not the whole house.
  const day = dayDetail(history(row('10:00', 231, 1400, 0, 50, 90, 0, 0, 3400), row('11:00', 231, 1400, 0, 50, 90, 0, 0, 3400)), settings(), '2026-12-25');
  assert.ok(Math.abs(day.gridKwh / day.loadKwh - 2000 / 3400) < 0.02, `${day.gridKwh} of ${day.loadKwh}`);
});

test('a model the app cannot read says so instead of showing zeros', () => {
  const live = parseLive([{ title: 'Timestamp', val: '2026-12-25 16:37:00' }, { title: 'Mystery', val: '7' }]);
  assert.equal(live.sample, null);
  const plan = composePlan({ settings: settings(), now: n('2026-12-25 16:39:00'), today: [], yesterday: [], dayBefore: [], live: null, forecast: null, location: null, weatherError: null, unreadable: true });
  assert.match(plan.hero.title, /new to the app/);
  assert.equal(parseLive([{ title: 'Timestamp', val: '2026-12-25 16:37:00' }, { title: 'Model', val: 'PV1800' }, { title: 'AC Output Active Power', val: '300' }]).sample?.onBattery, true, 'a product name is not a mode');
});

test('several inverters on one account: listed, and the chosen one is followed', async () => {
  const t = new MockTransport(); let want = '';
  const inv = new InverterClient(t, undefined, undefined, () => want);
  assert.deepEqual((await inv.devices()).map((p) => p.plugs.map((g) => [g.plug, g.online, g.inverters.map((d) => [d.serial, d.current])])), [[['W0000000000001', true, [['MOCKSN0001', true]]]]]);
  await inv.addPlug('1001', 'W0012345678901', 'Roof');
  const second = (await inv.devices())[0].plugs[1];
  assert.deepEqual([second.plug, second.inverters[0].current, (await inv.device()).serial], ['W0012345678901', false, 'MOCKSN0001']);
  want = second.inverters[0].key; inv.forget();
  assert.deepEqual([(await inv.device()).serial, (await inv.devices())[0].plugs.map((g) => g.inverters[0].current)], ['MOCKSN0002', [false, true]]);
  want = 'gone,1,1,x'; inv.forget();
  assert.equal((await inv.device()).serial, 'MOCKSN0001', 'falls back to the first when the chosen one is gone');
});

test('the system describes itself: inverter size exactly, panels and battery as estimates', async () => {
  const t = new MockTransport(() => n('2026-12-17 15:20:00')), inv = new InverterClient(t, undefined, () => n('2026-12-17 15:20:00'));
  const days = await Promise.all(['2026-12-17', '2026-12-16', '2026-12-15', '2026-12-14'].map((d) => inv.history(d)));
  const kwh = batteryKwhFrom(days)!;
  assert.ok(Math.abs(kwh - 4.8) <= 1, `the simulated battery is 4.8 kWh, estimated ${kwh}`);
  const plant = { name: '', city: 'Lahore', province: '', country: '', lat: null, lon: null, nominalPowerW: 5000 };
  assert.deepEqual(suggest(plant, { 'AC output rating active power': { value: '6200', unit: 'W' } }, days), { panelKw: 5, batteryKwh: kwh, inverterKw: 6.2, city: 'Lahore', estimated: ['batteryKwh'] });
  const peak = Math.max(...days.flat().map((s) => s.pvW)) / 1000;
  const guess = suggest({ ...plant, nominalPowerW: null, city: '' }, {}, days);
  assert.deepEqual([guess.panelKw, guess.inverterKw, guess.city, guess.estimated], [Math.round((peak / 0.8) * 10) / 10, undefined, undefined, ['panelKw', 'batteryKwh']]);
  assert.deepEqual(suggest(null, {}, []), { estimated: [] });
  assert.equal(batteryKwhFrom([days[0].map((s) => ({ ...s, battPct: 80 }))]), null, 'a level that never moves says nothing');
  void MockWorld;
});

test('with nothing entered, the forecast still works from sizes the app worked out', async () => {
  const now = () => n('2026-12-17 15:20:00'), t = new MockTransport(now), inv = new InverterClient(t, undefined, now);
  let s = settings({ panelKw: 0, batteryKwh: 0, inverterKw: 0 });
  const { PlanService } = await import('./plan.js'), { MockWeather } = await import('./mock.js');
  const plans = new PlanService({ inverter: inv, weather: new MockWeather(t.world), getSettings: () => s, now });
  const p = await plans.plan();
  assert.deepEqual([p.needsSetup, p.assumed, p.settings.panelKw], [[], ['panelKw', 'batteryKwh'], 5]);
  assert.ok(p.forecast.hours.length > 0 && Math.abs(p.settings.batteryKwh - 4.8) <= 1);
  assert.match(p.actions.at(-1)!.body, /assuming 5 kW of panels and a [\d.]+ kWh battery/);
  s = settings({ panelKw: 3, batteryKwh: 7 }); plans.invalidate();
  const q = await plans.plan();
  assert.deepEqual([q.assumed, q.settings.panelKw, q.settings.batteryKwh, q.actions.some((a) => /system size/.test(a.title))], [[], 3, 7, false]);
});

test('an inverter that waits for the battery to recharge: the forecast waits too', async () => {
  const { simulate } = await import('./planner.js'), { voltageRule } = await import('./plan.js');
  const s = settings({ panelKw: 4, batteryKwh: 5, batteryFloorPct: 20 }), now = n('2026-12-26 17:30:00');
  const fc = Array.from({ length: 48 }, (_, k) => { const time = n('2026-12-26 00:00:00') + k * 3600, h = k % 24; return { time, radiationWm2: h >= 9 && h < 15 ? 700 : 0, cloudPct: 0, tempC: 15 }; });
  const profile = new Array(24).fill(200);
  const free = simulate(now, 90, fc, profile, 1, s, 30), held = simulate(now, 90, fc, profile, 1, s, 30, { returnPct: 97, locked: true });
  assert.ok(free.slice(0, 10).every((h) => h.gridW === 0), 'without the rule the battery would carry the night');
  assert.ok(held.slice(0, 10).every((h) => h.gridW >= 190 && h.socPct === 90), 'held back: WAPDA all night, level unchanged');
  const back = held.findIndex((h, k) => k > 10 && h.gridW === 0 && h.pvW === 0);
  assert.ok(back > 0 && held[back - 1].socPct >= 97, 'after a sunny day fills it, the battery carries the evening');
  // The inverter's own level at each voltage turns volts into percent.
  const v = (battV: number, battPct: number) => ({ ts: 0, pvW: 0, loadW: 100, battPct, loadPct: null, gridV: 230, onBattery: true, battV, returnV: 52, leaveV: 47 });
  const days = [[v(47, 60), v(47.1, 61), v(46.9, 59), v(52, 100), v(52.1, 100), v(52, 100), v(50, 90)]];
  const r = voltageRule(s, days, { ...v(50, 90), onBattery: false, gridW: 246 });
  assert.deepEqual([r.settings.batteryFloorPct, r.rule], [60, { returnPct: 97, locked: true }]);
  assert.deepEqual(voltageRule(s, days, { ...v(50, 90), returnV: null }).rule, null, 'models without the setting are left alone');
  assert.equal(voltageRule(s, days, v(50, 90)).rule?.locked, false);
});

test('the scheduled check watches the inverter by itself', async () => {
  const { AlertCenter, evaluateAlerts } = await import('./alerts.js'), { countSwaps, setupFrom } = await import('./plan.js');
  const now = n('2026-12-25 17:40:00');
  // On WAPDA since 3 pm with 90% in the battery, waiting for 52 V.
  const rows = Array.from({ length: 32 }, (_, k) => { const m = 15 * 60 + k * 5; return row(`${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`, 236, 0, 0, 50.0, 90, 0, 0, 240); });
  const today = history(...rows);
  const make = (extra: object = {}) => composePlan({ settings: settings(), now, today, yesterday: [], dayBefore: [], live: today.at(-1)!, forecast: null, location: null, weatherError: null, ...extra });
  const keys = (p: ReturnType<typeof make>) => evaluateAlerts(p, now).map((c) => c.key.split(':')[0]);
  const base = make();
  assert.deepEqual(keys(base).filter((k) => k !== 'grid-forecast'), ['held', 'held-tonight'], 'one calm alert instead of "WAPDA is feeding the house" every 90 minutes');
  assert.match(evaluateAlerts(base, now)[0].text, /3 hours with the battery at 90%.*52\.0 V.*50\.0 V/);

  const faults = [{ text: 'Battery voltage is too high', at: '2026-12-25 16:10:00', open: false }, { text: 'Fan locked', at: '2026-12-25 17:30:00', open: true }, { text: 'Old one', at: '2026-12-20 10:00:00', open: false }];
  const f = evaluateAlerts(make({ faults }), now).filter((c) => c.key.startsWith('fault'));
  assert.deepEqual(f.map((c) => [c.level, c.title]), [['warn', 'The inverter reported a fault'], ['critical', 'Inverter fault']]);
  assert.match(f[0].text, /too high, at 16:10\. If it repeats, show your installer/);

  assert.ok(keys(make({ setup: { 'Battery bulk voltage': '49.0', 'Battery under voltage': '40.8' } })).includes('volts-high'));
  assert.ok(keys(make({ setup: { 'Battery bulk voltage': '54.0', 'Battery under voltage': '49.0' } })).includes('volts-low'));
  assert.ok(!keys(make({ setup: { 'Battery bulk voltage': '54.0', 'Battery under voltage': '40.8' } })).some((k) => k.startsWith('volts')));

  // Battery and WAPDA taking turns; sunny stretches in between are not hand-overs.
  const flip = history(...[0, 1, 2, 3, 4, 5, 6, 7].map((k) => (k % 2 ? row(`16:${String(k * 5).padStart(2, '0')}`, 236, 0, 0, 47.2, 62, 0, 0, 240) : row(`16:${String(k * 5).padStart(2, '0')}`, 236, 0, 0, 49, 80, 5, 0, 240))));
  assert.equal(countSwaps(flip, n('2026-12-25 15:00:00')), 7);
  assert.equal(countSwaps(history(row('16:00', 236, 900, 0, 51, 95, 0, 8, 300), row('16:05', 236, 0, 0, 49, 80, 5, 0, 240), row('16:10', 236, 900, 0, 51, 95, 0, 8, 300)), 0), 0);
  assert.ok(keys(composePlan({ settings: settings(), now: n('2026-12-25 16:40:00'), today: flip, yesterday: [], dayBefore: [], live: flip.at(-1)!, forecast: null, location: null, weatherError: null })).includes('swapping'));

  // A setting changed anywhere is noticed on the next check; the first look only remembers.
  assert.deepEqual(setupFrom({ 'Battery bulk voltage': { value: '54.0', unit: 'V' }, 'Grid voltage': { value: '236', unit: 'V' } }), { 'Battery bulk voltage': '54.0' });
  const center = new AlertCenter(), quiet = { ...make({ setup: { 'Battery bulk voltage': '54.0' } }), latest: null };
  assert.equal((await center.process(quiet, now)).filter((e) => e.key === 'setup').length, 0);
  const again = new AlertCenter(); again.import(JSON.parse(JSON.stringify(center.export())));
  const changed = (await again.process({ ...quiet, watch: { ...quiet.watch, setup: { 'Battery bulk voltage': '56.4' } } }, now + 900)).filter((e) => e.key === 'setup');
  assert.deepEqual(changed.map((e) => e.text), ['Battery bulk voltage went from 54.0 to 56.4. If nobody in the house did this, ask your installer.']);
  assert.equal((await again.process({ ...quiet, watch: { ...quiet.watch, setup: { 'Battery bulk voltage': '56.4' } } }, now + 1800)).filter((e) => e.key === 'setup').length, 0);
});

test('load-shedding: logged, announced, warned about and summed up', async () => {
  const { evaluateAlerts } = await import('./alerts.js'), { analyzeDay } = await import('./planner.js');
  // WAPDA is there until 7 pm, off until 8:30 pm, then back.
  const at = (m: number) => `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;
  const rows = (until: number) => Array.from({ length: (until - 18 * 60) / 5 + 1 }, (_, k) => { const m = 18 * 60 + k * 5, off = m >= 19 * 60 && m < 20 * 60 + 30; return row(at(m), off ? 0 : 236, 0, 0, off ? 49 - (m - 19 * 60) / 60 : 50.5, off ? Math.round(80 - (m - 19 * 60) / 5) : 80, off ? 12 : 3, 0, off ? 560 : 140); });
  const plan = (until: number, s = settings({ batteryKwh: 5 })) => { const today = history(...rows(until)); return composePlan({ settings: s, now: n(`2026-12-25 ${at(until + 2)}:00`), today, yesterday: [], dayBefore: [], live: today.at(-1)!, forecast: null, location: null, weatherError: null }); };
  const fired = (p: ReturnType<typeof plan>, now: string) => evaluateAlerts(p, n(now)).filter((c) => c.key.startsWith('outage'));

  const during = plan(19 * 60 + 20);
  assert.deepEqual(during.today.outages, [{ start: '19:00', end: '19:25', minutes: 25, battStart: 80, battEnd: 76, kwh: 0.23, ongoing: true }]);
  assert.deepEqual(fired(during, '2026-12-25 19:22:00').map((c) => [c.key, c.level]), [['outage:2026-12-25 19:00', 'warn']]);
  assert.match(fired(during, '2026-12-25 19:22:00')[0].text, /went off at 19:00\. The battery has 76%\. That is about 6 hours at the current use/);

  const small = fired(plan(20 * 60 + 20, settings({ batteryKwh: 1 })), '2026-12-25 20:22:00');
  assert.deepEqual(small.map((c) => c.level), ['warn', 'critical'], 'a small battery is warned about before it runs out');
  assert.match(small[1].text, /minutes at the current use\. Switch off what you can/);

  const after = plan(20 * 60 + 40);
  assert.deepEqual(after.today.outages!.map((c) => [c.start, c.end, c.minutes, c.ongoing]), [['19:00', '20:30', 90, false]]);
  const back = fired(after, '2026-12-25 20:42:00');
  assert.deepEqual(back.map((c) => c.title), ['WAPDA is back']);
  assert.match(back[0].text, /lasted 1\.5 hours, from 19:00 to 20:30\. The battery went from 80% to 63%/);
  assert.equal(fired(plan(21 * 60 + 40), '2026-12-25 21:42:00').length, 0, 'old news is not announced');
  assert.equal(after.days.at(-1)!.outages!.length, 1);
  assert.equal(analyzeDay([{ ts: 0, pvW: 0, loadW: 100, battPct: 50, loadPct: null, gridV: null, onBattery: true }], settings(), 'x').outages, null, 'unknown on models that do not report it');
});

test('the weekly review says what goes well and what needs attention', async () => {
  const { buildReview } = await import('./review.js'), { analyzeDay } = await import('./planner.js'), { detectLoads } = await import('./appliances.js');
  const now = () => n('2026-12-17 15:20:00'), inv = new InverterClient(new MockTransport(now), undefined, now), s = settings({ tariffPerKwh: 45 });
  const dates = ['2026-12-11', '2026-12-12', '2026-12-13', '2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17'];
  const days = await Promise.all(dates.map(async (d) => { const h = await inv.history(d); return { report: analyzeDay(h, s, d), loads: detectLoads(h) }; }));
  const r = buildReview(days, s, [{ text: 'Battery low', at: '2026-12-15 21:40:12' }], now());
  assert.ok(r.some((x) => x.good) && r.some((x) => !x.good), 'a mixed week has both');
  assert.ok(r.every((x) => x.title.length > 8 && x.body.length > 8 && !/NaN|undefined|Infinity/.test(x.title + x.body)));
  assert.match(r[0].title, /(carried \d+% of the house|WAPDA supplied \d+%)/);
  assert.ok(r.some((x) => /logged a fault/.test(x.title)) && r.some((x) => /^Best day: \w+day$/.test(x.title)) && r.some((x) => /load-shedding/i.test(x.title)));
  assert.ok(buildReview(days, s, [], now()).some((x) => x.title === 'No faults this week'));
  assert.deepEqual(buildReview([], s, null, now()), []);
  // A perfect day reads as good news only.
  const sunny = history(...Array.from({ length: 150 }, (_, k) => { const m = 8 * 60 + k * 4; return row(`${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`, 236, 2000, 0, 51, 95, 0, 30, 300); }));
  assert.ok(buildReview([{ report: analyzeDay(sunny, s, '2026-12-25'), loads: [] }], s, [], n('2026-12-25 20:00:00')).every((x) => x.good));
});

test('devices in awkward accounts: empty plugs, offline plugs, several plants, a plant that fails', async () => {
  const plants = [{ pid: 1, name: 'Home' }, { pid: 2, name: 'Shop' }, { pid: 3, name: 'Broken' }, { pid: 4, name: 'Empty' }];
  const asked: string[] = [];
  const t = { call: async (a: string, p: Record<string, string | number> = {}) => {
    asked.push(a);
    if (a === 'queryPlants') return { plant: plants };
    if (a === 'queryCollectors') {
      if (p.plantid === '3') throw new ApiError('queryCollectors: ERR_SYSTEM');
      return { collector: p.plantid === '1' ? [{ pn: 'A1', alias: 'Roof', status: 0 }, { pn: 'A2', status: 1 }, { pn: 'A3', alias: 'New', status: 0 }] : p.plantid === '2' ? [{ pn: 'B1', status: 0 }] : [] };
    }
    if (a === 'queryCollectorDevices') return p.pn === 'A3' ? { dev: [] } : p.pn === 'A2' ? null : { dev: [{ devcode: 2452, devaddr: 1, sn: `SN-${p.pn}` }, ...(p.pn === 'B1' ? [{ devcode: 2452, devaddr: 2, sn: 'SN-B1b' }] : [])] };
    if (a === 'queryDeviceStatus') return { device: [{ status: 0 }] };
    throw new ApiError(`unexpected ${a}`);
  } };
  let want = '';
  const inv = new InverterClient(t, undefined, undefined, () => want), list = await inv.devices();
  assert.deepEqual(list.map((p) => [p.name, p.plugs.map((g) => [g.plug, g.name, g.online, g.inverters.map((d) => d.serial + (d.current ? '*' : ''))])]), [
    ['Home', [['A1', 'Roof', true, ['SN-A1*']], ['A2', '', false, []], ['A3', 'New', true, []]]],
    ['Shop', [['B1', '', true, ['SN-B1', 'SN-B1b']]]], ['Broken', []], ['Empty', []],
  ]);
  want = list[1].plugs[0].inverters[1].key; inv.forget();
  assert.deepEqual([(await inv.device()).serial, (await inv.plant()).name], ['SN-B1b', 'Shop'], 'an inverter on the second plant can be followed');
  assert.deepEqual((await inv.devices())[1].plugs[0].inverters.map((d) => d.current), [false, true]);
  // An installer's account with hundreds of plugs is not walked to the end.
  asked.length = 0;
  const many = new InverterClient({ call: async (a: string) => { asked.push(a); return a === 'queryPlants' ? { plant: [{ pid: 9, name: 'Installer' }] } : a === 'queryCollectors' ? { collector: Array.from({ length: 50 }, (_, k) => ({ pn: `P${k}`, status: 0 })) } : { dev: [] }; } });
  assert.equal((await many.devices())[0].plugs.length, 12);
  assert.ok(asked.filter((a) => a === 'queryCollectorDevices').length <= 13, 'twelve for the list, one to find the inverter in use');
});

test('the forecast learns what these panels really give, and names the weather like a weather app', async () => {
  const { applyLearned, dayYield, learnYield, panelHealth, parseOpenMeteo, skyOf, weatherOf } = await import('./planner.js');
  const hour = (code: number, cloudPct: number) => ({ time: 0, radiationWm2: 300, cloudPct, tempC: 12, code });
  assert.equal(skyOf(Array(10).fill(hour(0, 5))), 'Sunny');
  assert.equal(skyOf(Array(10).fill(hour(2, 35))), 'Mostly sunny');
  assert.equal(skyOf(Array(10).fill(hour(3, 85))), 'Cloudy');
  assert.equal(skyOf([...Array(8).fill(hour(1, 30)), hour(61, 60), hour(80, 60)]), 'Sun with a chance of rain');
  assert.equal(skyOf([...Array(4).fill(hour(3, 90)), ...Array(6).fill(hour(63, 95))]), 'Rain');
  assert.equal(skyOf([...Array(3).fill(hour(45, 100)), ...Array(8).fill(hour(0, 10))]), 'Mostly sunny, fog at first');
  assert.equal(skyOf(Array(10).fill({ time: 0, radiationWm2: 300, cloudPct: 10, tempC: 12 })), 'Sunny', 'works from cloud cover alone');
  const parsed = parseOpenMeteo({ hourly: { time: ['2026-12-25T10:00', '2026-12-25T11:00'], shortwave_radiation: [300, 400], cloud_cover: [20, 30], temperature_2m: [10, 12], weather_code: [1, 61], precipitation_probability: [0, 40] } });
  assert.deepEqual(parsed.map((h) => [h.code, h.rainPct]), [[1, 0], [61, 40]]);

  // A week on a roof that gives little in the morning and full power after noon: a formula cannot know that; history can.
  const day0 = n('2026-12-18 00:00:00'), fc = Array.from({ length: 24 * 10 }, (_, k) => { const h = k % 24, sun = h >= 8 && h <= 16 ? 600 : 0; return { time: day0 + k * 3600, radiationWm2: sun, cloudPct: 10, tempC: 15, code: 0, rainPct: 5 }; });
  const gives = (h: number) => (h < 12 ? 1.5 : 4.0); // watts per W/m²
  const days = [0, 1, 2, 3, 4, 5, 6].map((d) => Array.from({ length: 288 }, (_, k) => { const ts = day0 + d * 86400 + k * 300, h = Math.floor(k / 12), sun = h >= 8 && h <= 16; return { ts, pvW: sun ? 600 * gives(h) : 0, loadW: 300, battPct: 60, loadPct: null, gridV: 230, onBattery: true, chargeW: sun ? 500 : 0, dischargeW: 0 }; })).reverse();
  const now = day0 + 7 * 86400 + 6 * 3600, learned = learnYield(days, fc, now), s = settings({ panelKw: 5, performanceRatio: 0.75 });
  assert.ok(learned.points >= 40 && Math.abs(learned.perHour[9]! - 1.5) < 0.01 && Math.abs(learned.perHour[14]! - 4) < 0.01);
  const ahead = applyLearned(fc, learned, s).filter((f) => f.time >= now);
  const at = (h: number) => 5 * 0.75 * ahead.find((f) => hourOf2(f.time) === h)!.radiationWm2;
  assert.deepEqual([Math.round(at(9)), Math.round(at(14))], [900, 2400], 'the forecast follows the roof, not the formula');
  // Hours when a full battery held the panels back teach nothing.
  const full = days.map((d) => d.map((p) => ({ ...p, battPct: 100, chargeW: 0, pvW: 300 })));
  assert.equal(learnYield(full, fc, now).overall, null);
  assert.equal(dayYield(full[0], fc), null);
  assert.ok(Math.abs(dayYield(days[0], fc)! - 4) < 0.01 || Math.abs(dayYield(days[0], fc)! - 1.5) < 0.01);
  const w = weatherOf(fc, '2026-12-20')!;
  assert.deepEqual([w.sky, w.tMax, w.rainPct, w.sunKwhM2], ['Sunny', 15, 5, 5.4]);

  // Panels against their own past: three poor days in a row after good weeks mean dust; one does not.
  const hist = (vals: number[]) => vals.map((v, k) => [`2026-11-${String(k + 1).padStart(2, '0')}`, v] as [string, number]);
  assert.deepEqual(panelHealth(hist([4, 4.1, 3.9, 4])), { days: 4, recent: null, usual: null, dropPct: null }, 'too little history says nothing');
  assert.equal(panelHealth(hist([4, 4.1, 3.9, 4, 4.2, 3.8, 4, 4.1, 3.2, 3.1, 3.0])).dropPct, 25);
  assert.equal(panelHealth(hist([4, 4.1, 3.9, 4, 4.2, 3.8, 4, 4.1, 4.0, 3.0, 4.1])).dropPct, 0);

  // The record is kept between checks, and a real drop raises one alert.
  const { AlertCenter } = await import('./alerts.js');
  const base = composePlan({ settings: settings(), now: n('2026-12-25 13:00:00'), today: [], yesterday: [], dayBefore: [], live: null, forecast: null, location: null, weatherError: null, perf: hist([4, 4.1, 3.9, 4, 4.2, 3.8, 4, 4.1, 3.2, 3.1, 3.0]) });
  assert.equal(base.panels.dropPct, 25);
  const { buildReview } = await import('./review.js'), { analyzeDay } = await import('./planner.js');
  const lit = history(...Array.from({ length: 150 }, (_, k) => { const m = 8 * 60 + k * 4; return row(`${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`, 236, 2000, 0, 51, 80, 0, 30, 300); }));
  const said = buildReview([{ report: analyzeDay(lit, settings(), '2026-12-25'), loads: [] }], settings(), [], n('2026-12-25 20:00:00'), false, 0, base.panels);
  assert.ok(said.some((r) => !r.good && /25% less than they used to/.test(r.title)));
  assert.ok(buildReview([{ report: analyzeDay(lit, settings(), '2026-12-25'), loads: [] }], settings(), [], n('2026-12-25 20:00:00'), false, 0, { days: 12, recent: 4, usual: 4, dropPct: 0 }).some((r) => r.good && /giving what they usually do/.test(r.title)));
  const center = new AlertCenter(), fired = await center.process({ ...base, watch: { ...base.watch, yields: [['2026-12-24', 3.05]] } }, n('2026-12-25 13:00:00'));
  assert.deepEqual(fired.filter((e) => e.key === 'panels-dull').map((e) => e.title), ['Your panels may need cleaning']);
  const kept = new AlertCenter(); kept.import(JSON.parse(JSON.stringify(center.export())));
  assert.deepEqual(kept.yields(), [['2026-12-24', 3.05]]);
});
const hourOf2 = (t: number) => new Date(t * 1000).getUTCHours();

test('a plant position that cannot be right is not used for the weather', async () => {
  const { PlanService, NO_PLACE } = await import('./plan.js'), { MockWeather } = await import('./mock.js');
  const utc = Date.UTC(2026, 11, 17, 10, 20) / 1000, local = () => n('2026-12-17 15:20:00'); // a house on Pakistan time
  const asked: Array<[number, number]> = [];
  const make = (plant: Record<string, unknown>, s = settings()) => {
    const t = new MockTransport(local), wx = new MockWeather(t.world);
    const inv = new InverterClient({ call: async (a, p) => { const r = await t.call(a, p); if (a === 'queryPlants') Object.assign(r.plant[0], plant); return r; } }, () => utc, local);
    return new PlanService({ inverter: inv, weather: { forecast: async (lat, lon) => { asked.push([lat, lon]); return wx.forecast(); }, geocode: () => wx.geocode() }, getSettings: () => s, now: local, nowS: () => utc });
  };
  // The platform's default position, in Beijing, on a plant with no address.
  let p = await make({ lat: 39.9042, lon: 116.4074, address: {} }).plan();
  assert.deepEqual([p.location, p.weatherError, p.forecast.hours.length], [null, NO_PLACE, 0]);
  assert.equal(asked.length, 0, 'no weather was fetched for the wrong place');
  // A position half a world away from the house's clock.
  p = await make({ lat: 40.7, lon: -74.0, address: {} }).plan();
  assert.equal(p.weatherError, NO_PLACE);
  // A position that fits the clock is used.
  p = await make({ lat: 33.7, lon: 73.1, address: {} }).plan();
  assert.deepEqual([p.location?.label, asked.at(-1)], ['plant location', [33.7, 73.1]]);
  // What the person set always wins, and a plant really in Beijing is believed.
  p = await make({ lat: 39.9042, lon: 116.4074, address: {} }, settings({ latitude: 33.68, longitude: 73.05 })).plan();
  assert.deepEqual(asked.at(-1), [33.68, 73.05]);
  const bj = () => n('2026-12-17 18:20:00'), t2 = new MockTransport(bj);
  const china = new PlanService({ inverter: new InverterClient({ call: async (a, q) => { const r = await t2.call(a, q); if (a === 'queryPlants') Object.assign(r.plant[0], { lat: 39.9042, lon: 116.4074, address: { country: 'China' } }); return r; } }, () => utc, bj), weather: new MockWeather(t2.world), getSettings: () => settings(), now: bj, nowS: () => utc });
  assert.equal((await china.plan()).location?.label, 'plant location');
});

test('long-term records: daily totals over the months, the best day and month', async () => {
  const local = () => n('2026-12-17 15:20:00'), t = new MockTransport(local);
  let calls = 0;
  const inv = new InverterClient({ call: (a, p) => { if (a === 'queryPlantEnergyMonthPerDay') calls++; return t.call(a, p); } }, () => Date.UTC(2026, 11, 17, 10, 20) / 1000, local);
  const r = await inv.records();
  assert.equal(calls, 13);
  assert.deepEqual([r.since, r.days.at(-1)![0], r.months.length, r.totalKwh], ['2026-01-01', '2026-12-17', 12, 4312.6]);
  assert.equal(r.bestDay![1], Math.max(...r.days.map((d) => d[1])));
  assert.ok(['2026-06', '2026-07'].includes(r.bestMonth![0]), 'summer wins');
  await inv.records(); assert.equal(calls, 13, 'kept for a while, not asked again');
  // An inverter whose totals are kept per device, not per plant.
  const seen: string[] = [];
  const perDev = new InverterClient({ call: async (x, p) => { if (/Energy/.test(x)) seen.push(x); if (x === 'queryPlantEnergyMonthPerDay') return { perday: [{ val: '0.00', ts: `${p!.date}-01 00:00:00` }] }; if (x === 'queryPlantEnergyTotal') return { energy: '0.0' }; if (x === 'queryDeviceEnergyMonthPerDay') return t.call('queryPlantEnergyMonthPerDay', p); if (x === 'queryDeviceEnergyTotal') return { energy: '812.4' }; return t.call(x, p); } }, () => 0, local);
  const pd = await perDev.records();
  assert.deepEqual([pd.months.length, pd.totalKwh, pd.since], [12, 812.4, '2026-01-01']);
  assert.equal(seen.filter((x) => x === 'queryPlantEnergyMonthPerDay').length, 1, 'once the device answers, the plant is not asked again');
  // A platform that refuses says so; one failed month does not lose the rest.
  let k = 0;
  const flaky = new InverterClient({ call: (a, p) => { if (a === 'queryDeviceEnergyMonthPerDay') throw new Error('no'); if (a === 'queryPlantEnergyMonthPerDay' && ++k === 2) throw new Error('busy'); return t.call(a, p); } }, () => 0, local);
  assert.equal((await flaky.records()).months.length, 11);
  const dead = new InverterClient({ call: (a, p) => { if (/EnergyMonthPerDay/.test(a)) throw new Error('no'); return t.call(a, p); } }, () => 0, local);
  await assert.rejects(dead.records(), /did not give the long-term history/);
});

test('history is added up from readings when the platform keeps no daily totals', async () => {
  const { Accounts } = await import('./accounts.js'), { LocalStore } = await import('./store.js'), { nowNaive } = await import('./naive.js');
  const ms = Date.UTC(2026, 11, 17, 10, 20), local = () => nowNaive(new Date(ms), 'Asia/Karachi'), world = new MockTransport(local);
  let asked: string[] = [];
  const transport = () => ({ call: async (a: string, p: any) => {
    if (/EnergyMonthPerDay/.test(a)) return { perday: [] };
    if (/EnergyTotal/.test(a)) return { energy: '0' };
    if (a === 'queryDeviceDataOneDay') { asked.push(String(p.date)); if (String(p.date) < '2026-12-05') return { title: [], row: [] }; }
    return world.call(a, p);
  } });
  const accounts = new Accounts({ store: new LocalStore(null, () => ms), secret: 'x'.repeat(40), firebase: {} as any, maxUsers: 5, transport: transport as any, weather: new (await import('./mock.js')).MockWeather(world.world), nowMs: () => ms });
  const token = await accounts.signIn('someone', 'right-pass', 'Asia/Karachi', '1.1.1.1'), u = (await accounts.who(token))!;
  let r = await accounts.records(u);
  assert.ok(r.filling && r.days.length >= 3 && r.days.every(([, v]) => v > 0), 'the first look already has a few days');
  assert.ok(r.peak && r.peak[1] > 1000 && /^\d\d:\d\d$/.test(r.peak[2]));
  for (let k = 0; k < 8; k++) await accounts.tick();
  r = await accounts.records(u);
  assert.deepEqual([r.since, r.days.at(-1)![0], r.filling], ['2026-12-05', '2026-12-16', false]);
  assert.equal(r.bestDay![1], Math.max(...r.days.map((d) => d[1])));
  asked = []; await accounts.tick();
  assert.deepEqual(asked.filter((d) => d < '2026-12-15'), [], 'once the start is found it stops looking further back');
});

test('the sky hour by hour: sun height, weather, and a stretch on WAPDA that began yesterday', async () => {
  const { sunAlt, skyKind } = await import('./sky.js'), { PlanService } = await import('./plan.js'), { MockWeather } = await import('./mock.js');
  const isb = { lat: 33.7, lon: 73.1 };
  // Islamabad: the sun stands about 33° high at noon in late December, about 80° in late June, and is down at night.
  assert.ok(Math.abs(sunAlt(isb, 5, n('2026-12-22 12:05:00')) - 32.9) < 1.5);
  assert.ok(Math.abs(sunAlt(isb, 5, n('2026-06-21 12:10:00')) - 79.7) < 1.5);
  assert.ok(sunAlt(isb, 5, n('2026-12-22 21:00:00')) < -30);
  const rise = [6, 7, 8].map((h) => sunAlt(isb, 5, n(`2026-12-22 0${h}:00:00`)));
  assert.ok(rise[0] < 0 && rise[1] < 1 && rise[2] > 5, 'sunrise a little after seven in December');
  const f = (code: number | undefined, cloudPct: number) => ({ time: 0, radiationWm2: 0, cloudPct, tempC: 10, ...(code === undefined ? {} : { code }) });
  assert.deepEqual([f(0, 5), f(2, 40), f(3, 90), f(61, 90), f(95, 90), f(73, 90), f(45, 100), f(undefined, 80)].map(skyKind), ['clear', 'partly', 'cloudy', 'rain', 'storm', 'snow', 'fog', 'cloudy']);

  const utc = Date.UTC(2026, 11, 17, 10, 20) / 1000, local = () => n('2026-12-17 15:20:00'), t = new MockTransport(local);
  const svc = new PlanService({ inverter: new InverterClient(t, () => utc, local), weather: new MockWeather(t.world), getSettings: () => settings(), now: local, nowS: () => utc });
  const plan = await svc.plan();
  assert.equal(plan.offsetH, 5);
  const ahead = plan.forecast.hours;
  assert.ok(ahead.every((h) => typeof h.alt === 'number' && h.sky && typeof h.tempC === 'number'));
  assert.ok(ahead.find((h) => h.hour === 12)!.alt! > 25 && ahead.find((h) => h.hour === 23)!.alt! < -20);
  const day = plan.days.at(-2)! as any;
  assert.ok(day.hours.length === 24 && day.hours[12].alt > 25 && day.hours[2].alt < 0 && day.hours[12].sky);
  // A day long ago: its weather is asked for, and the week it belongs to comes as seven lines.
  const old = await svc.day('2026-11-20');
  assert.ok(old.hours[13].sky && old.hours[13].alt! > 20 && old.weather);
  const wk = await svc.week('2026-11-22');
  assert.deepEqual([wk.from, wk.to, wk.days.length, wk.days.map((d) => d.date)[3]], ['2026-11-16', '2026-11-22', 7, '2026-11-19']);
  assert.ok(wk.days.every((d) => d.samples > 200 && d.loadKwh > 0 && d.weather && !('hours' in d)));

  // On WAPDA since yesterday evening, with readings a minute either side of midnight.
  const at = (date: string, list: Array<[string, boolean]>) => list.map(([hm, own]) => ({ ts: n(`${date} ${hm}:00`), pvW: 0, loadW: 400, battPct: 30, loadPct: null, gridV: 230, onBattery: own }));
  const five = (from: number, to: number, own: (m: number) => boolean) => Array.from({ length: (to - from) / 5 }, (_, k) => { const m = from + k * 5 + 1; return [`${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`, own(m)] as [string, boolean]; });
  const base = { settings: settings(), live: null, forecast: null, location: null, weatherError: null, dayBefore: [] };
  let p = composePlan({ ...base, now: n('2026-12-25 09:30:00'), today: at('2026-12-25', five(0, 570, () => false)), yesterday: at('2026-12-24', five(0, 1440, (m) => m < 21 * 60 + 40)) });
  assert.equal(p.hero.title, 'On WAPDA since yesterday, 9:41 pm');
  p = composePlan({ ...base, now: n('2026-12-25 09:30:00'), today: at('2026-12-25', five(0, 570, () => false)), yesterday: at('2026-12-24', five(0, 1440, () => false)) });
  assert.equal(p.hero.title, 'On WAPDA for more than a day');
  p = composePlan({ ...base, now: n('2026-12-25 09:30:00'), today: at('2026-12-25', five(0, 570, (m) => m < 300)), yesterday: at('2026-12-24', five(0, 1440, () => false)) });
  assert.equal(p.hero.title, 'On WAPDA since 5:01 am', 'a stretch that began today is told as before');
});

test("the inverter's own production counters are read by their unit, and a plug in fault is not called offline", async () => {
  const { countersOf } = await import('./readings.js'), { parseLive } = await import('./inverter.js'), { pct } = await import('./transport.js');
  const e = (name: string, text: string, unit: string) => ({ name: name.toLowerCase().replace(/[^a-z0-9]+/g, ''), text, unit });
  // As recorded from an inverter of this family: three in Wh, and a lifetime figure labelled kWh that is really Wh.
  assert.deepEqual(countersOf([e('Today generation', '11762', 'Wh'), e('Month generation', '50389', 'Wh'), e('Year generation', '4370034', 'Wh'), e('Energy Total', '10104399', 'kWh')]),
    { todayKwh: 11.76, monthKwh: 50.4, yearKwh: 4370, totalKwh: 10104 });
  assert.deepEqual(countersOf([e('PV energy today', '8.4', 'kWh'), e('Total PV energy', '1.25', 'MWh'), e('Charging energy of day', '900', 'Wh'), e('Grid energy of day', '300', 'Wh'), e('Output load energy of day', '5000', 'Wh')]),
    { todayKwh: 8.4, monthKwh: null, yearKwh: null, totalKwh: 1250 }, 'battery, grid and load energy are not production');
  assert.deepEqual(countersOf([e('PV1 Input Power', '900', 'W'), e('Today generation', '12', '')]), { todayKwh: null, monthKwh: null, yearKwh: null, totalKwh: null }, 'nothing without an energy unit');
  const live = parseLive([{ title: 'PV1 Input Power', val: '900', unit: 'W' }, { title: 'AC output active power', val: '300', unit: 'W' }, { title: 'Battery Capacity', val: '80', unit: '%' }, { title: 'Today generation', val: '6400', unit: 'Wh' }], n('2026-12-17 12:00:00'));
  assert.equal(live.made.todayKwh, 6.4);
  const p = composePlan({ settings: settings(), now: n('2026-12-17 12:00:00'), today: [], yesterday: [], dayBefore: [], live: live.sample, forecast: null, location: null, weatherError: null, made: live.made });
  assert.equal(p.made?.todayKwh, 6.4);
  assert.equal(composePlan({ settings: settings(), now: n('2026-12-17 12:00:00'), today: [], yesterday: [], dayBefore: [], live: null, forecast: null, location: null, weatherError: null, made: countersOf([]) }).made, null);
  // Plug states: only "offline" is offline.
  const local = () => n('2026-12-17 15:20:00'), t = new MockTransport(local);
  for (const [status, online] of [[0, true], [1, false], [2, true], [3, true], [4, true]] as const) {
    const inv = new InverterClient({ call: async (a, q) => { const r = await t.call(a, q); if (a === 'queryCollectors') r.collector[0].status = status; return r; } }, () => 0, local);
    assert.equal((await inv.devices())[0].plugs[0].online, online, `status ${status}`);
  }
  // Signed text must survive the trip unchanged.
  assert.equal(pct("Ali's house (roof)!*"), 'Ali%27s%20house%20%28roof%29%21%2A');
  assert.equal(new URL(`https://x.test/?a=${pct("Ali's house")}`).search, '?a=Ali%27s%20house');
});

test('fixes from the review: held-back panels, grid charging, a locked battery, midnight, appliances, switching inverter', async () => {
  const P = await import('./planner.js'), { dateStr } = await import('./naive.js'), { detectLoads } = await import('./appliances.js'), { AlertCenter, evaluateAlerts } = await import('./alerts.js');
  const mk = (date: string, f: (m: number) => Partial<import('./planner.js').Sample>, from = 0, to = 1440) => Array.from({ length: (to - from) / 5 }, (_, k) => { const m = from + k * 5; return { ts: n(`${date} 00:00:00`) + m * 60, pvW: 0, loadW: 300, battPct: 60, loadPct: null, gridV: 230, onBattery: true, ...f(m) } as import('./planner.js').Sample; });
  const fc = (day0: number, days: number) => Array.from({ length: 24 * days }, (_, k) => { const h = k % 24; return { time: day0 + k * 3600, radiationWm2: h >= 8 && h <= 16 ? 700 : 0, cloudPct: 5, tempC: 15 }; });

  // Panels held back on utility-first with a full battery are not weak panels.
  const d0 = n('2026-12-10 00:00:00'), s5 = settings({ panelKw: 5, performanceRatio: 0.75 });
  const idle = [0, 1, 2, 3, 4, 5, 6].map((d) => mk(dateStr(d0 + d * 86400), (m) => ({ pvW: m >= 480 && m < 1020 ? 150 : 0, battPct: 100, chargeW: 0, onBattery: false }))).reverse();
  const now = d0 + 7 * 86400 + 6 * 3600;
  assert.equal(P.learnYield(idle, fc(d0, 9), now).overall, null);
  assert.equal(P.calibrate(idle, fc(d0, 9), s5, now), 1, 'nothing to judge by, so no verdict');
  assert.equal(P.dayYield(idle[0], fc(d0, 9)), null);

  // WAPDA that fills the battery is WAPDA too.
  const charging = mk('2026-12-10', () => ({ onBattery: false, loadW: 400, chargeW: 816 }), 0, 360);
  const rep = P.analyzeDay(charging, settings(), '2026-12-10');
  assert.ok(Math.abs(rep.gridKwhEst - 7.3) < 0.15, `grid ${rep.gridKwhEst}`);
  assert.equal(P.gridOf({ ...charging[0], pvW: 900 }), 400, 'not when the sun is doing the filling');

  // Held on WAPDA until recharged: sunny hours still draw from WAPDA until then.
  const t0 = n('2026-12-25 06:00:00'), hazy = Array.from({ length: 24 }, (_, k) => ({ time: t0 + k * 3600, radiationWm2: k >= 2 && k <= 10 ? 420 : 0, cloudPct: 60, tempC: 12 }));
  const sim = P.simulate(t0, 30, hazy, new Array(24).fill(600), 1, settings({ panelKw: 3, batteryKwh: 5 }), 12, { returnPct: 97, locked: true });
  const free = sim.findIndex((h) => h.gridW === 0);
  assert.ok(free >= 4, `WAPDA carries the house until the battery is back up, not from the first sunny hour (freed at hour ${free})`);
  assert.ok(sim.slice(0, free).every((h) => h.gridW === 600) && sim[free - 1].socPct >= 97);

  // A stretch on WAPDA and a power cut that run through midnight are told whole.
  const base = { settings: settings(), live: null, forecast: null, location: null, weatherError: null, dayBefore: [] };
  const plan = composePlan({ ...base, now: n('2026-12-26 00:22:00'), yesterday: mk('2026-12-25', (m) => ({ onBattery: m < 19 * 60, battPct: 30 })), today: mk('2026-12-26', () => ({ onBattery: false, battPct: 30 }), 0, 25) });
  const told = evaluateAlerts(plan, n('2026-12-26 00:22:00')).find((a) => a.key.startsWith('wapda-now'))!;
  assert.match(told.text, /On WAPDA for 5\.[2-5] hours/);
  const cut = composePlan({ ...base, now: n('2026-12-26 00:22:00'), yesterday: mk('2026-12-25', (m) => ({ gridV: m >= 23 * 60 ? 0 : 230 })), today: mk('2026-12-26', () => ({ gridV: 0 }), 0, 25) });
  const out = evaluateAlerts({ ...cut, latest: { ...cut.latest!, gridUp: false } }, n('2026-12-26 00:22:00')).find((a) => a.key.startsWith('outage:'))!;
  assert.equal(out.key, 'outage:2026-12-25 23:00', 'the same cut as before midnight, so it is not announced again');
  assert.match(out.text, /went off at 23:00/);

  // The reason for being on WAPDA follows the battery as it is now.
  const recharged = composePlan({ ...base, now: n('2026-12-25 13:02:00'), yesterday: [], today: mk('2026-12-25', (m) => ({ onBattery: m < 120, battPct: m < 120 ? 26 : Math.min(90, 25 + (m - 120) / 8), pvW: m > 480 ? 1500 : 0 }), 0, 780) });
  assert.ok(!/down to 90%/.test(recharged.hero.body), recharged.hero.body);

  // Appliances: one that comes on at once and goes off in two halves is not "still running" all day.
  const halves = mk('2026-12-10', (m) => ({ loadW: m >= 480 && m < 540 ? 1500 : m >= 540 && m < 600 ? 900 : 300 }));
  const loads = detectLoads(halves);
  assert.ok(loads.length >= 1 && loads.every((e) => !e.ongoing && e.kwh < 2.5), JSON.stringify(loads.map((e) => [e.start, e.end, e.kwh, e.ongoing])));
  const still = detectLoads(mk('2026-12-10', (m) => ({ loadW: m >= 600 ? 1500 : 300 }), 0, 720));
  assert.ok(still.some((e) => e.ongoing), 'one that really is still on is still called so');

  // Switching inverter: an answer asked for before the switch is not kept as the new inverter's.
  const local = () => n('2026-12-17 15:20:00'), t = new MockTransport(local);
  let release: () => void = () => {}, calls = 0;
  const inv = new InverterClient({ call: async (a, q) => { if (a === 'queryDeviceDataOneDay' && q!.date === '2026-12-10') { calls++; if (calls === 1) await new Promise<void>((r) => { release = r; }); } return t.call(a, q); } }, () => 0, local);
  const slow = inv.history('2026-12-10');
  await new Promise((r) => setTimeout(r, 20));
  inv.forget(); release(); await slow;
  await inv.history('2026-12-10');
  assert.equal(calls, 2, 'asked again after the switch');
  const center = new AlertCenter(), p1 = composePlan({ ...base, now: n('2026-12-25 12:00:00'), yesterday: [], today: [], setup: { 'Battery bulk voltage': '56.4' } });
  await center.process(p1, n('2026-12-25 12:00:00'));
  const fired = await center.process({ ...p1, settings: { ...p1.settings, device: 'other' }, watch: { ...p1.watch, setup: { 'Battery bulk voltage': '28.2' } } }, n('2026-12-25 12:15:00'));
  assert.ok(!fired.some((e) => /setting was changed/.test(e.title)), 'another inverter, not a changed setting');

  // A day the platform has nothing for is an empty day, not an error.
  const none = new InverterClient({ call: async (a, q) => { if (a === 'queryDeviceDataOneDay') { const { ApiError } = await import('./transport.js'); throw new ApiError('queryDeviceDataOneDay: ERR_NO_RECORD'); } return t.call(a, q); } }, () => 0, local);
  assert.deepEqual(await none.history('2026-06-01'), []);
});
