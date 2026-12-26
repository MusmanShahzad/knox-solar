import { parseNaive, Naive } from './naive.js';
import type { HourForecast, Sample, EnergySettings } from './planner.js';

export const n = (s: string): Naive => { const v = parseNaive(s); if (v === null) throw new Error(`bad time ${s}`); return v; };

export const settings = (o: Partial<EnergySettings> = {}): EnergySettings => ({
  panelKw: 5, batteryKwh: 5, inverterKw: 5, batteryFloorPct: 20, performanceRatio: 0.75, overloadPct: 80,
  tariffPerKwh: 0, device: '',
  latitude: null, longitude: null, city: '', ...o,
});

export function sample(ts: string, pvW: number, loadW: number, battPct: number, onBattery: boolean): Sample {
  return { ts: n(ts), pvW, loadW, battPct, loadPct: loadW / 50, gridV: onBattery ? 0 : 230, onBattery };
}

/** 5-minute samples for whole hours [from, to). */
export function series(date: string, from: number, to: number, f: (h: number) => [number, number, number, boolean]): Sample[] {
  const v: Sample[] = [];
  for (let h = from; h < to; h++) for (let m = 0; m < 60; m += 5) {
    const [pv, load, b, ob] = f(h);
    v.push(sample(`${date} ${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00`, pv, load, b, ob));
  }
  return v;
}

export function clearDay(date: string, scale = 1): HourForecast[] {
  return Array.from({ length: 24 }, (_, h) => ({
    time: n(`${date} ${String(h).padStart(2, '0')}:00:00`),
    radiationWm2: h >= 7 && h < 17 ? 1000 * Math.max(0, 1 - ((h - 12) / 5) ** 2) * scale : 0,
    cloudPct: scale < 0.5 ? 90 : 5,
    tempC: 25,
  }));
}
