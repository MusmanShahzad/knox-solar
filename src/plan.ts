/** Stitches inverter data + weather + settings into the single "plan" the dashboard shows. */
import {
  Assessment, DayOutlook, DayReport, EnergySettings, HourForecast, Insight, Sample, SimHour, SolarWindow,
  ReturnRule, analyzeDay, assess, calibrate, dailyOutlook, durationsH, freeSolarWindows, gridOf, hourlyLoadProfile, missingForPlanning,
  recommendations, simulate, trimToAvoidGrid,
} from './planner.js';
import { Naive, dateStr, fmtFull, hourOf, nowNaive, startOfDay } from './naive.js';
import { Flow, flowOf, sumFlow } from './flow.js';
import { Suggested, suggest } from './guess.js';
import { ReviewItem, buildReview } from './review.js';
import type { Outage } from './planner.js';
import { LoadEvent, detectLoads } from './appliances.js';
import { Action, Hero, REASON, buildActions, buildHero } from './voice.js';
import { plainName, type InverterClient, type PlantInfo, type Readings } from './inverter.js';
import type { WeatherProvider } from './weather.js';

const SIM_HOURS = 36;
const PLAN_TTL_S = 240;
const FORECAST_TTL_S = 1800;

export interface DaySummary {
  date: string;
  samples: number;
  solarKwh: number;
  loadKwh: number;
  gridKwh: number;
  selfSufficiencyPct: number;
  gridMinutes: number;
  gridRs: number | null;
}

/** Everything the app shows about one day. */
export interface DayDetail extends DaySummary {
  hours: Array<{ hour: number; pvW: number; loadW: number; battPct: number | null; wapdaMin: number; samples: number }>;
  wapda: Array<{ start: string; end: string; minutes: number; kwh: number; why: string }>;
  loads: LoadEvent[];
  /** kWh along each path. */
  flow: Flow;
  /** Load-shedding that day; null when the inverter does not report it. */
  outages: Outage[] | null;
}

export interface Money {
  tariffPerKwh: number;
  todayGridRs: number;
  todaySavedRs: number;
  weekGridRs: number;
  weekSavedRs: number;
  /** Average of the finished days of the week × 30; null until a full day exists. */
  monthGridRs: number | null;
  monthSavedRs: number | null;
}

export interface Plan {
  generatedAt: string;
  plantName: string;
  settings: EnergySettings;
  needsSetup: string[];
  location: { lat: number; lon: number; label: string } | null;
  weatherError: string | null;
  latest: null | {
    ts: string; ageMin: number; pvW: number; loadW: number; battPct: number | null; loadPct: number | null;
    onBattery: boolean; overLimit: boolean;
    /** Watts along each path right now. */
    flow: Flow;
    /** Watts from WAPDA, and whether WAPDA is there at all (null: the inverter does not say). */
    gridW: number; gridUp: boolean | null; gridV: number | null;
    battV: number | null; chargeW: number | null; dischargeW: number | null; returnV: number | null;
  };
  /** The inverter is online but sends nothing this app can read as power. */
  unreadable: boolean;
  /** Settings the app worked out by itself because nobody entered them. */
  assumed: string[];
  /** Things the scheduled check keeps an eye on. */
  watch: Watch;
  /** The week in a few lines: what goes well and what needs attention. */
  review: ReviewItem[];
  assessment: Assessment;
  calibration: number;
  today: DayReport;
  yesterday: DayReport;
  forecast: { hours: SimHour[]; windows: SolarWindow[]; outlook: DayOutlook[] };
  /** Last 7 days, oldest first (today is partial). */
  week: DaySummary[];
  money: Money | null;
  bigLoads: { today: LoadEvent[]; yesterday: LoadEvent[] };
  recommendations: Insight[];
  hero: Hero;
  actions: Action[];
  /** Last 7 days in full, oldest first. */
  days: DayDetail[];
}

