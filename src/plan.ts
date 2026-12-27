/** Stitches inverter data + weather + settings into the single "plan" the dashboard shows. */
import type { Made } from './readings.js';
import { LoginRefused } from './transport.js';
import { HourSky, Place, hourSky, placeFor } from './sky.js';
import {
  Assessment, DayOutlook, DayReport, EnergySettings, HourForecast, Insight, Sample, SimHour, SolarWindow,
  DayWeather, Learned, PanelHealth, ReturnRule, expectedPvW, analyzeDay, applyLearned, assess, dayYield, learnYield, panelHealth, skyOf, weatherOf, calibrate, dailyOutlook, durationsH, freeSolarWindows, gridOf, hourlyLoadProfile, missingForPlanning,
  recommendations, simulate, trimToAvoidGrid,
} from './planner.js';
import { Naive, dateStr, fmtFull, fmtSlot, hourOf, nowNaive, startOfDay } from './naive.js';
import { Flow, flowOf, sumFlow } from './flow.js';
import { Suggested, suggest } from './guess.js';
import { ReviewItem, buildReview } from './review.js';
import type { Outage } from './planner.js';
import { LoadEvent, detectLoads } from './appliances.js';
import { Action, Hero, REASON, buildActions, buildHero } from './voice.js';
import { plainName, type InverterClient, type PlantInfo, type Readings } from './inverter.js';
import type { SystemShape } from './readings.js';
import type { WeatherProvider } from './weather.js';

const SIM_HOURS = 36;
/** Said when nothing tells the app where the house is. The app offers the phone's location in answer. */
export const NO_PLACE = 'The app does not know where your house is yet.';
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
  hours: Array<{ hour: number; pvW: number; loadW: number; battPct: number | null; wapdaMin: number; samples: number } & Partial<HourSky>>;
  wapda: Array<{ start: string; end: string; minutes: number; kwh: number; why: string }>;
  loads: LoadEvent[];
  /** kWh along each path. */
  flow: Flow;
  /** Load-shedding that day; null when the inverter does not report it. */
  outages: Outage[] | null;
  /** The weather that day, when the weather service still has it. */
  weather: DayWeather | null;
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
    /** Watts going back to WAPDA. */
    exportW: number;
    /** No battery and no house meter: only what the panels make is known. */
    pvOnly: boolean;
    /** The battery level is a guess from its voltage. */
    battEst: boolean;
    strings: number[] | null; phases: number[] | null;
  };
  /** What kind of system this is, in one sentence, with the facts behind it. */
  system: { summary: string; battery: boolean; strings: number; phases: number; canExport: boolean } | null;
  /** The inverter is online but sends nothing this app can read as power. */
  unreadable: boolean;
  /** Settings the app worked out by itself because nobody entered them. */
  assumed: string[];
  /** Things the scheduled check keeps an eye on. */
  watch: Watch;
  /** The week in a few lines: what goes well and what needs attention. */
  review: ReviewItem[];
  /** Whether the panels give what they used to in the same sunshine. */
  panels: PanelHealth;
  /** The house's clock minus universal time, in hours. */
  offsetH: number;
  /** What the inverter itself has counted the panels making; null where it sends no such count. */
  made: Made | null;
  /** The sky at this hour, from the weather service. */
  weatherNow: { sky: string; tempC: number; cloudPct: number } | null;
  /** How many past hours of real sunshine the forecast was learned from; 0 while it still uses the formula. */
  learnedFrom: number;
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
  /** Panel output per unit of strong sunshine for recent days, to be remembered. */
  yields: Array<[string, number]>;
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
  /** Panel output per unit of sunshine on earlier days, kept between visits. */
  perf?: Array<[string, number]>;
  faults?: Watch['faults'];
  setup?: Record<string, string>;
  shape?: SystemShape | null;
  made?: Made | null;
  /** The house's clock minus universal time, in hours. */
  offsetH?: number;
}

