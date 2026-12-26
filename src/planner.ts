/**
 * Pure solar-planning logic: no network, no clock, no files. Everything the
 * dashboard says ("WAPDA ran from 02:10 because the battery was flat",
 * "you're overdoing it", "run the geyser 11:00–14:00") is computed here from
 * inverter samples + a weather forecast, so it can be unit tested.
 */
import { Naive, dateStr, floorHour, fmtSlot, hhmm, hourOf, minuteOf, startOfDay } from './naive.js';

// ── Tunables ────────────────────────────────────────────────────────
const MAX_GAP_S = 900; // longest gap still treated as continuous data
const DEFAULT_STEP_S = 300; // inverter reports every 5 minutes
const CHARGE_EFF = 0.92;
const DISCHARGE_EFF = 0.92;
const SUN_W = 50; // below this PV power we call it "no sun"
const WINDOW_MIN_SPARE_W = 300; // spare solar worth planning a load around

// ── Settings ────────────────────────────────────────────────────────
export interface EnergySettings {
  /** Installed PV capacity, kW. */
  panelKw: number;
  /** Battery bank, kWh (24 V × 200 Ah = 4.8). */
  batteryKwh: number;
  /** Inverter rated AC output, kW. */
  inverterKw: number;
  /** Never plan to drain the battery below this %. */
  batteryFloorPct: number;
  /** Real-world PV efficiency (dust, heat, wiring): 0.3 – 1.0. */
  performanceRatio: number;
  /** "Overdoing it" threshold, % of inverter rating. */
  overloadPct: number;
  /** WAPDA price per kWh (Rs). 0 hides all money figures. */
  tariffPerKwh: number;
  latitude: number | null;
  longitude: number | null;
  city: string;
  /** Which inverter to follow when the account has several: "plug,devcode,devaddr,serial". Empty: the first. */
  device: string;
}

export const DEFAULT_SETTINGS: EnergySettings = {
  panelKw: 0,
  batteryKwh: 0,
  inverterKw: 0,
  batteryFloorPct: 20,
  performanceRatio: 0.75,
  overloadPct: 80,
  tariffPerKwh: 0,
  latitude: null,
  longitude: null,
  city: '',
  device: '',
};

function fix(v: unknown, lo: number, hi: number, dflt: number): number {
  const n = typeof v === 'string' ? parseFloat(v) : (v as number);
  return typeof n === 'number' && Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
}

/** Clamp untrusted input (a web form) into a valid settings object. */
export function sanitizeSettings(input: Partial<Record<keyof EnergySettings, unknown>> | null | undefined): EnergySettings {
  const i = input ?? {};
  const d = DEFAULT_SETTINGS;
  const lat = i.latitude === null || i.latitude === '' || i.latitude === undefined ? NaN : Number(i.latitude);
  const lon = i.longitude === null || i.longitude === '' || i.longitude === undefined ? NaN : Number(i.longitude);
  const coordsOk = Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
  return {
    panelKw: fix(i.panelKw, 0, 1000, d.panelKw),
    batteryKwh: fix(i.batteryKwh, 0, 10000, d.batteryKwh),
    inverterKw: fix(i.inverterKw, 0, 1000, d.inverterKw),
    batteryFloorPct: fix(i.batteryFloorPct, 0, 90, d.batteryFloorPct),
    performanceRatio: fix(i.performanceRatio, 0.3, 1, d.performanceRatio),
    overloadPct: fix(i.overloadPct, 30, 100, d.overloadPct),
    tariffPerKwh: fix(i.tariffPerKwh, 0, 1000, d.tariffPerKwh),
    latitude: coordsOk ? lat : null,
    longitude: coordsOk ? lon : null,
    city: typeof i.city === 'string' ? i.city.trim().slice(0, 80) : '',
    device: typeof i.device === 'string' && /^[\w,.-]{1,90}$/.test(i.device) ? i.device : '',
  };
}

export function missingForPlanning(s: EnergySettings): string[] {
  const m: string[] = [];
  if (!(s.panelKw > 0)) m.push('panelKw');
  if (!(s.batteryKwh > 0)) m.push('batteryKwh');
  return m;
}

// ── Samples ─────────────────────────────────────────────────────────
export interface Sample {
  ts: Naive;
  pvW: number;
  loadW: number;
  battPct: number | null;
  loadPct: number | null;
  gridV: number | null;
  /** true = load runs from battery/solar ("Battery Mode"); false = WAPDA/grid feeds it ("Line Mode"). */
  onBattery: boolean;
  /** Power going into the battery, when the inverter reports battery volts and amps. */
  chargeW?: number | null;
  /** Power coming out of the battery, when reported. */
  dischargeW?: number | null;
  /** Power taken from WAPDA, on models that mix sources instead of reporting a mode. */
  gridW?: number;
  battV?: number | null;
  /** The battery voltage at which the inverter goes back from WAPDA to the battery, when it reports one. */
  returnV?: number | null;
  /** The battery voltage at which it leaves the battery for WAPDA. */
  leaveV?: number | null;
  /** Power going back to the grid, on systems that sell their spare. */
  exportW?: number;
  /** An inverter with no battery that only reports what the panels make: loadW repeats pvW. */
  pvOnly?: boolean;
  /** Watts per string of panels and per phase of the house, when there are several. */
  strings?: number[];
  phases?: number[];
  /** The level was judged from the voltage because the inverter gives none. */
  battEst?: boolean;
}

/** Inverters that, once on WAPDA, hold the battery back until it has charged up again. */
export interface ReturnRule { returnPct: number; locked: boolean }

/** Watts from WAPDA. Models that only report a mode run the whole house from it in line mode. */
export const gridOf = (s: Sample): number => {
  if (s.gridW != null) return s.gridW;
  if (s.onBattery) return 0;
  // What charges the battery beyond what the sun gives also comes from WAPDA.
  const filling = Math.max(0, (s.chargeW ?? 0) - s.pvW);
  return s.loadW + (filling > 60 ? filling : 0);
};

