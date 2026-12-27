/** The reader against recorded readings of about thirty inverter models: hybrids, off-grid units, three-phase, no battery, grid export. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { flowOf } from './flow.js';
import { parseHistory, parseLive } from './inverter.js';
import { kindOf, modeOf, parseControls } from './controls.js';
import { RECORDED } from './models.test-data.js';
import { composePlan, describe } from './plan.js';
import { n, settings } from './helpers.test-util.js';

const NOW = n('2026-11-10 12:01:00');
const live = (r: (typeof RECORDED)[number]) => parseLive(r.readings.map(([title, val, unit]) => ({ title, val, unit })), NOW);
const one = (code: number, pick: (r: (typeof RECORDED)[number]) => boolean = () => true) => { const r = RECORDED.find((x) => x.code === code && pick(x)); assert.ok(r, `no recording for ${code}`); return live(r!); };

test('every recorded model reads the same as when it was checked by hand', () => {
  assert.ok(RECORDED.length >= 25);
  let readable = 0;
  for (const r of RECORDED) {
    const s = live(r).sample;
    if (!r.expect) { assert.equal(s, null, `${r.code} has no power readings at all`); continue; }
    readable++;
    assert.ok(s, `${r.code} ${r.what} should be readable`);
    const got = { pvW: s.pvW, loadW: s.loadW, battPct: s.battPct, onBattery: s.onBattery, gridW: s.gridW ?? null, exportW: s.exportW ?? 0, pvOnly: !!s.pvOnly, battEst: !!s.battEst, chargeW: s.chargeW ?? null, dischargeW: s.dischargeW ?? null, strings: s.strings ?? null, phases: s.phases ?? null };
    assert.deepEqual(got, r.expect, `${r.code} ${r.what}`);
    assert.deepEqual(Object.fromEntries(Object.entries(flowOf(s)).filter(([, v]) => v).map(([k, v]) => [k, Math.round(v)])), r.flow, `${r.code} flow`);
    // Nothing impossible: no negative power, and the house is always fed by something.
    const f = flowOf(s);
    for (const [k, v] of Object.entries(f)) assert.ok(v >= 0, `${r.code} ${k}`);
    assert.ok(Math.abs(f.sunToHouse + f.batteryToHouse + f.wapdaToHouse - s.loadW) < 1.5, `${r.code} house adds up`);
    assert.ok(f.sunToHouse + f.sunToBattery + f.sunToWapda + f.unused <= s.pvW + 1, `${r.code} sun is not spent twice`);
  }
  assert.ok(readable >= RECORDED.length - 1, 'all but the one model that reports no power');
});

test('the different kinds of system, one of each', () => {
  // A battery hybrid that names its mode, running on battery at night.
  let s = one(2334).sample!;
  assert.deepEqual([s.loadW, s.battPct, s.onBattery, s.dischargeW], [563, 20, true, 628]);
  // Battery power with a sign: minus is giving, plus is taking when there is sun to take from.
  assert.equal(one(2490).sample!.dischargeW, 410);
  assert.deepEqual([one(2376).sample!.chargeW, one(2376).sample!.dischargeW], [76, 0]);
  // The same plus sign on a model with no spare sun means the battery is giving.
  assert.deepEqual([one(697).sample!.chargeW, one(697).sample!.dischargeW], [0, 147]);
  // Three phases added up, two strings listed.
  s = one(2548).sample!;
  assert.deepEqual([s.loadW, s.phases, s.strings], [330, [19, 118, 193], [0, 0]]);
  // Line mode: WAPDA runs the house and charges the battery.
  s = one(2428).sample!;
  assert.deepEqual([s.onBattery, flowOf(s).wapdaToHouse, flowOf(s).wapdaToBattery], [false, 185, 808]);
  // Selling to the grid: the spare sun goes to WAPDA, and the house is not "on WAPDA".
  s = one(6544).sample!;
  assert.deepEqual([s.exportW, s.onBattery, s.gridW, flowOf(s).sunToWapda], [750, true, 0, 681]);
  assert.deepEqual(one(2500).sample!.exportW, 20);
  // No battery: only what the panels make is known, in kW on the big ones.
  s = one(567).sample!;
  assert.deepEqual([s.pvOnly, s.pvW, s.loadW, s.battPct, s.strings], [true, 70, 70, null, [90, 0, 0, 0]]);
  assert.deepEqual([one(659).sample!.pvW, one(659).sample!.strings], [984, [726, 520]]);
  // No level from the inverter: judged from the voltage, and marked as a guess.
  assert.deepEqual([one(697).sample!.battPct, one(697).sample!.battEst], [38, true]);
  // A reading with no time of its own takes the time it was fetched.
  assert.equal(parseLive([{ title: 'AC output active power', val: '300', unit: 'W' }, { title: 'Battery Voltage', val: '50', unit: 'V' }], NOW).sample?.ts, NOW);
  assert.equal(parseLive([{ title: 'AC output active power', val: '300', unit: 'W' }, { title: 'Battery Voltage', val: '50', unit: 'V' }]).sample, null);
  // Kilowatts are not mistaken for watts, in live readings or in a day's history.
  assert.equal(parseLive([{ title: 'PV Power', val: '3.2', unit: 'kW' }, { title: 'Load Power', val: '1.5', unit: 'kW' }, { title: 'Battery SOC', val: '60', unit: '%' }], NOW).sample?.pvW, 3200);
  const day = parseHistory({ title: [{ title: 'Timestamp' }, { title: 'PV Power', unit: 'kW' }, { title: 'Load Power', unit: 'kW' }, { title: 'Battery SOC', unit: '%' }, { title: 'Grid Power', unit: 'kW' }], row: [{ field: ['2026-11-10 12:00:00', '4.0', '1.0', '100', '-2.5'] }] });
  assert.deepEqual([day[0].pvW, day[0].loadW, day[0].exportW, flowOf(day[0]).sunToWapda], [4000, 1000, 2500, 2500]);
});

test('each kind of system is described and planned for as what it is', () => {
  assert.deepEqual(one(6544).shape, { battery: true, strings: 2, phases: 1, canExport: true });
  assert.deepEqual(one(2548).shape, { battery: true, strings: 2, phases: 3, canExport: false });
  assert.deepEqual(one(752).shape, { battery: false, strings: 3, phases: 1, canExport: true });
  assert.equal(describe(one(6544).shape!, settings({ inverterKw: 11 })), 'An 11 kW inverter with a battery, 2 strings of panels. It can send spare power back to WAPDA.');
  assert.match(describe(one(752).shape!, settings({ inverterKw: 0 })), /^An inverter without a battery, 3 strings of panels\. What the house does not use goes to WAPDA/);
  // A panels-only inverter: no battery size is asked for, and the headline is about the panels.
  const l = one(752), plan = composePlan({ settings: settings({ panelKw: 5, batteryKwh: 0 }), now: NOW, today: [l.sample!], yesterday: [], dayBefore: [], live: l.sample, forecast: null, location: null, weatherError: null, shape: l.shape });
  assert.deepEqual([plan.needsSetup, plan.hero.title, plan.latest?.pvOnly, plan.system?.battery], [[], 'The panels are giving 486 W', true, false]);
  assert.match(plan.hero.body, /no battery/);
  // A system that sells its spare says so in the headline.
  const e = one(6544), sold = composePlan({ settings: settings(), now: NOW, today: [e.sample!], yesterday: [], dayBefore: [], live: e.sample, forecast: null, location: null, weatherError: null, shape: e.shape });
  assert.match(sold.hero.body, /Spare power, 750 W, is going to WAPDA/);
  assert.equal(sold.latest?.exportW, 750);
});

test('priority settings are understood in every wording the models use', () => {
  for (const [l, m] of [['UTI', 'wapda'], ['SOL', 'solar'], ['SBU', 'battery'], ['SUB', 'solar'], ['SUF', 'feed'], ['Utility Solar Bat', 'wapda'], ['Solar Utility Bat', 'solar'], ['Solar Bat Utility', 'battery'], ['SBU first', 'battery'],
    ['Mains output is preferred', 'wapda'], ['Photovoltaic output is preferred', 'solar'], ['Priority from high to low,Photovoltaic > Battery > Mains', 'battery']] as const) assert.equal(modeOf('power', l), m, l);
  for (const [l, m] of [['Utility First', 'wapda'], ['PV First', 'solar'], ['PV Is At The Same Level As Utility', 'solarwapda'], ['Only PV', 'solaronly'], ['Solar + Utility', 'solarwapda'], ['Only Solar Charging Permitted', 'solaronly'], ['Solar priority', 'solar'],
    ['Solar and mains', 'solarwapda'], ['The mains and PV are charged together', 'solarwapda'], ['Only PV charging is allowed', 'solaronly'], ['Photovoltaic charging is preferred', 'solar'], ['CSO', 'solar'], ['SNU', 'solarwapda'], ['OSO', 'solaronly'], ['Soalr first', 'solar']] as const) assert.equal(modeOf('charge', l), m, l);
  for (const [id, name, kind] of [['cltd_set_output_priority', 'Output priority', 'power'], ['bse_eybond_read_43977', 'Main Output Priority', 'power'], ['bse_eybond_read_43978', 'Secondary Output Priority', null], ['cltd_charging_priority', 'Charging priority', 'charge'], ['x', 'Charging Source Priority', 'charge'], ['bat_eybond_read_43987', 'Secondary Charging Priority', null]] as const) assert.equal(kindOf(id, name), kind, name);
  // Selling to the grid, parallel wiring and phase roles are never changed from the app.
  const cs = parseControls({ field: ['GRID-tie operation', 'GRID-tie current', 'Solar Feed To Grid', 'AC Output mode', 'Parallel mode'].map((name, i) => ({ id: `c${i}`, name, item: [{ key: '0', val: 'Off' }, { key: '1', val: 'On' }] })) });
  assert.deepEqual(cs.map((c) => c.level), [null, null, null, null, null]);
  const comeback = parseControls({ field: [{ id: 'bat_sp_battery_mode_voltage', name: 'Comeback battery mode voltage point (SBU priority)', item: [{ key: '1', val: '26.0V' }, { key: '2', val: '27.0V' }] }, { id: 'bat_sp_utility_mode_voltage', name: 'Comeback utility mode voltage point (SBU priority)', item: [{ key: '1', val: '22.0V' }, { key: '2', val: '23.0V' }] }] });
  assert.deepEqual(comeback.map((c) => [c.level, c.role]), [['advanced', 'return'], ['advanced', 'leave']]);
});