export interface Watch {
  /** The inverter's own fault log, or null when it did not answer. */
  faults: Array<{ text: string; at: string; open: boolean }> | null;
  /** Battery settings as the inverter reports them, to notice when someone changes one. */
  setup: Record<string, string>;
  /** Moves between battery and WAPDA in the last three hours. */
  swaps: number;
}
const SETUP = ['batterybulkvoltage', 'batteryfloatvoltage', 'batteryrechargevoltage', 'backtodischargevoltage', 'batteryundervoltage', 'backtogridvoltage'];
export function setupFrom(readings: Readings): Record<string, string> {
  return Object.fromEntries(Object.entries(readings).filter(([k, r]) => SETUP.includes(plainName(k)) && r.value !== '').map(([k, r]) => [k, r.value]));
}
/** Real hand-overs between battery and WAPDA; the sun coming and going in between does not count. */
export function countSwaps(samples: Sample[], since: Naive): number {
  let last = '', n = 0;
  for (const s of samples) {
    if (s.ts < since) continue;
    const st = !s.onBattery ? 'G' : (s.dischargeW ?? 0) > 50 ? 'B' : '';
    if (!st) continue;
    if (last && st !== last) n++;
    last = st;
  }
  return n;
}

export interface PlanInputs {
  settings: EnergySettings;
  now: Naive;
  today: Sample[];
  yesterday: Sample[];
  dayBefore: Sample[];
  /** Days 3–6 back (optional). */
  older?: Sample[][];
  live: Sample | null;
  forecast: HourForecast[] | null;
  location: Plan['location'];
  weatherError: string | null;
  plantName?: string;
  unreadable?: boolean;
  /** Sizes nobody entered, worked out from the inverter: used until the person sets their own. */
  assumed?: string[];
  rule?: ReturnRule | null;
  faults?: Watch['faults'];
  setup?: Record<string, string>;
}

/** Everything the app shows about one day of samples. */
export function dayDetail(d: Sample[], s: EnergySettings, date: string): DayDetail {
  const r = analyzeDay(d, s, date);
  return {
    date, samples: r.samples, solarKwh: r.solarKwh, loadKwh: r.loadKwh, gridKwh: r.gridKwhEst,
    selfSufficiencyPct: r.selfSufficiencyPct, gridMinutes: r.gridMinutes,
    gridRs: s.tariffPerKwh > 0 ? Math.round(r.gridKwhEst * s.tariffPerKwh) : null,
    hours: r.hourly.map((h) => ({ hour: h.hour, pvW: h.avgPvW, loadW: h.avgLoadW, battPct: h.battPct, wapdaMin: h.gridMinutes, samples: h.samples })),
    wapda: r.gridSpans.filter((g) => g.minutes >= 10 && g.kwh >= 0.05).map((g) => ({ start: g.start, end: g.end, minutes: g.minutes, kwh: g.kwh, why: REASON[g.reason] })),
    loads: detectLoads(d).slice(0, 5),
    flow: sumFlow(d, durationsH(d)),
    outages: r.outages,
  };
}