/**
 * The longest silence still treated as continuous data. Most loggers report every five minutes; one that reports every
 * half hour is not full of holes, so the limit follows the data's own rhythm.
 */
export function gapCap(samples: Sample[]): number {
  const gaps: number[] = [], t = samples.map((s) => s.ts).sort((a, b) => a - b); // by time, whatever order they came in
  for (let i = 1; i < t.length; i++) { const g = t[i] - t[i - 1]; if (g > 0) gaps.push(g); }
  if (gaps.length < 3) return MAX_GAP_S;
  gaps.sort((a, b) => a - b);
  return Math.min(5400, Math.max(MAX_GAP_S, 3 * gaps[Math.floor(gaps.length / 2)]));
}

/** Hours each sample "owns": until the next sample, capped, and never past the end of its own day. */
export function durationsH(samples: Sample[]): number[] {
  const cap = gapCap(samples), step = Math.min(cap, Math.max(DEFAULT_STEP_S, cap / 3));
  return samples.map((s, i) => {
    const secs = i + 1 < samples.length ? samples[i + 1].ts - s.ts : step;
    return Math.min(Math.max(secs, 0), cap, startOfDay(s.ts) + 86400 - s.ts) / 3600;
  });
}

const r1 = (v: number) => Math.round(v * 10) / 10;
const r2 = (v: number) => Math.round(v * 100) / 100;

function fmtMinutes(m: number): string {
  const n = Math.round(m);
  return n >= 60 ? `${Math.floor(n / 60)}h ${String(n % 60).padStart(2, '0')}m` : `${n}m`;
}
function fmtHours(h: number): string { return fmtMinutes(h * 60); }

// ── Day analysis ────────────────────────────────────────────────────
export type Level = 'good' | 'info' | 'warn' | 'bad';
export interface Insight { level: Level; text: string }

export type SpanReason = 'battery_full_on_grid' | 'battery_low' | 'solar_shortfall' | 'grid_priority';

export interface GridSpan {
  start: string;
  end: string;
  minutes: number;
  avgLoadW: number;
  avgPvW: number;
  battStart: number | null;
  battEnd: number | null;
  kwh: number;
  reason: SpanReason;
}
export interface Outage { start: string; end: string; minutes: number; battStart: number | null; battEnd: number | null; kwh: number; ongoing: boolean }
export interface OverloadEvent { start: string; end: string; minutes: number; peakW: number; peakPct: number | null }
export interface HourStat { hour: number; avgLoadW: number; avgPvW: number; gridMinutes: number; samples: number; battPct: number | null }

export interface DayReport {
  date: string;
  samples: number;
  solarKwh: number;
  loadKwh: number;
  /** Energy the load drew while on WAPDA. A lower bound: WAPDA used to charge the battery isn't visible. */
  gridKwhEst: number;
  selfSufficiencyPct: number;
  gridMinutes: number;
  peakPvW: number;
  peakLoadW: number;
  batteryMinPct: number | null;
  batteryMaxPct: number | null;
  gridSpans: GridSpan[];
  overloadEvents: OverloadEvent[];
  /** Load-shedding: stretches with no WAPDA at the inverter. Null when this model does not report its input voltage. */
  outages: Outage[] | null;
  hourly: HourStat[];
  insights: Insight[];
}

function classifySpan(avgPv: number, battStart: number | null, battAvg: number | null, floor: number): SpanReason {
  if (battAvg !== null && battAvg >= 95 && avgPv > SUN_W) return 'battery_full_on_grid';
  if (battStart !== null && battStart <= floor + 10) return 'battery_low';
  if (battAvg !== null && battAvg >= floor + 25) return 'grid_priority';
  if (avgPv < SUN_W) return 'grid_priority';
  return 'solar_shortfall';
}

/** Contiguous runs where `pred` is true, not bridging data gaps. */
function runs(samples: Sample[], pred: (s: Sample) => boolean): Array<[number, number]> {
  const cap = gapCap(samples);
  const out: Array<[number, number]> = [];
  let i = 0;
  while (i < samples.length) {
    if (!pred(samples[i])) { i++; continue; }
    const start = i;
    while (i + 1 < samples.length && pred(samples[i + 1]) && samples[i + 1].ts - samples[i].ts <= cap) i++;
    out.push([start, i]);
    i++;
  }
  return out;
}