/** Everything the app shows about one day of samples. */
export function dayDetail(d: Sample[], s: EnergySettings, date: string, fc: HourForecast[] | null = null, at: { place: Place | null; offsetH: number } | null = null): DayDetail {
  const r = analyzeDay(d, s, date), day0 = Date.parse(`${date}T00:00:00Z`) / 1000;
  const wx = fc ? new Map(fc.map((f) => [f.time, f])) : null, sky = (hour: number) => (at ? hourSky(day0 + hour * 3600, placeFor(at.place, at.offsetH), at.offsetH, wx) : {});
  return {
    date, samples: r.samples, solarKwh: r.solarKwh, loadKwh: r.loadKwh, gridKwh: r.gridKwhEst,
    selfSufficiencyPct: r.selfSufficiencyPct, gridMinutes: r.gridMinutes,
    gridRs: s.tariffPerKwh > 0 ? Math.round(r.gridKwhEst * s.tariffPerKwh) : null,
    hours: r.hourly.map((h) => ({ hour: h.hour, pvW: h.avgPvW, loadW: h.avgLoadW, battPct: h.battPct, wapdaMin: h.gridMinutes, samples: h.samples, ...sky(h.hour) })),
    wapda: r.gridSpans.filter((g) => g.minutes >= 10 && g.kwh >= 0.05).map((g) => ({ start: g.start, end: g.end, minutes: g.minutes, kwh: g.kwh, why: REASON[g.reason] })),
    loads: detectLoads(d).slice(0, 5),
    flow: sumFlow(d, durationsH(d)),
    outages: r.outages,
    weather: fc ? weatherOf(fc, date) : null,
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

  // A system without a battery needs no battery size.
  const pvOnly = !!(i.shape ? !i.shape.battery : i.live?.pvOnly);
  const needsSetup = missingForPlanning(s).filter((k) => !(pvOnly && k === 'batteryKwh'));
  // Newest first; recent days count more towards "what you normally use".
  const days = [today, i.yesterday, i.dayBefore, ...(i.older ?? [])];
  const profile = hourlyLoadProfile(days, days.map((_, k) => Math.max(0.3, 1 - 0.12 * k)));
  let sim: SimHour[] = [], windows: SolarWindow[] = [], outlook: DayOutlook[] = [];
  let calib = 1;
  let learned: Learned | null = null;
  let trimW: number | null = null;
  if (needsSetup.length === 0 && i.forecast) {
    // What these panels gave in past sunshine beats any formula; the formula is the fallback for the first days.
    learned = learnYield(days, i.forecast, i.now);
    const fc = learned.overall !== null ? applyLearned(i.forecast, learned, s) : i.forecast;
    calib = learned.overall !== null ? 1 : calibrate(days, i.forecast, s, i.now);
    // The battery's hours ahead start from its level at the last reading (the headline says so when that reading is old).
    // With no reading, or an inverter that gives no level, there is nothing to start from, and no level is invented.
    const level = latest && latest.battPct !== null ? latest.battPct : null;
    // No battery: the hours ahead are simply what the panels should make.
    const panelsOnly = (): SimHour[] => { const by = new Map(fc.map((f) => [f.time, f])), slot0 = i.now - (i.now % 3600); return Array.from({ length: SIM_HOURS }, (_, k) => { const t = slot0 + k * 3600, f = by.get(t), pv = f ? Math.round(expectedPvW(f, s) * calib) : 0; return { time: fmtSlot(t), hour: hourOf(t), pvW: pv, loadW: pv, socPct: 0, gridW: 0, spareW: 0, cloudPct: f ? Math.round(f.cloudPct) : 0 }; }); };
    sim = latest?.pvOnly ? panelsOnly() : level === null ? [] : simulate(i.now, level, fc, profile, calib, s, SIM_HOURS, i.rule ?? null);
    trimW = sim.length && level !== null && !latest?.pvOnly ? trimToAvoidGrid(i.now, level, fc, profile, calib, s, sim, i.rule ?? null) : null;
    windows = latest?.pvOnly ? [] : freeSolarWindows(sim);
    outlook = dailyOutlook(fc.filter((f) => f.time >= startOfDay(i.now)), profile, calib, s);
    // "A day like last Friday": the recent day whose sunshine was closest, if one is close.
    const past = days.map((d, k) => ({ date: dateStr(i.now - k * 86400), w: weatherOf(i.forecast!, dateStr(i.now - k * 86400)), kwh: analyzeDay(d, s, '').solarKwh, n: d.length })).filter((x, k) => k > 0 && x.w && x.n >= 150);
    for (const o of outlook) {
      o.weather = weatherOf(i.forecast, o.date);
      const sun = o.weather?.sunKwhM2;
      const near = sun ? past.map((x) => ({ x, gap: Math.abs(x.w!.sunKwhM2 - sun) / sun })).sort((a, b) => a.gap - b.gap)[0] : undefined;
      if (near && near.gap <= 0.12) o.like = { date: near.x.date, solarKwh: near.x.kwh };
    }
    if (!latest?.pvOnly) recs.push(...recommendations(sim, windows, outlook, s, calib, i.now)); // advice about spare sun and the battery is for houses that have one
  }

  const offsetH = i.offsetH ?? 5, at = { place: i.location, offsetH };
  const details: DayDetail[] = days.map((d, k) => dayDetail(d, s, dateStr(i.now - k * 86400), i.forecast, at)).reverse();
  // Panel output per unit of strong sunshine, day by day: the record that shows dust building up.
  const yields = i.forecast ? days.map((d, k) => [dateStr(i.now - k * 86400), dayYield(d, i.forecast!)] as const).filter((x): x is readonly [string, number] => x[1] !== null && x[0] !== todayDate).map(([d, v]) => [d, v] as [string, number]) : [];
  const known = new Map<string, number>([...(i.perf ?? []), ...yields]);
  const panels = panelHealth([...known]);
  const nowHour = i.forecast?.find((f) => f.time === Math.floor(i.now / 3600) * 3600) ?? null;
  const week: DaySummary[] = details.map(({ hours: _h, wapda: _w, loads: _l, flow: _f, outages: _o, ...d }) => d);
  const review = buildReview(days.map((d, k) => ({ report: analyzeDay(d, s, dateStr(i.now - k * 86400)), loads: pvOnly ? [] : detectLoads(d) })).reverse(), s, i.faults ?? null, i.now, pvOnly, details.reduce((a, d) => a + d.flow.sunToWapda, 0), panels);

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

  const bigToday = pvOnly ? [] : detectLoads(today).slice(0, 6);
  const bigYest = pvOnly ? [] : detectLoads(i.yesterday).slice(0, 6);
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
      exportW: Math.round(latest.exportW ?? 0), pvOnly: !!latest.pvOnly, battEst: !!latest.battEst, strings: latest.strings ?? null, phases: latest.phases ?? null,
    } : null;
  const voice = { floorPct: s.batteryFloorPct, now: i.now, latest: liveOut, today: todayRep, yesterday: yesterdayRep, hours: sim, trimW, unreadable: !liveOut && !!i.unreadable };

  const actions = buildActions({ ...voice, settings: s, windows, outlook, calibration: learned?.overall != null && !(i.assumed ?? []).includes('panelKw') && s.panelKw > 0 ? learned.overall / (s.panelKw * s.performanceRatio) : 1, usualW: latest && days.some((d) => d.length > 100) ? profile[hourOf(latest.ts)] : null, costly: costly ?? null });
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
    system: i.shape ? { ...i.shape, summary: describe(i.shape, s) } : null,
    review,
    watch: { faults: i.faults ?? null, setup: i.setup ?? {}, swaps: countSwaps([...i.yesterday, ...today], i.now - 3 * 3600), yields },
    panels,
    weatherNow: nowHour ? { sky: skyOf([nowHour]), tempC: Math.round(nowHour.tempC), cloudPct: Math.round(nowHour.cloudPct) } : null,
    learnedFrom: learned?.overall != null ? learned.points : 0,
    assessment: assess(latest, sim, s, profile, i.now, trimW),
    // Real output against the size and efficiency in settings: learned from past sunshine once there is enough of it.
    calibration: Math.round((learned?.overall != null && s.panelKw > 0 ? Math.min(1.6, Math.max(0.3, learned.overall / (s.panelKw * s.performanceRatio))) : calib) * 100) / 100,
    today: todayRep,
    yesterday: yesterdayRep,
    forecast: { hours: (() => { const wx = i.forecast ? new Map(i.forecast.map((f) => [f.time, f])) : null; return sim.map((h) => ({ ...h, ...hourSky(Date.parse(`${h.time.replace(' ', 'T')}:00Z`) / 1000, placeFor(i.location, offsetH), offsetH, wx) })); })(), windows, outlook },
    offsetH,
    made: i.made && Object.values(i.made).some((v) => v !== null) ? i.made : null,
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
  const newest = all.reduce<Sample | null>((a, x) => (!a || x.ts > a.ts ? x : a), null); // days come newest first, so the last element is the oldest
  const last = latest ?? newest, back = pctAt(last?.returnV), leave = pctAt(last?.leaveV);
  if (!last || last.returnV == null) return { settings: s, rule: null };
  const settings = leave !== null && leave > s.batteryFloorPct && leave <= 90 ? { ...s, batteryFloorPct: leave } : s;
  // A battery reads the return voltage only while it is being charged, close to full.
  const returnPct = Math.max(settings.batteryFloorPct + 10, Math.min(97, back ?? 97));
  return { settings, rule: { returnPct, locked: !last.onBattery && last.battV != null && last.battV < last.returnV } };
}

