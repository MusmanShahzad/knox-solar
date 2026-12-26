/** Where the electricity comes from and where it goes. Watts for a moment, kWh for a day. */
import type { Sample } from './planner.js';

export interface Flow {
  sunToHouse: number; sunToBattery: number; batteryToHouse: number; wapdaToHouse: number; wapdaToBattery: number;
  /** Sun the full battery has no room for. */
  unused: number;
}
export const FLOW_KEYS = ['sunToHouse', 'sunToBattery', 'batteryToHouse', 'wapdaToHouse', 'wapdaToBattery', 'unused'] as const;

/**
 * The inverter reports its mode, sun, house and (on most models) battery current; the paths follow from those.
 * In line mode WAPDA feeds the house and the sun goes to the battery.
 */
export function flowOf(s: Sample): Flow {
  const f: Flow = { sunToHouse: 0, sunToBattery: 0, batteryToHouse: 0, wapdaToHouse: 0, wapdaToBattery: 0, unused: 0 };
  const charge = s.chargeW ?? null;
  if (!s.onBattery) {
    f.wapdaToHouse = s.loadW;
    f.sunToBattery = s.pvW;
    // More going into the battery than the sun makes: WAPDA is charging it. Small differences are losses and rounding.
    if (charge !== null && charge - s.pvW > 60) f.wapdaToBattery = charge - s.pvW;
    return f;
  }
  f.sunToHouse = Math.min(s.pvW, s.loadW);
  f.batteryToHouse = s.loadW - f.sunToHouse;
  const spare = s.pvW - f.sunToHouse;
  if ((s.battPct ?? 0) >= 99) f.unused = spare; else f.sunToBattery = spare;
  return f;
}

/** Adds up a day of samples in kWh. `hours[i]` is how long sample i lasted. */
export function sumFlow(samples: Sample[], hours: number[]): Flow {
  const t: Flow = { sunToHouse: 0, sunToBattery: 0, batteryToHouse: 0, wapdaToHouse: 0, wapdaToBattery: 0, unused: 0 };
  samples.forEach((s, i) => { const f = flowOf(s); for (const k of FLOW_KEYS) t[k] += (f[k] * hours[i]) / 1000; });
  for (const k of FLOW_KEYS) t[k] = Math.round(t[k] * 100) / 100;
  return t;
}