export function analyzeDay(samples: Sample[], s: EnergySettings, date: string): DayReport {
  const dt = durationsH(samples);
  let solarWh = 0, loadWh = 0, gridWh = 0, gridH = 0, peakPv = 0, peakLoad = 0;
  let bmin: number | null = null, bmax: number | null = null;
  const hLoad = new Array(24).fill(0), hPv = new Array(24).fill(0), hGrid = new Array(24).fill(0);
  const hTime = new Array(24).fill(0), hN = new Array(24).fill(0);
  const hBatt: Array<number | null> = new Array(24).fill(null);

  samples.forEach((p, i) => {
    const d = dt[i];
    solarWh += p.pvW * d;
    loadWh += p.loadW * d;
    if (!p.onBattery) { gridWh += gridOf(p) * d; gridH += d; }
    peakPv = Math.max(peakPv, p.pvW);
    peakLoad = Math.max(peakLoad, p.loadW);
    if (p.battPct !== null) {
      bmin = bmin === null ? p.battPct : Math.min(bmin, p.battPct);
      bmax = bmax === null ? p.battPct : Math.max(bmax, p.battPct);
    }
    const h = hourOf(p.ts);
    // A reading that runs past the end of its hour is shared out, so no hour holds more than sixty minutes.
    for (let left = d * 3600, at = p.ts; left > 0.5;) {
      const k = hourOf(at), part = Math.min(left, 3600 - (at % 3600)) / 3600;
      hLoad[k] += p.loadW * part; hPv[k] += p.pvW * part;
      if (!p.onBattery) hGrid[k] += part;
      hTime[k] += part;
      left -= part * 3600; at += part * 3600;
    }
    hN[h]++;
    if (p.battPct !== null) hBatt[h] = p.battPct; // level at the end of the hour
  });

  const gridSpans: GridSpan[] = runs(samples, (p) => !p.onBattery).map(([a, b]) => {
    let hrs = 0, lw = 0, pw = 0, gw = 0, bsum = 0, bcnt = 0;
    for (let k = a; k <= b; k++) {
      hrs += dt[k]; lw += samples[k].loadW * dt[k]; pw += samples[k].pvW * dt[k]; gw += gridOf(samples[k]) * dt[k];
      const bp = samples[k].battPct;
      if (bp !== null) { bsum += bp; bcnt++; }
    }
    const avgLoad = hrs > 0 ? lw / hrs : 0;
    const avgPv = hrs > 0 ? pw / hrs : 0;
    const battAvg = bcnt > 0 ? bsum / bcnt : null;
    return {
      start: hhmm(samples[a].ts),
      end: hhmm(samples[b].ts + Math.round(dt[b] * 3600)),
      minutes: r1(hrs * 60),
      avgLoadW: Math.round(avgLoad),
      avgPvW: Math.round(avgPv),
      battStart: samples[a].battPct,
      battEnd: samples[b].battPct,
      kwh: r2(gw / 1000),
      reason: classifySpan(avgPv, samples[a].battPct, battAvg, s.batteryFloorPct),
    };
  });

  const limitW = s.inverterKw > 0 ? (s.inverterKw * 1000 * s.overloadPct) / 100 : null;
  const isOver = (p: Sample) => (p.loadPct !== null && p.loadPct >= s.overloadPct) || (limitW !== null && p.loadW >= limitW);
  const outages: Outage[] | null = samples.some((p) => p.gridV !== null) ? runs(samples, (p) => p.gridV !== null && p.gridV < 100).map(([a, b]) => {
    let hrs = 0, wh = 0;
    for (let k = a; k <= b; k++) { hrs += dt[k]; wh += samples[k].loadW * dt[k]; }
    return { start: hhmm(samples[a].ts), end: hhmm(samples[b].ts + Math.round(dt[b] * 3600)), minutes: Math.round(hrs * 60), battStart: samples[a].battPct, battEnd: samples[b].battPct, kwh: r2(wh / 1000), ongoing: b === samples.length - 1 };
  }) : null;
  const overloadEvents: OverloadEvent[] = runs(samples, isOver).map(([a, b]) => {
    let hrs = 0, peakW = 0, peakPct: number | null = null;
    for (let k = a; k <= b; k++) {
      hrs += dt[k]; peakW = Math.max(peakW, samples[k].loadW);
      const lp = samples[k].loadPct;
      if (lp !== null) peakPct = peakPct === null ? lp : Math.max(peakPct, lp);
    }
    return {
      start: hhmm(samples[a].ts),
      end: hhmm(samples[b].ts + Math.round(dt[b] * 3600)),
      minutes: r1(hrs * 60),
      peakW: Math.round(peakW),
      peakPct,
    };
  });

  const hourly: HourStat[] = Array.from({ length: 24 }, (_, h) => ({
    hour: h,
    avgLoadW: hTime[h] > 0 ? Math.round(hLoad[h] / hTime[h]) : 0,
    avgPvW: hTime[h] > 0 ? Math.round(hPv[h] / hTime[h]) : 0,
    gridMinutes: r1(hGrid[h] * 60),
    samples: hN[h],
    battPct: hBatt[h],
  }));

  const selfSuff = loadWh > 0 ? Math.min(100, Math.max(0, (1 - gridWh / loadWh) * 100)) : 100;
  const report: DayReport = {
    date,
    samples: samples.length,
    solarKwh: r2(solarWh / 1000),
    loadKwh: r2(loadWh / 1000),
    gridKwhEst: r2(gridWh / 1000),
    selfSufficiencyPct: r1(selfSuff),
    gridMinutes: r1(gridH * 60),
    peakPvW: Math.round(peakPv),
    peakLoadW: Math.round(peakLoad),
    batteryMinPct: bmin,
    batteryMaxPct: bmax,
    gridSpans,
    overloadEvents,
    outages,
    hourly,
    insights: [],
  };
  report.insights = dayInsights(report, s);
  return report;
}