/** Pure: all the numbers and advice for one moment in time. */
export function composePlan(i: PlanInputs): Plan {
  const s = i.settings;
  // The live reading can be newer than the last history row.
  let today = i.today;
  if (i.live && dateStr(i.live.ts) === dateStr(i.now) && (today.length === 0 || i.live.ts > today[today.length - 1].ts)) {
    today = [...today, i.live];
  }
  const todayDate = dateStr(i.now);
  const yestDate = dateStr(i.now - 86400);
  const todayRep = analyzeDay(today, s, todayDate);
  const yesterdayRep = analyzeDay(i.yesterday, s, yestDate);

  const latest = today.length ? today[today.length - 1] : i.yesterday.length ? i.yesterday[i.yesterday.length - 1] : null;
  const ageMin = latest ? Math.max(0, Math.round((i.now - latest.ts) / 60)) : null;

  const recs: Insight[] = [];
  if (ageMin !== null && ageMin > 30) {
    recs.push({ level: 'warn', text: `Inverter data is ${ageMin} min old. The portal may be delayed, so live advice could be out of date.` });
  }

  const needsSetup = missingForPlanning(s);
  // Newest first; recent days count more towards "what you normally use".
  const days = [today, i.yesterday, i.dayBefore, ...(i.older ?? [])];
  const profile = hourlyLoadProfile(days, days.map((_, k) => Math.max(0.3, 1 - 0.12 * k)));
  let sim: SimHour[] = [], windows: SolarWindow[] = [], outlook: DayOutlook[] = [];
  let calib = 1;
  let trimW: number | null = null;
  if (needsSetup.length === 0 && i.forecast) {
    calib = calibrate(days, i.forecast, s, i.now);
    sim = simulate(i.now, latest?.battPct ?? 50, i.forecast, profile, calib, s, SIM_HOURS, i.rule ?? null);
    trimW = trimToAvoidGrid(i.now, latest?.battPct ?? 50, i.forecast, profile, calib, s, sim, i.rule ?? null);
    windows = freeSolarWindows(sim);
    outlook = dailyOutlook(i.forecast.filter((f) => f.time >= startOfDay(i.now)), profile, calib, s);
    recs.push(...recommendations(sim, windows, outlook, s, calib, i.now));
  }

  const details: DayDetail[] = days.map((d, k) => dayDetail(d, s, dateStr(i.now - k * 86400))).reverse();
  const week: DaySummary[] = details.map(({ hours: _h, wapda: _w, loads: _l, flow: _f, outages: _o, ...d }) => d);
  const review = buildReview(days.map((d, k) => ({ report: analyzeDay(d, s, dateStr(i.now - k * 86400)), loads: detectLoads(d) })).reverse(), s, i.faults ?? null, i.now);

  let money: Money | null = null;
  if (s.tariffPerKwh > 0) {
    const t = s.tariffPerKwh;
    const saved = (d: DaySummary) => Math.max(0, d.loadKwh - d.gridKwh) * t;
    const done = week.filter((d) => d.date !== todayDate && d.samples >= 200);
    const avg = (f: (d: DaySummary) => number) => (done.length ? Math.round((done.reduce((a, d) => a + f(d), 0) / done.length) * 30) : null);
    money = {
      tariffPerKwh: t,
      todayGridRs: Math.round(todayRep.gridKwhEst * t),
      todaySavedRs: Math.round(Math.max(0, todayRep.loadKwh - todayRep.gridKwhEst) * t),
      weekGridRs: Math.round(week.reduce((a, d) => a + d.gridKwh * t, 0)),
      weekSavedRs: Math.round(week.reduce((a, d) => a + saved(d), 0)),
      monthGridRs: avg((d) => d.gridKwh * t),
      monthSavedRs: avg(saved),
    };
  }

  const bigToday = detectLoads(today).slice(0, 6);
  const bigYest = detectLoads(i.yesterday).slice(0, 6);
  // The most useful sentence: the biggest load that ran mostly on WAPDA.
  const costly = bigToday.find((e) => e.onGridPct >= 50 && e.kwh >= 0.4);
  if (costly) {
    const rs = s.tariffPerKwh > 0 ? ` (~Rs ${Math.round(costly.kwh * s.tariffPerKwh)})` : '';
    recs.unshift({
      level: 'warn',
      text: `${costly.guess} (~${costly.watts >= 1000 ? `${(costly.watts / 1000).toFixed(1)} kW` : `${costly.watts} W`}) ran ${costly.start}–${costly.end}, mostly on WAPDA: ~${costly.kwh.toFixed(1)} kWh${rs}. Moving it to the sunny hours would run it on free solar.`,
    });
  }

  const overLimit = latest
    ? (latest.loadPct !== null && latest.loadPct >= s.overloadPct) || (s.inverterKw > 0 && latest.loadW >= (s.inverterKw * 1000 * s.overloadPct) / 100)
    : false;

  const liveOut: Plan['latest'] = latest && ageMin !== null ? {
      ts: fmtFull(latest.ts), ageMin, pvW: Math.round(latest.pvW), loadW: Math.round(latest.loadW),
      battPct: latest.battPct, loadPct: latest.loadPct, onBattery: latest.onBattery, overLimit, flow: flowOf(latest),
      gridW: Math.round(gridOf(latest)), gridUp: latest.gridV === null ? null : latest.gridV >= 100, gridV: latest.gridV,
      battV: latest.battV ?? null, chargeW: latest.chargeW ?? null, dischargeW: latest.dischargeW ?? null, returnV: latest.returnV ?? null,
    } : null;
  const voice = { now: i.now, latest: liveOut, today: todayRep, yesterday: yesterdayRep, hours: sim, trimW, unreadable: !liveOut && !!i.unreadable };

  const actions = buildActions({ ...voice, settings: s, windows, outlook, calibration: calib, usualW: latest && days.some((d) => d.length > 100) ? profile[hourOf(latest.ts)] : null, costly: costly ?? null });
  const guessed = (i.assumed ?? []).filter((k) => k !== 'inverterKw');
  if (guessed.length) {
    const what = [guessed.includes('panelKw') && `${s.panelKw} kW of panels`, guessed.includes('batteryKwh') && `a ${s.batteryKwh} kWh battery`].filter(Boolean).join(' and ');
    actions.push({ when: 'Once', tone: 'info', title: 'Check your system size', body: `The app is assuming ${what}, worked out from your inverter's readings. Put the real sizes in settings for a better forecast.` });
  }
  return {
    generatedAt: fmtFull(i.now),
    plantName: i.plantName ?? '',
    settings: s,
    needsSetup,
    location: i.location,
    weatherError: i.weatherError,
    latest: liveOut,
    unreadable: !liveOut && !!i.unreadable,
    assumed: i.assumed ?? [],
    review,
    watch: { faults: i.faults ?? null, setup: i.setup ?? {}, swaps: countSwaps([...i.yesterday, ...today], i.now - 3 * 3600) },
    assessment: assess(latest, sim, s, profile, i.now, trimW),
    calibration: Math.round(calib * 100) / 100,
    today: todayRep,
    yesterday: yesterdayRep,
    forecast: { hours: sim, windows, outlook },
    week,
    money,
    bigLoads: { today: bigToday, yesterday: bigYest },
    recommendations: recs,
    hero: buildHero(voice),
    actions,
    days: details,
  };
}

