/** Where the electricity comes from and where it goes. Watts for a moment, kWh for a day. */
import type { Sample } from './planner.js';

export interface Flow {
  sunToHouse: number; sunToBattery: number; batteryToHouse: number; wapdaToHouse: number; wapdaToBattery: number;
  /** Sun the full battery has no room for. */
  unused: number;
  /** Spare power sent back to WAPDA, on systems that do. */
  sunToWapda: number;
}
export const FLOW_KEYS = ['sunToHouse', 'sunToBattery', 'batteryToHouse', 'wapdaToHouse', 'wapdaToBattery', 'unused', 'sunToWapda'] as const;

/**
 * The inverter reports sun, house and battery current, and either its mode or enough to work out what WAPDA supplies;
 * the paths follow from those. On models with a line mode, WAPDA feeds the house there and the sun goes to the battery.
 */
export function flowOf(s: Sample): Flow {
  const f: Flow = { sunToHouse: 0, sunToBattery: 0, batteryToHouse: 0, wapdaToHouse: 0, wapdaToBattery: 0, unused: 0, sunToWapda: 0 };
  const charge = s.chargeW ?? null;
  // No battery and no house meter: the panels feed the house wiring, and that is all that is known.
  if (s.pvOnly) { f.sunToHouse = s.pvW; return f; }
  if (s.gridW === undefined && !s.onBattery) {
    f.wapdaToHouse = s.loadW;
    f.sunToBattery = s.pvW;
    // More going into the battery than the sun makes: WAPDA is charging it. Small differences are losses and rounding.
    if (charge !== null && charge - s.pvW > 60) f.wapdaToBattery = charge - s.pvW;
    return f;
  }
  // What WAPDA supplies goes to the house first: these inverters charge the battery from the sun when they can.
  const grid = s.gridW ?? 0;
  f.wapdaToHouse = Math.min(grid, s.loadW);
  f.sunToHouse = Math.min(s.pvW, s.loadW - f.wapdaToHouse);
  f.batteryToHouse = s.loadW - f.wapdaToHouse - f.sunToHouse;
  if (grid - f.wapdaToHouse >= 60) f.wapdaToBattery = grid - f.wapdaToHouse;
  let spare = s.pvW - f.sunToHouse;
  f.sunToWapda = Math.min(s.exportW ?? 0, spare);
  spare -= f.sunToWapda;
  // With a measured battery current, what goes in is known; a full battery makes the panels hold back instead.
  if (s.gridW !== undefined && charge !== null) f.sunToBattery = Math.max(0, Math.min(spare, charge - f.wapdaToBattery));
  else if ((s.battPct ?? 0) >= 99) f.unused = spare; else f.sunToBattery = spare;
  return f;
}

/** Adds up a day of samples in kWh. `hours[i]` is how long sample i lasted. */
export function sumFlow(samples: Sample[], hours: number[]): Flow {
  const t: Flow = { sunToHouse: 0, sunToBattery: 0, batteryToHouse: 0, wapdaToHouse: 0, wapdaToBattery: 0, unused: 0, sunToWapda: 0 };
  samples.forEach((s, i) => { const f = flowOf(s); for (const k of FLOW_KEYS) t[k] += (f[k] * hours[i]) / 1000; });
  for (const k of FLOW_KEYS) t[k] = Math.round(t[k] * 100) / 100;
  return t;
}