function dayInsights(r: DayReport, s: EnergySettings): Insight[] {
  const v: Insight[] = [];
  if (r.samples === 0) return [{ level: 'info', text: 'No readings recorded for this day yet.' }];

  if (r.gridMinutes < 1) {
    v.push({ level: 'good', text: `Zero WAPDA: solar + battery carried the full ${r.loadKwh.toFixed(1)} kWh load.` });
  } else {
    v.push({
      level: r.selfSufficiencyPct >= 90 ? 'info' : 'warn',
      text: `WAPDA fed the load for ${fmtMinutes(r.gridMinutes)} (~${r.gridKwhEst.toFixed(1)} kWh). Solar/battery covered ${Math.round(r.selfSufficiencyPct)}% of the load.`,
    });
  }
  const b0 = (g: GridSpan) => Math.round(g.battStart ?? 0);
  for (const g of r.gridSpans.filter((x) => x.minutes >= 10)) {
    switch (g.reason) {
      case 'battery_full_on_grid':
        v.push({ level: 'bad', text: `${g.start}–${g.end}: battery was full (${b0(g)}%) with solar available, yet the load ran on WAPDA. Set Output Source Priority to Solar/Battery first (SBU) so this stops.` });
        break;
      case 'battery_low':
        v.push({ level: 'warn', text: `${g.start}–${g.end}: battery was low (${b0(g)}%) so WAPDA took over at ~${g.avgLoadW} W for ${fmtMinutes(g.minutes)}.` });
        break;
      case 'solar_shortfall':
        v.push({ level: 'warn', text: `${g.start}–${g.end}: solar only gave ~${g.avgPvW} W against a ~${g.avgLoadW} W load, so WAPDA filled the gap (${fmtMinutes(g.minutes)}).` });
        break;
      default:
        v.push({ level: 'bad', text: `${g.start}–${g.end}: on WAPDA for ${fmtMinutes(g.minutes)} (~${g.avgLoadW} W) even though the battery had charge (${b0(g)}%). Check Output Source Priority / the battery-return voltage setting.` });
    }
  }
  for (const o of r.overloadEvents) {
    v.push({
      level: 'warn',
      text: `${o.start}–${o.end}: heavy load peaked at ${o.peakW} W${o.peakPct !== null ? ` (${Math.round(o.peakPct)}%)` : ''} for ${fmtMinutes(o.minutes)}, above your ${Math.round(s.overloadPct)}% limit.`,
    });
  }
  if (r.batteryMinPct !== null && r.batteryMinPct <= s.batteryFloorPct + 5) {
    v.push({ level: 'warn', text: `Battery bottomed out at ${Math.round(r.batteryMinPct)}%. Consider shifting night loads or adding capacity.` });
  }
  if (r.batteryMaxPct !== null && r.batteryMaxPct < 90 && r.solarKwh > 0.5) {
    v.push({ level: 'info', text: `Battery never got above ${Math.round(r.batteryMaxPct)}%: solar was fully used by the load, nothing left over.` });
  }
  return v;
}

/**
 * Average load (W) per hour of day across several days. `weights` (same order as `days`,
 * newest first) lets recent days count more. Hours with no data fall back to the overall
 * average (or 300 W).
 */
export function hourlyLoadProfile(days: Sample[][], weights: number[] = []): number[] {
  const sum = new Array(24).fill(0), time = new Array(24).fill(0);
  days.forEach((d, di) => {
    const w = weights[di] ?? 1;
    const dt = durationsH(d);
    d.forEach((p, i) => { const h = hourOf(p.ts); sum[h] += p.loadW * dt[i] * w; time[h] += dt[i] * w; });
  });
  const totalT = time.reduce((a, b) => a + b, 0);
  const overall = totalT > 0 ? sum.reduce((a, b) => a + b, 0) / totalT : 300;
  return sum.map((s, h) => (time[h] > 0 ? s / time[h] : overall));
}

// ── Weather → expected solar ────────────────────────────────────────
export interface HourForecast {
  /** Start of the hour the values describe (naive local). */
  time: Naive;
  radiationWm2: number;
  cloudPct: number;
  tempC: number;
  /** WMO weather code and chance of rain, when the weather service gives them. */
  code?: number;
  rainPct?: number;
}

/** Open-Meteo radiation at label T is the mean of the preceding hour, so shift back to the slot start. */
export function parseOpenMeteo(body: any): HourForecast[] {
  const h = body?.hourly;
  if (!h || !Array.isArray(h.time)) return [];
  const out: HourForecast[] = [];
  const num = (arr: any, i: number) => { const n = Number(arr?.[i]); return Number.isFinite(n) ? n : 0; };
  h.time.forEach((t: string, i: number) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(t));
    if (!m) return;
    const ts = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) / 1000 - 3600;
    out.push({
      time: ts,
      radiationWm2: Math.max(0, num(h.shortwave_radiation, i)),
      cloudPct: Math.min(100, Math.max(0, num(h.cloud_cover, i))),
      tempC: num(h.temperature_2m, i),
      ...(Array.isArray(h.weather_code) && Number.isFinite(Number(h.weather_code[i])) && h.weather_code[i] !== null ? { code: Number(h.weather_code[i]) } : {}),
      ...(Array.isArray(h.precipitation_probability) && h.precipitation_probability[i] !== null && Number.isFinite(Number(h.precipitation_probability[i])) ? { rainPct: Number(h.precipitation_probability[i]) } : {}),
    });
  });
  return out;
}

/** The sky over a stretch of hours in a few plain words, the way weather apps name a day. */
export function skyOf(hours: HourForecast[]): string {
  if (!hours.length) return '';
  const count = (lo: number, hi: number) => hours.filter((h) => h.code !== undefined && h.code >= lo && h.code <= hi).length;
  const cloud = hours.reduce((a, h) => a + h.cloudPct, 0) / hours.length, share = (n: number) => n / hours.length;
  if (count(95, 99) >= 1) return 'Thunderstorms';
  if (share(count(71, 77) + count(85, 86)) >= 0.25) return 'Snow';
  if (share(count(61, 67) + count(80, 82)) >= 0.25) return 'Rain';
  if (count(51, 67) + count(80, 82) >= 2) return cloud >= 60 ? 'Cloudy with some rain' : 'Sun with a chance of rain';
  if (share(count(45, 48)) >= 0.4) return 'Fog';
  const fog = count(45, 48) >= 2 ? ', fog at first' : '';
  return `${cloud < 20 ? 'Sunny' : cloud < 45 ? 'Mostly sunny' : cloud < 70 ? 'Partly cloudy' : 'Cloudy'}${fog}`;
}

/** The weather of one calendar day, for showing beside what the panels made. */
export interface DayWeather { sky: string; tMax: number; tMin: number; rainPct: number | null; cloudPct: number; sunKwhM2: number }
export function weatherOf(fc: HourForecast[], date: string): DayWeather | null {
  const day = fc.filter((f) => dateStr(f.time) === date);
  if (day.length < 20) return null;
  const light = day.filter((f) => hourOf(f.time) >= 7 && hourOf(f.time) <= 17), rain = light.map((f) => f.rainPct).filter((v): v is number => v !== undefined);
  return {
    sky: skyOf(light), tMax: Math.round(Math.max(...day.map((f) => f.tempC))), tMin: Math.round(Math.min(...day.map((f) => f.tempC))),
    rainPct: rain.length ? Math.round(Math.max(...rain)) : null, cloudPct: Math.round(light.reduce((a, f) => a + f.cloudPct, 0) / Math.max(1, light.length)),
    sunKwhM2: r2(day.reduce((a, f) => a + f.radiationWm2, 0) / 1000),
  };
}

