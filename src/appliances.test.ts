import test from 'node:test';
import assert from 'node:assert/strict';
import { detectLoads, guessAppliance } from './appliances.js';
import { n, sample } from './helpers.test-util.js';
import type { Sample } from './planner.js';

/** Build a day of 5-minute samples where the load is base + sum of (start,end,watts) windows (hours, decimal). */
function day(date: string, windows: Array<[number, number, number]>, opts: { base?: number; from?: number; to?: number; grid?: (h: number) => boolean } = {}): Sample[] {
  const out: Sample[] = [];
  const from = opts.from ?? 0, to = opts.to ?? 24;
  for (let k = Math.round(from * 12); k < Math.round(to * 12); k++) {
    const h = k / 12;
    let load = opts.base ?? 200;
    for (const [a, b, w] of windows) if (h >= a && h < b) load += w;
    const hh = String(Math.floor(h)).padStart(2, '0'), mm = String((k % 12) * 5).padStart(2, '0');
    out.push(sample(`${date} ${hh}:${mm}:00`, 0, load, 80, !(opts.grid?.(h) ?? false)));
  }
  return out;
}

test('finds a switch-on / switch-off pair with its size, length and energy', () => {
  const ev = detectLoads(day('2026-12-25', [[13, 15.5, 1000]]));
  assert.equal(ev.length, 1);
  assert.equal(ev[0].start, '13:00');
  assert.equal(ev[0].end, '15:30');
  assert.ok(Math.abs(ev[0].watts - 1000) <= 20, `${ev[0].watts}`);
  assert.ok(Math.abs(ev[0].minutes - 150) <= 5);
  assert.ok(Math.abs(ev[0].kwh - 2.5) < 0.1);
  assert.equal(ev[0].guess, 'AC / cooler');
  assert.equal(ev[0].ongoing, false);
});

test('several loads, overlapping ones, sorted by energy, small ones ignored', () => {
  const ev = detectLoads(day('2026-12-25', [[6.5, 7.2, 1800], [13, 15.5, 1000], [14, 14.5, 300], [10, 10.75, 2300], [14.25, 14.9, 800]]));
  const sizes = ev.map((e) => Math.round(e.watts / 100) * 100).sort((x, y) => x - y);
  assert.deepEqual(sizes, [800, 1000, 1800, 2300]);
  assert.ok(ev.every((e, i) => i === 0 || ev[i - 1].kwh >= e.kwh), 'largest energy first');
  assert.ok(!ev.some((e) => e.watts < 350), '300 W blip below the step threshold is ignored');
  assert.equal(ev.length, 4);
});

test('short blips (one reading) are not appliances', () => {
  const s = day('2026-12-25', []);
  s[40] = { ...s[40], loadW: 1800 };
  assert.deepEqual(detectLoads(s), []);
});

test('a load still running at the last reading is reported as ongoing', () => {
  const ev = detectLoads(day('2026-12-25', [[20, 24, 1500]], { to: 22 }));
  assert.equal(ev.length, 1);
  assert.equal(ev[0].ongoing, true);
  assert.equal(ev[0].start, '20:00');
  assert.ok(ev[0].minutes >= 120);
});

test('share of a load that ran on WAPDA', () => {
  const ev = detectLoads(day('2026-12-25', [[21, 23, 1200]], { grid: (h) => h >= 22 }));
  assert.equal(ev.length, 1);
  assert.ok(Math.abs(ev[0].onGridPct - 50) <= 8, `${ev[0].onGridPct}`);
});

test('a data hole is not read as everything switching off', () => {
  const s = [...day('2026-12-25', [[10, 20, 1500]], { from: 9, to: 12 }), ...day('2026-12-25', [[10, 20, 1500]], { from: 15, to: 17 })];
  const ev = detectLoads(s);
  assert.ok(ev.every((e) => e.watts > 1000));
  assert.ok(ev.length >= 1);
});

test('empty and tiny inputs are safe; guesses follow size and duration', () => {
  assert.deepEqual(detectLoads([]), []);
  assert.deepEqual(detectLoads(day('2026-12-25', [], { from: 0, to: 0.2 })), []);
  assert.equal(guessAppliance(2300, 45), 'Geyser / kettle / heater');
  assert.equal(guessAppliance(2300, 200), 'Large AC / heater');
  assert.equal(guessAppliance(1200, 20), 'Iron / microwave / kettle');
  assert.equal(guessAppliance(600, 40), 'Pump / washing machine');
  assert.equal(guessAppliance(400, 40), 'Small appliance');
});