/** The system in one sentence. */
export function describe(shape: SystemShape, s: EnergySettings): string {
  const size = s.inverterKw > 0 ? `${s.inverterKw} kW ` : '';
  const parts = [`${size ? (/^8|^11|^18/.test(String(s.inverterKw)) ? 'An' : 'A') : 'An'} ${size}inverter ${shape.battery ? 'with a battery' : 'without a battery'}`];
  if (shape.strings > 1) parts.push(`${shape.strings} strings of panels`);
  if (shape.phases === 3) parts.push('three-phase');
  const tail = !shape.battery ? ' What the house does not use goes to WAPDA; the app sees what the panels make, not what the house uses.' : shape.canExport ? ' It can send spare power back to WAPDA.' : '';
  return `${parts.join(', ')}.${tail}`;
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
  /** Panel output per unit of sunshine on earlier days. */
  perf?: () => Array<[string, number]>;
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
  invalidate(): void { this.gen++; this.plan_ = null; this.fc = null; this.inFlight = null; }
  /** A plan being worked out when settings or the inverter changed is about the old state: it is handed to those who asked for it and not kept. */
  private gen = 0;

  async plan(force = false): Promise<Plan> {
    if (!force && this.plan_ && this.nowS() - this.plan_.at < PLAN_TTL_S) return this.plan_.v;
    if (!this.inFlight) { const p = this.build().finally(() => { if (this.inFlight === p) this.inFlight = null; }); this.inFlight = p; }
    return this.inFlight;
  }

  private async location(s: EnergySettings, plant: PlantInfo): Promise<{ lat: number; lon: number; label: string }> {
    if (s.latitude !== null && s.longitude !== null) {
      return { lat: s.latitude, lon: s.longitude, label: s.city || `${s.latitude.toFixed(3)}, ${s.longitude.toFixed(3)}` };
    }
    if (s.city) { const g = await this.d.weather.geocode(s.city); return { ...g, label: s.city }; }
    if (plant.lat !== null && plant.lon !== null && this.believable(plant)) return { lat: plant.lat, lon: plant.lon, label: 'plant location' };
    for (const name of [plant.city, plant.province]) {
      if (!name) continue;
      try { const g = await this.d.weather.geocode(name); return { ...g, label: name }; } catch { /* try next */ }
    }
    throw new Error(NO_PLACE);
  }

  /**
   * The map position stored with a plant is often never set: the platform then reports its own default, in Beijing.
   * A position is believed only if it is not that default and it lies roughly where the house's clock says it is.
   */
  private believable(plant: PlantInfo): boolean {
    const lat = plant.lat!, lon = plant.lon!;
    if (Math.abs(lat - 39.9) < 0.3 && Math.abs(lon - 116.4) < 0.3 && !/china|中国/i.test(plant.country)) return false;
    const offsetH = (this.nowN() - this.nowS()) / 3600; // local clock minus universal time
    if (Math.abs(offsetH) <= 14 && Math.abs(lon - offsetH * 15) > 35) return false;
    return true;
  }

  /** The weather as it was from one day to another: from the forecast already in hand when it reaches, else asked for. */
  private old = new Map<string, HourForecast[]>();
  private async weatherFor(place: Place | null, from: string, to: string): Promise<HourForecast[] | null> {
    if (!place) return null;
    const have = (v: HourForecast[]) => [from, to].every((d) => v.filter((f) => dateStr(f.time) === d).length >= 20);
    if (this.fc && have(this.fc.v)) return this.fc.v;
    const key = `${from}/${to}/${place.lat.toFixed(2)},${place.lon.toFixed(2)}`, kept = this.old.get(key);
    if (kept) return kept;
    if (!this.d.weather.past) return null;
    try {
      const next = dateStr(Date.parse(`${to}T00:00:00Z`) / 1000 + 86400), today = dateStr(this.nowN());
      const v = await this.d.weather.past(place.lat, place.lon, from, next > today ? today : next, Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000));
      if (this.old.size > 30) this.old.clear();
      this.old.set(key, v);
      return v;
    } catch { return null; }
  }

  /** Everything about one past day, with the sky over it. */
  async day(date: string): Promise<DayDetail> {
    const [h, plan] = await Promise.all([this.d.inverter.history(date), this.plan().catch(() => null)]);
    const place = plan?.location ?? null, offsetH = plan?.offsetH ?? (this.nowN() - this.nowS()) / 3600;
    return dayDetail(h, plan?.settings ?? this.d.getSettings(), date, await this.weatherFor(place, date, date), { place, offsetH });
  }

  /** The seven days that end on `end`, one line each. */
  async week(end: string) {
    const t = Date.parse(`${end}T00:00:00Z`) / 1000, dates = [6, 5, 4, 3, 2, 1, 0].map((k) => dateStr(t - k * 86400)), plan = await this.plan().catch(() => null);
    const [wx, ...hist] = await Promise.all([this.weatherFor(plan?.location ?? null, dates[0], dates[6]), ...dates.map((d) => this.d.inverter.history(d).catch((e) => { if (e instanceof LoginRefused) throw e; return [] as Sample[]; }))]);
    const s = plan?.settings ?? this.d.getSettings();
    return { from: dates[0], to: dates[6], days: hist.map((h, k) => { const { hours: _h, wapda: _w, loads: _l, flow: _f, outages: _o, ...d } = dayDetail(h, s, dates[k], wx); return d; }) };
  }

  private async forecast(lat: number, lon: number): Promise<HourForecast[]> {
    if (this.fc && Math.abs(this.fc.lat - lat) < 1e-6 && Math.abs(this.fc.lon - lon) < 1e-6 && this.nowS() - this.fc.at < FORECAST_TTL_S) return this.fc.v;
    const v = await this.d.weather.forecast(lat, lon);
    this.fc = { at: this.nowS(), lat, lon, v };
    return v;
  }

  private async build(): Promise<Plan> {
    const gen = this.gen;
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
    // A system with no battery needs no battery size to have a forecast.
    const bare = liveR.status === 'fulfilled' && !!liveR.value.sample?.pvOnly;
    if (missingForPlanning(settings).filter((k) => !(bare && k === 'batteryKwh')).length === 0) {
      try {
        location = await this.location(settings, plant);
        forecast = await this.forecast(location.lat, location.lon);
      } catch (e) {
        weatherError = e instanceof Error ? e.message : String(e);
      }
    }

    const plan = composePlan({
      settings, now, assumed, rule, perf: this.d.perf?.() ?? [], shape: liveR.status === 'fulfilled' ? liveR.value.shape : null, faults: await faultsP, setup: liveR.status === 'fulfilled' ? setupFrom(liveR.value.readings) : {},
      today: t0.value,
      yesterday: t1.status === 'fulfilled' ? t1.value : [],
      dayBefore: t2.status === 'fulfilled' ? t2.value : [],
      older: olderR.map((r) => (r.status === 'fulfilled' ? (r.value as Sample[]) : [])),
      live: liveR.status === 'fulfilled' ? liveR.value.sample : null,
      forecast, location, weatherError, plantName: plant.name, made: liveR.status === 'fulfilled' ? liveR.value.made : null, offsetH: Math.round(((this.nowN() - this.nowS()) / 3600) * 4) / 4,
      unreadable: liveR.status === 'fulfilled' && liveR.value.sample === null && Object.keys(liveR.value.readings).length > 0,
    });
    if (gen === this.gen) this.plan_ = { at: this.nowS(), v: plan };
    return plan;
  }
}