/** A full battery makes the inverter hold the panels back, so what they give then says nothing about the sun. */
const heldBack = (p: Sample) => !p.pvOnly && !p.exportW && (p.battPct ?? 0) >= 96 && (p.chargeW ?? 0) < 60;

/**
 * What these panels really give per unit of sunshine, learned from their own recent days: watts per W/m², for each hour of
 * the day (roof direction and shade make mornings and afternoons differ) and overall. Hours when the panels were held back
 * are left out. Null until there is enough to go on.
 */
export interface Learned { perHour: Array<number | null>; overall: number | null; points: number }
export function learnYield(days: Sample[][], fc: HourForecast[], now: Naive): Learned {
  const byHour = new Map<number, { w: number; h: number; held: number; n: number }>();
  for (const day of days) {
    const dt = durationsH(day);
    day.forEach((p, i) => {
      const e = byHour.get(floorHour(p.ts)) ?? { w: 0, h: 0, held: 0, n: 0 };
      e.n++;
      if (heldBack(p)) e.held++; else { e.w += p.pvW * dt[i]; e.h += dt[i]; }
      byHour.set(floorHour(p.ts), e);
    });
  }
  const perHour: number[][] = Array.from({ length: 24 }, () => []), all: number[] = [];
  for (const f of fc) {
    const a = byHour.get(f.time);
    if (f.time >= floorHour(now) || f.radiationWm2 < 80 || !a || a.h < 0.4 || a.held > a.n / 2) continue;
    const ratio = a.w / a.h / f.radiationWm2;
    if (!(ratio > 0.05 && ratio < 60)) continue;
    perHour[hourOf(f.time)].push(ratio); all.push(ratio);
  }
  const median = (v: number[]) => { const s = [...v].sort((x, y) => x - y); return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };
  return { perHour: perHour.map((v) => (v.length >= 2 ? median(v) : null)), overall: all.length >= 6 ? median(all) : null, points: all.length };
}
/** The forecast rewritten so that the usual formula gives what was learned. */
export function applyLearned(fc: HourForecast[], l: Learned, s: EnergySettings): HourForecast[] {
  const base = s.panelKw * s.performanceRatio;
  if (l.overall === null || !(base > 0)) return fc;
  return fc.map((f) => ({ ...f, radiationWm2: f.radiationWm2 * Math.min(4, Math.max(0.15, (l.perHour[hourOf(f.time)] ?? l.overall!) / base)) }));
}
/** One number for a day: what the panels gave per unit of strong sunshine, when nothing held them back. */
export function dayYield(day: Sample[], fc: HourForecast[]): number | null {
  const sun = new Map(fc.filter((f) => f.radiationWm2 >= 300).map((f) => [f.time, f.radiationWm2]));
  const r = day.filter((p) => !heldBack(p) && sun.has(floorHour(p.ts)) && p.pvW > 0).map((p) => p.pvW / sun.get(floorHour(p.ts))!).sort((x, y) => x - y);
  return r.length >= 8 ? Math.round(r[Math.floor(r.length / 2)] * 1000) / 1000 : null;
}
/** Are the panels giving less in the same sunshine than they used to? Needs a couple of weeks of its own history. */
export interface PanelHealth { days: number; recent: number | null; usual: number | null; dropPct: number | null }
export function panelHealth(perf: Array<[string, number]>): PanelHealth {
  // Six weeks at most: over a longer time the sun's own height changes what tilted panels give, and that is not dust.
  const v = [...perf].sort((a, b) => (a[0] < b[0] ? -1 : 1)).slice(-45), last = v.slice(-3).map((x) => x[1]), before = v.slice(0, -3).map((x) => x[1]).sort((a, b) => b - a);
  if (last.length < 3 || before.length < 5) return { days: v.length, recent: null, usual: null, dropPct: null };
  // "Usual" is what they gave on their better days: the top third, which dust has not touched.
  const top = before.slice(0, Math.max(2, Math.ceil(before.length / 3))), usual = top.reduce((a, b) => a + b, 0) / top.length, recent = [...last].sort((a, b) => a - b)[1];
  // All three recent days must be down, so one hazy day does not raise the alarm.
  const down = last.every((x) => x < usual * 0.9);
  return { days: v.length, recent, usual, dropPct: down ? Math.round((1 - recent / usual) * 100) : 0 };
}

export function expectedPvW(f: HourForecast, s: EnergySettings): number {
  return s.panelKw * 1000 * (f.radiationWm2 / 1000) * s.performanceRatio;
}

/**
 * Real panel output ÷ model output over every finished hour in the supplied days
 * (today + recent days, so it is meaningful even early in the morning). Clamped
 * 0.3–1.6; 1.0 until there is enough sun to judge. Hours with patchy data are skipped.
 */
export function calibrate(days: Sample[][], fc: HourForecast[], s: EnergySettings, now: Naive): number {
  const actual = new Map<number, { wh: number; h: number }>();
  for (const day of days) {
    const dt = durationsH(day);
    day.forEach((p, i) => {
      if (heldBack(p)) return; // panels the inverter is holding back say nothing about the panels
      const k = floorHour(p.ts);
      const e = actual.get(k) ?? { wh: 0, h: 0 };
      e.wh += p.pvW * dt[i]; e.h += dt[i];
      actual.set(k, e);
    });
  }
  const thisHour = floorHour(now);
  let exp = 0, act = 0;
  for (const f of fc) {
    if (f.time >= thisHour) continue; // only fully finished hours
    const a = actual.get(f.time);
    if (!a || a.h < 0.5) continue; // not enough readings in that hour
    exp += expectedPvW(f, s);
    act += a.wh / a.h; // mean W over the covered part of the hour = Wh for a full hour
  }
  return exp < 300 ? 1 : Math.min(1.6, Math.max(0.3, act / exp));
}