/**
 * Some inverters leave the battery for WAPDA at one voltage and come back only at a higher one. The forecast works in
 * percent, so both voltages are translated with the inverter's own readings: the level it showed at those voltages.
 */
export function voltageRule(s: EnergySettings, days: Sample[][], latest: Sample | null): { settings: EnergySettings; rule: ReturnRule | null } {
  const all = days.flat().filter((x) => x.battV != null && x.battPct !== null);
  const pctAt = (v: number | null | undefined) => {
    if (v == null) return null;
    const near = all.filter((x) => Math.abs(x.battV! - v) <= 0.15).map((x) => x.battPct!).sort((a, b) => a - b);
    return near.length >= 3 ? near[Math.floor(near.length / 2)] : null;
  };
  const last = latest ?? all[all.length - 1] ?? null, back = pctAt(last?.returnV), leave = pctAt(last?.leaveV);
  if (!last || last.returnV == null) return { settings: s, rule: null };
  const settings = leave !== null && leave > s.batteryFloorPct && leave <= 90 ? { ...s, batteryFloorPct: leave } : s;
  // A battery reads the return voltage only while it is being charged, close to full.
  const returnPct = Math.max(settings.batteryFloorPct + 10, Math.min(97, back ?? 97));
  return { settings, rule: { returnPct, locked: !last.onBattery && last.battV != null && last.battV < last.returnV } };
}

/** Fills sizes nobody entered from what the inverter reports and from its readings. */
export function withGuesses(s: EnergySettings, g: Suggested): { settings: EnergySettings; assumed: string[] } {
  const out = { ...s }, assumed: string[] = [];
  for (const k of ['panelKw', 'batteryKwh', 'inverterKw'] as const) if (!(s[k] > 0) && g[k]) { out[k] = g[k]!; assumed.push(k); }
  return { settings: out, assumed };
}

export interface PlanDeps {
  inverter: InverterClient;
  weather: WeatherProvider;
  getSettings: () => EnergySettings;
  now?: () => Naive;
  nowS?: () => number;
}

export class PlanService {
  private plan_: { at: number; v: Plan } | null = null;
  private fc: { at: number; lat: number; lon: number; v: HourForecast[] } | null = null;
  private inFlight: Promise<Plan> | null = null;

  constructor(private readonly d: PlanDeps) {}

  private nowN() { return (this.d.now ?? nowNaive)(); }
  private nowS() { return (this.d.nowS ?? (() => Date.now() / 1000))(); }

  /** Forget cached results (call after settings change). */
  invalidate(): void { this.plan_ = null; this.fc = null; }

