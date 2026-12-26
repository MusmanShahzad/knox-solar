/**
 * What the app can work out about the system by itself, so people do not have to look it up.
 * The inverter's size is reported exactly. The panel size is whatever was entered in Knox, or else judged from the best
 * output seen. No Knox reading gives the battery's capacity, so it is estimated from the energy that moves per percent.
 */
import { durationsH, type Sample } from './planner.js';
import { plainName, type PlantInfo, type Readings } from './inverter.js';

export interface Suggested {
  panelKw?: number; batteryKwh?: number; inverterKw?: number; city?: string;
  /** Which of these are estimates rather than reported values. */
  estimated: string[];
}

const round = (v: number, step: number) => Math.round(v / step) * step;

/** kWh, from stretches where the level moved at least 20 points one way. Null when the readings cannot tell. */
export function batteryKwhFrom(days: Sample[][]): number | null {
  const found: Array<{ kwh: number; swing: number }> = [];
  for (const d of days) {
    const s = d.filter((x) => x.battPct !== null && x.chargeW != null && x.dischargeW != null);
    if (s.length < 30) continue;
    const dt = durationsH(s), lo = s.reduce((a, x, i) => (x.battPct! < s[a].battPct! ? i : a), 0), hi = s.reduce((a, x, i) => (x.battPct! > s[a].battPct! ? i : a), 0);
    const [a, b] = lo < hi ? [lo, hi] : [hi, lo], swing = Math.abs(s[hi].battPct! - s[lo].battPct!);
    if (swing < 20) continue;
    let wh = 0;
    for (let k = a; k < b; k++) wh += (s[k].chargeW! - s[k].dischargeW!) * dt[k];
    // Charging loses a little on the way in; discharging delivers a little less than was stored.
    const kwh = (lo < hi ? wh * 0.95 : -wh / 0.95) / 1000 / (swing / 100);
    if (kwh >= 0.5 && kwh <= 200) found.push({ kwh, swing });
  }
  if (!found.length) return null;
  // Deep cycles say the most: a small swing near the top is mostly the level reading jumping about.
  const deep = Math.max(...found.map((f) => f.swing)), best = found.filter((f) => f.swing >= 0.7 * deep).map((f) => f.kwh).sort((x, y) => x - y);
  const mid = best[Math.floor((best.length - 1) / 2)];
  return round(mid, mid < 10 ? 0.5 : 1);
}

export function suggest(plant: PlantInfo | null, readings: Readings, days: Sample[][]): Suggested {
  const out: Suggested = { estimated: [] };
  // Watts, whichever unit the model reports in.
  const get = (...names: string[]) => { for (const n of names) for (const [k, r] of Object.entries(readings)) if (plainName(k) === n) { const v = Number(r.value); if (Number.isFinite(v) && v > 0) return /^kw$/i.test(r.unit.trim()) || v <= 100 ? v * 1000 : v; } return null; };
  const rated = get('acoutputratingactivepower', 'outputratingactivepower', 'nominaloutputactivepower', 'nonimaloutputactivepower', 'ratepower', 'ratedpower');
  if (rated) out.inverterKw = round(rated / 1000, 0.1);

  const peak = Math.max(0, ...days.flat().map((s) => s.pvW)) / 1000;
  const nominal = plant?.nominalPowerW ? (plant.nominalPowerW > 100 ? plant.nominalPowerW / 1000 : plant.nominalPowerW) : 0;
  // A plant size smaller than what the panels actually made was never filled in properly.
  if (nominal > 0 && nominal >= peak * 0.9) out.panelKw = round(nominal, 0.1);
  else if (peak >= 0.3) { out.panelKw = round(peak / 0.8, 0.1); out.estimated.push('panelKw'); }

  const batt = batteryKwhFrom(days);
  if (batt) { out.batteryKwh = batt; out.estimated.push('batteryKwh'); }
  if (plant?.city) out.city = plant.city;
  for (const k of ['panelKw', 'batteryKwh', 'inverterKw'] as const) if (out[k] !== undefined) out[k] = Math.round(out[k]! * 10) / 10;
  return out;
}