// ── Battery / solar simulation ──────────────────────────────────────
export interface SimHour {
  time: string; // "YYYY-MM-DD HH:00"
  hour: number;
  pvW: number;
  loadW: number;
  socPct: number;
  /** WAPDA power needed this hour (W). */
  gridW: number;
  /** Solar nothing can use (battery full, load covered), W. */
  spareW: number;
  cloudPct: number;
  /** The sky that hour: sun height in degrees, the weather, the temperature. */
  alt?: number;
  sky?: string | null;
  tempC?: number | null;
}

export function simulate(now: Naive, socNow: number, fc: HourForecast[], profile: number[], calib: number, s: EnergySettings, hours: number, rule: ReturnRule | null = null): SimHour[] {
  let locked = rule?.locked ?? false;
  const battWh = s.batteryKwh * 1000;
  if (!(battWh > 0)) return [];
  const floor = s.batteryFloorPct;
  let soc = Math.min(100, Math.max(0, socNow));
  const slot0 = floorHour(now);
  const byTime = new Map(fc.map((f) => [f.time, f]));
  const out: SimHour[] = [];
  for (let k = 0; k < hours; k++) {
    const slot = slot0 + k * 3600;
    const frac = k === 0 ? Math.max(0.1, 1 - (minuteOf(now) + (now % 60) / 60) / 60) : 1;
    const f = byTime.get(slot);
    const pv = f ? expectedPvW(f, s) * calib : 0;
    const load = profile[hourOf(slot)];
    const net = pv - load;
    let gridW = 0, spareW = 0;
    if (locked) {
      // Held on WAPDA until the battery has charged back up: the sun fills it, WAPDA carries the house.
      const chargeWh = pv * frac * CHARGE_EFF, roomWh = ((100 - soc) / 100) * battWh, stored = Math.min(chargeWh, roomWh);
      soc += (stored / battWh) * 100;
      spareW = (chargeWh - stored) / CHARGE_EFF / frac;
      gridW = load;
      if (!rule || soc >= rule.returnPct) locked = false;
    } else if (net >= 0) {
      const chargeWh = net * frac * CHARGE_EFF;
      const roomWh = ((100 - soc) / 100) * battWh;
      const stored = Math.min(chargeWh, roomWh);
      soc += (stored / battWh) * 100;
      if (rule && soc >= rule.returnPct) locked = false;
      spareW = (chargeWh - stored) / CHARGE_EFF / frac;
    } else {
      const needWh = -net * frac;
      const availWh = (Math.max(0, soc - floor) / 100) * battWh;
      const drawn = Math.min(needWh / DISCHARGE_EFF, availWh);
      if (rule && drawn >= availWh && needWh / DISCHARGE_EFF > availWh) locked = true; // reached the reserve: stays on WAPDA until recharged
      soc -= (drawn / battWh) * 100;
      gridW = (needWh - drawn * DISCHARGE_EFF) / frac;
      if (gridW < 1) gridW = 0;
    }
    out.push({
      time: fmtSlot(slot),
      hour: hourOf(slot),
      pvW: Math.round(pv),
      loadW: Math.round(load),
      socPct: r1(Math.min(100, Math.max(0, soc))),
      gridW: Math.round(gridW),
      spareW: spareW < 1 ? 0 : Math.round(spareW),
      cloudPct: f ? Math.round(f.cloudPct) : 0,
    });
  }
  return out;
}

export interface SolarWindow { start: string; end: string; minSpareW: number; avgSpareW: number }

function slotEnd(t: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(t);
  if (!m) return t;
  return fmtSlot(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) / 1000 + 3600);
}

/** "today" / "tomorrow" / date, relative to `now`. */
export function dayWord(slot: string, now: Naive): string {
  const d = slot.slice(0, 10);
  if (d === dateStr(now)) return 'today';
  if (d === dateStr(now + 86400)) return 'tomorrow';
  return d;
}
const hm = (slot: string) => slot.split(' ')[1] ?? slot;
const when = (slot: string, now: Naive) => `${dayWord(slot, now)} ${hm(slot)}`;

/** Runs of hours with spare solar: the best time for the AC, geyser, pump, iron or washing machine. */
export function freeSolarWindows(sim: SimHour[]): SolarWindow[] {
  const out: SolarWindow[] = [];
  let i = 0;
  while (i < sim.length) {
    if (sim[i].spareW < WINDOW_MIN_SPARE_W) { i++; continue; }
    const start = i;
    while (i + 1 < sim.length && sim[i + 1].spareW >= WINDOW_MIN_SPARE_W) i++;
    const run = sim.slice(start, i + 1);
    out.push({
      start: run[0].time,
      end: slotEnd(run[run.length - 1].time),
      minSpareW: Math.min(...run.map((h) => h.spareW)),
      avgSpareW: Math.round(run.reduce((a, h) => a + h.spareW, 0) / run.length),
    });
    i++;
  }
  return out;
}

// ── Right-now assessment ────────────────────────────────────────────
export type Status = 'ok' | 'warn' | 'critical';
export interface Assessment {
  status: Status;
  headline: string;
  details: string[];
  /** Watts too much being drawn to reach the next sun on the battery alone (0 = fine). */
  overByW: number;
  runwayHours: number | null;
  /** First hour WAPDA is predicted to be needed, "YYYY-MM-DD HH:00". */
  firstGridHour: string | null;
}

/**
 * Judge by the forecast (usual loads + expected sun), not by one momentary spike.
 * Only speaks up when WAPDA is predicted within the next 8 hours.
 */