  async plan(force = false): Promise<Plan> {
    if (!force && this.plan_ && this.nowS() - this.plan_.at < PLAN_TTL_S) return this.plan_.v;
    this.inFlight ??= this.build().finally(() => { this.inFlight = null; });
    return this.inFlight;
  }

  private async location(s: EnergySettings, plant: PlantInfo): Promise<{ lat: number; lon: number; label: string }> {
    if (s.latitude !== null && s.longitude !== null) {
      return { lat: s.latitude, lon: s.longitude, label: s.city || `${s.latitude.toFixed(3)}, ${s.longitude.toFixed(3)}` };
    }
    if (s.city) { const g = await this.d.weather.geocode(s.city); return { ...g, label: s.city }; }
    if (plant.lat !== null && plant.lon !== null) return { lat: plant.lat, lon: plant.lon, label: 'plant location' };
    for (const name of [plant.city, plant.province]) {
      if (!name) continue;
      try { const g = await this.d.weather.geocode(name); return { ...g, label: name }; } catch { /* try next */ }
    }
    throw new Error('Set your city (or latitude/longitude) in Planner settings to get a weather forecast.');
  }

  private async forecast(lat: number, lon: number): Promise<HourForecast[]> {
    if (this.fc && Math.abs(this.fc.lat - lat) < 1e-6 && Math.abs(this.fc.lon - lon) < 1e-6 && this.nowS() - this.fc.at < FORECAST_TTL_S) return this.fc.v;
    const v = await this.d.weather.forecast(lat, lon);
    this.fc = { at: this.nowS(), lat, lon, v };
    return v;
  }

  private async build(): Promise<Plan> {
    const stored = this.d.getSettings();
    const now = this.nowN();
    const inv = this.d.inverter;
    const faultsP = inv.faults().then((f) => f.map(({ text, at, open }) => ({ text, at, open })), () => null);
    const [t0, t1, t2, liveR, plantR, ...olderR] = await Promise.allSettled([
      inv.history(dateStr(now)), inv.history(dateStr(now - 86400)), inv.history(dateStr(now - 2 * 86400)), inv.live(), inv.plant(),
      ...[3, 4, 5, 6].map((k) => inv.history(dateStr(now - k * 86400))),
    ]);
    // Today's history is required; the rest only sharpens the picture.
    if (t0.status === 'rejected') throw t0.reason;
    const plant: PlantInfo = plantR.status === 'fulfilled' ? plantR.value : { name: '', city: '', province: '', country: '', lat: null, lon: null, nominalPowerW: null };

    const past = (r: PromiseSettledResult<unknown>) => (r.status === 'fulfilled' ? (r.value as Sample[]) : []);
    const history = [t0.value, past(t1), past(t2), ...olderR.map(past)], liveNow = liveR.status === 'fulfilled' ? liveR.value.sample : null;
    const guessed = withGuesses(stored, suggest(plant, liveR.status === 'fulfilled' ? liveR.value.readings : {}, history));
    const { settings, rule } = voltageRule(guessed.settings, history, liveNow), assumed = guessed.assumed;
    let location: Plan['location'] = null, forecast: HourForecast[] | null = null, weatherError: string | null = null;
    if (missingForPlanning(settings).length === 0) {
      try {
        location = await this.location(settings, plant);
        forecast = await this.forecast(location.lat, location.lon);
      } catch (e) {
        weatherError = e instanceof Error ? e.message : String(e);
      }
    }

    const plan = composePlan({
      settings, now, assumed, rule, faults: await faultsP, setup: liveR.status === 'fulfilled' ? setupFrom(liveR.value.readings) : {},
      today: t0.value,
      yesterday: t1.status === 'fulfilled' ? t1.value : [],
      dayBefore: t2.status === 'fulfilled' ? t2.value : [],
      older: olderR.map((r) => (r.status === 'fulfilled' ? (r.value as Sample[]) : [])),
      live: liveR.status === 'fulfilled' ? liveR.value.sample : null,
      forecast, location, weatherError, plantName: plant.name,
      unreadable: liveR.status === 'fulfilled' && liveR.value.sample === null && Object.keys(liveR.value.readings).length > 0,
    });
    this.plan_ = { at: this.nowS(), v: plan };
    return plan;
  }
}