function forecastShortfall(sim: SimHour[], firstGrid: SimHour | null, s: EnergySettings, soc: number | null, now: Naive, prefix: string, trimW?: number | null): { status: Status; headline: string; overBy: number } | null {
  if (!firstGrid) return null;
  const idx = sim.indexOf(firstGrid);
  if (idx > 8) return null;
  let end = idx;
  while (end + 1 < sim.length && sim[end + 1].gridW >= 50) end++;
  const shortWh = sim.slice(idx, end + 1).reduce((a, h) => a + h.gridW, 0);
  const spanH = end + 1; // from now until the sun carries the load again
  const overBy = trimW ?? Math.max(1, Math.round(shortWh / spanH));
  const status: Status = idx <= 1 || (soc !== null && soc <= s.batteryFloorPct + 5) ? 'critical' : 'warn';
  return {
    status, overBy,
    headline: `${prefix}: WAPDA will be needed from ${when(firstGrid.time, now)} (~${(shortWh / 1000).toFixed(1)} kWh short before the sun carries the load again). Trim about ${overBy} W on average to stay solar-only.`,
  };
}

/**
 * Smallest constant cut (W), from now on, that lets the battery bridge the next WAPDA stretch.
 * Found by re-running the simulation, so solar that would be wasted anyway is not counted as saved.
 * null when there is no such stretch or no cut can avoid it (the house never goes below 80 W).
 */
export function trimToAvoidGrid(now: Naive, soc: number, fc: HourForecast[], profile: number[], calib: number, s: EnergySettings, sim: SimHour[], rule: ReturnRule | null = null): number | null {
  const first = sim.findIndex((h) => h.gridW >= 50);
  if (first < 0) return null;
  let end = first;
  while (end + 1 < sim.length && sim[end + 1].gridW >= 50) end++;
  const clean = (cut: number) => simulate(now, soc, fc, profile.map((w) => Math.max(Math.min(w, 80), w - cut)), calib, s, end + 1, rule).every((h) => h.gridW < 50);
  let lo = 0, hi = Math.max(...profile);
  if (!clean(hi)) return null;
  while (hi - lo > 5) { const mid = (lo + hi) / 2; if (clean(mid)) hi = mid; else lo = mid; }
  return Math.ceil(hi);
}

export function assess(latest: Sample | null, sim: SimHour[], s: EnergySettings, profile: number[] | null = null, nowT?: Naive, trimW?: number | null): Assessment {
  const details: string[] = [];
  const firstGrid = sim.find((h) => h.gridW >= 50) ?? null;
  const gridKwh = sim.reduce((a, h) => a + h.gridW, 0) / 1000;
  const firstGridHour = firstGrid ? firstGrid.time : null;

  if (!latest) {
    return { status: 'ok', headline: 'Waiting for inverter data.', details, overByW: 0, runwayHours: null, firstGridHour };
  }
  const p = latest;
  const now = nowT ?? p.ts;
  const soc = p.battPct;
  const usableWh = soc !== null ? (Math.max(0, soc - s.batteryFloorPct) / 100) * s.batteryKwh * 1000 * DISCHARGE_EFF : 0;

  let status: Status = 'ok';
  let headline: string;
  let overBy = 0;
  let runway: number | null = null;

  if (!p.onBattery) {
    status = 'warn';
    if (soc !== null && soc >= 95 && p.pvW > SUN_W) {
      headline = `Running on WAPDA with a full battery and ${Math.round(p.pvW)} W of solar. Switch Output Source Priority to Solar/Battery first.`;
    } else if (p.pvW >= p.loadW && p.pvW > SUN_W) {
      headline = `Solar (${Math.round(p.pvW)} W) could cover the ${Math.round(p.loadW)} W load, but WAPDA is feeding it. Check the inverter priority.`;
    } else {
      headline = `WAPDA is feeding the ${Math.round(p.loadW)} W load right now.`;
    }
  } else if (p.pvW >= p.loadW) {
    headline = `On solar: ${Math.round(p.pvW)} W in vs ${Math.round(p.loadW)} W load. The surplus is charging the battery.`;
    const f = forecastShortfall(sim, firstGrid, s, soc, now, 'Heads-up', trimW);
    if (f) ({ status, headline, overBy } = f);
  } else {
    const deficit = p.loadW - p.pvW;
    if (usableWh <= 0 && s.batteryKwh > 0 && soc !== null) {
      status = 'critical';
      headline = 'Battery is at its reserve limit. WAPDA will take over any moment.';
    } else if (usableWh <= 0) {
      // Size or level not known: nothing can be said about how long it lasts.
      headline = soc === null ? 'On battery. The inverter does not report its level.' : `On battery, ${Math.round(soc)}% left.`;
    } else {
      runway = r1(usableWh / deficit);
      const f = firstGrid ? forecastShortfall(sim, firstGrid, s, soc, now, 'Overdoing it', trimW) : null;
      if (f) {
        ({ status, headline, overBy } = f);
      } else if (firstGrid) {
        headline = `On battery, ${Math.round(soc ?? 0)}% left: fine for now. If today's pattern repeats, WAPDA is needed from ${when(firstGrid.time, now)}.`;
      } else if (sim.length > 0) {
        headline = `On battery, ${Math.round(soc ?? 0)}% left: solar + battery cover the expected load with no WAPDA in the forecast.`;
      } else {
        status = runway < 3 ? 'warn' : 'ok';
        headline = `On battery, ${Math.round(soc ?? 0)}% left: ~${fmtHours(runway)} at the current load. Add battery size and location in Settings for a forecast.`;
      }
    }
  }

  if (profile && p.onBattery) {
    const usual = profile[hourOf(p.ts)];
    if (p.loadW > usual + 600 && p.loadW > 1.5 * usual) {
      details.push(`Right now you are drawing ${Math.round(p.loadW)} W; you normally use about ${Math.round(usual)} W at this hour. Something heavy is on.`);
    }
  }
  const overLimit = (p.loadPct !== null && p.loadPct >= s.overloadPct) || (s.inverterKw > 0 && p.loadW >= (s.inverterKw * 1000 * s.overloadPct) / 100);
  if (overLimit) {
    if (status === 'ok') status = 'warn';
    details.push(`Inverter load is ${Math.round(p.loadW)} W${p.loadPct !== null ? ` (${Math.round(p.loadPct)}%)` : ''}, over your ${Math.round(s.overloadPct)}% limit. Switch off something heavy.`);
  }
  if (firstGrid) {
    details.push(`Forecast: WAPDA needed from ${when(firstGrid.time, now)} (~${gridKwh.toFixed(1)} kWh over the next ${sim.length}h) unless load is reduced.`);
  } else if (sim.length > 0) {
    details.push(`Forecast: solar + battery cover the expected load for the next ${sim.length}h with no WAPDA.`);
  }
  return { status, headline, details, overByW: overBy, runwayHours: runway, firstGridHour };
}

// ── Daily outlook + advice ──────────────────────────────────────────
export interface DayOutlook {
  date: string;
  label: 'clear' | 'partly cloudy' | 'cloudy';
  avgCloudPct: number;
  expectedSolarKwh: number;
  expectedLoadKwh: number;
  peakPvW: number;
  /** The day as a weather app would name it, with temperatures and the chance of rain. */
  weather: DayWeather | null;
  /** A recent day with much the same sunshine, and what the panels made then. */
  like: { date: string; solarKwh: number } | null;
}

export function dailyOutlook(fc: HourForecast[], profile: number[], calib: number, s: EnergySettings): DayOutlook[] {
  const loadKwh = profile.reduce((a, b) => a + b, 0) / 1000;
  const dates: string[] = [];
  for (const f of fc) { const d = dateStr(f.time); if (dates[dates.length - 1] !== d && !dates.includes(d)) dates.push(d); }
  const out: DayOutlook[] = [];
  for (const d of dates) {
    const day = fc.filter((f) => dateStr(f.time) === d);
    const sun = day.filter((f) => f.radiationWm2 > 50);
    if (sun.length === 0) continue;
    const cloud = sun.reduce((a, f) => a + f.cloudPct, 0) / sun.length;
    const pv = day.map((f) => expectedPvW(f, s) * calib);
    out.push({
      date: d,
      label: cloud < 25 ? 'clear' : cloud < 60 ? 'partly cloudy' : 'cloudy',
      avgCloudPct: Math.round(cloud),
      expectedSolarKwh: r2(pv.reduce((a, b) => a + b, 0) / 1000),
      expectedLoadKwh: r2(loadKwh),
      peakPvW: Math.round(Math.max(...pv)),
      weather: weatherOf(fc, d), like: null,
    });
  }
  return out;
}

export function recommendations(sim: SimHour[], windows: SolarWindow[], outlook: DayOutlook[], s: EnergySettings, calib: number, now: Naive): Insight[] {
  const v: Insight[] = [];
  for (const w of windows.slice(0, 3)) {
    v.push({ level: 'good', text: `Free solar ${when(w.start, now)}–${hm(w.end)}: about ${(w.minSpareW / 1000).toFixed(1)} kW going spare. Run the AC, geyser, pump, iron or washing machine then.` });
  }
  if (windows.length === 0 && sim.some((h) => h.pvW > 100)) {
    v.push({ level: 'info', text: 'No spare solar in the forecast: the load plus battery charging uses everything the panels make. Keep heavy loads to the sunniest hours so the battery is not drained.' });
  }
  let i = 0;
  while (i < sim.length) {
    if (sim[i].gridW < 50) { i++; continue; }
    const start = i;
    while (i + 1 < sim.length && sim[i + 1].gridW >= 50) i++;
    const run = sim.slice(start, i + 1);
    const kwh = run.reduce((a, h) => a + h.gridW, 0) / 1000;
    const peak = Math.max(...run.map((h) => h.loadW));
    const cut = Math.round(Math.min((kwh * 1000) / run.length, peak));
    v.push({ level: 'warn', text: `WAPDA gap ${when(run[0].time, now)}–${hm(slotEnd(run[run.length - 1].time))}: ~${kwh.toFixed(1)} kWh short. Cut about ${cut} W of load in this window (or shift it to the day) to stay off the grid.` });
    i++;
  }
  // Only days that are still ahead: today counts while the sun is still to come.
  const cloudy = outlook.find((d) => d.label === 'cloudy' && (d.date > dateStr(now) || (d.date === dateStr(now) && hourOf(now) < 11)));
  if (cloudy) {
    const word = cloudy.date === dateStr(now) ? 'Today' : cloudy.date === dateStr(now + 86400) ? 'Tomorrow' : cloudy.date;
    v.push({ level: 'warn', text: `${word} looks cloudy (~${cloudy.expectedSolarKwh.toFixed(1)} kWh solar expected vs ~${cloudy.expectedLoadKwh.toFixed(1)} kWh usual load). ${cloudy.date === dateStr(now) ? 'Defer heavy loads to the brightest hours.' : 'Let the battery fill fully today and defer heavy loads.'}` });
  }
  if (calib < 0.7) {
    v.push({ level: 'warn', text: `Panels are producing only ${Math.round(calib * 100)}% of what the weather model expects. Check for dust, shading or a tripped breaker.` });
  } else if (calib > 1.25) {
    v.push({ level: 'info', text: `Panels are beating the model (${Math.round(calib * 100)}%). The performance ratio in Settings can be raised.` });
  }
  if (s.inverterKw > 0 && s.panelKw > s.inverterKw * 1.5) {
    v.push({ level: 'info', text: 'Panel capacity is well above the inverter rating; peak solar may be clipped.' });
  }
  return v;
}
