/**
 * Turns one set of inverter readings into a Sample, whatever the model calls things.
 *
 * Inverters on this platform differ a lot: some name a mode ("Line Mode"), some report grid power with a sign, some only
 * currents; some have two or three strings of panels or three phases; some have no battery at all and only say what the
 * panels make; some send spare power back to the grid. The rules here were written against recorded readings of about
 * thirty models (see the credits) and are tested against the same shapes.
 */
import type { Sample } from './planner.js';
import { Naive, parseNaive } from './naive.js';

/** One reading: name without case, spaces or punctuation; its text; its unit. */
export interface Entry { name: string; text: string; unit: string }

export const plainName = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');

function numOrNull(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (t === '' || t === '-' || t === '--') return null;
  // A figure with a comma is left unread: "1,200" is twelve hundred in one country and one point two in another.
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}
/** Loggers now and then send a garbled value such as 538%. */
const pct = (v: number | null) => (v !== null && v >= 0 && v <= 100 ? v : null);

const MODE_FIELDS = ['model', 'operatingmode', 'operationmode', 'workingmode', 'workmode', 'workstate', 'workingstate', 'invertermode', 'thecurrentstateofthemachine'];
const PV_TOTAL = ['solartotalpanelpower', 'pvinputpower', 'pvpower', 'totalpvpower', 'pvtotalpower', 'dcinputpower', 'pvchargingpower', 'pvchargepower', 'pvchargerpower', 'solarpower', 'chargerpower'];
const AC_OUT = ['actotalactivepower', 'acactivepower', 'outputpower', 'outputactivepower', 'activepower', 'acoutputactivepower'];
const LOAD = ['totalactivepoweroftheload', 'pload', 'loadpower', 'loadactivepower', 'acoutputactivepower', 'outputactivepower', 'totaloutputactivepower'];
const SOC = ['batterycapacity', 'stateofcharge', 'batterysoc', 'bmssoc', 'soc', 'bmslithiumbatterycapacitysoc', 'batterypercentage', 'batterylevel'];
const GRID_V = ['gridvoltage', 'mainsvoltage', 'utilityvoltage', 'acinputvoltage', 'acintputvoltage', 'inputvoltage', 'l1mainsvoltage', 'gridrvoltage', 'gridvoltagea'];

/** What a set of readings says about the kind of system, for showing only what applies. */
export interface SystemShape { battery: boolean; strings: number; phases: number; canExport: boolean }

class Bag {
  private first = new Map<string, Entry>();
  constructor(readonly all: Entry[]) { for (const e of all) if (!this.first.has(e.name)) this.first.set(e.name, e); }
  has(name: string) { return this.first.has(name); }
  text(name: string) { return this.first.get(name)?.text ?? ''; }
  num(...names: string[]): number | null { for (const n of names) { const v = numOrNull(this.first.get(n)?.text); if (v !== null) return v; } return null; }
  /** Power in watts: bigger inverters report kilowatts. */
  static watts(e: Entry): number | null { const v = numOrNull(e.text); return v === null ? null : /^kw$/i.test(e.unit.trim()) ? v * 1000 : v; }
  watts(...names: string[]): number | null { for (const n of names) { const e = this.first.get(n); const v = e ? Bag.watts(e) : null; if (v !== null) return v; } return null; }
  /** Numbered things such as PV1, PV2 or L1, L2, L3: one value per number, in order. */
  numbered(re: RegExp): Map<number, number> {
    const out = new Map<number, number>();
    for (const e of this.all) { const m = re.exec(e.name); const v = m ? Bag.watts(e) : null; if (m && v !== null && !out.has(+m[1])) out.set(+m[1], v); }
    return new Map([...out].sort((x, y) => x[0] - y[0]));
  }
}

const STRING_POWER = /^(?:pv|solarpanel|dcinput|mppt)(\d)(?:input|charging|charger|charge)?power$/;
const PHASE_LOAD = /^(?:outputl|loadl|l)(\d)(?:load|output)?activepower$/;

export function shapeOf(entries: Entry[]): SystemShape {
  const b = new Bag(entries);
  const battery = entries.some((e) => /^batt|soc$|^bms/.test(e.name));
  const phases = entries.some((e) => /^(l3|outputl3|gridcphase|gridt(voltage|current)|acsidecphase|gridcaline)/.test(e.name) && (numOrNull(e.text) ?? 0) > 0) ? 3 : 1;
  const canExport = entries.some((e) => /sell|feedtogri|feedin|gridtie/.test(e.name)) || (b.watts('gridpower', 'pgrid') ?? 0) < 0 || !battery;
  return { battery, strings: Math.max(b.numbered(STRING_POWER).size, b.watts(...PV_TOTAL) !== null ? 1 : 0), phases, canExport };
}

/** `fallbackTs`: used when a live reading carries no time of its own. */
export function interpret(entries: Entry[], fallbackTs: Naive | null = null): Sample | null {
  const b = new Bag(entries);
  const ts = parseNaive(b.text('timestamp')) ?? fallbackTs;
  if (ts === null) return null;

  // Sun: every string of panels added up, or the one total the inverter gives.
  const strings = b.numbered(STRING_POWER);
  let pv = b.watts(...PV_TOTAL);
  if (strings.size) {
    pv = [...strings.values()].reduce((a, v) => a + Math.max(0, v), 0);
    // "PV Charging power" beside "PV2 Charging power" is string one under another name.
    if (!strings.has(1)) pv += Math.max(0, b.watts('pvchargingpower', 'pvinputpower', 'pvpower') ?? 0);
  }

  const hasBattery = entries.some((e) => /^batt|soc$|^bms/.test(e.name));
  const acOut = b.watts(...AC_OUT);
  // An inverter with no battery only turns sun into mains power: what it puts out is what the panels make.
  if (!hasBattery) {
    const made = acOut ?? pv;
    if (made === null) return null;
    const w = Math.max(0, made);
    return { ts, pvW: w, loadW: w, battPct: null, loadPct: null, gridV: b.num(...GRID_V), onBattery: true, gridW: 0, pvOnly: true, ...(strings.size > 1 ? { strings: [...strings.values()].map((v) => Math.round(Math.max(0, v))) } : {}) };
  }

  // House: one total, or the phases added up.
  let load = b.watts(...LOAD);
  const phases = b.numbered(PHASE_LOAD);
  const phaseA = b.watts('loadaphaseactivepower');
  if (phaseA !== null && !phases.has(1)) phases.set(1, phaseA);
  if (load === null && phases.size) load = [...phases.values()].reduce((a, v) => a + Math.max(0, v), 0);
  load ??= b.watts('outputpower');
  if (load === null && pv === null) return null; // a model this app cannot read
  const pvW = Math.max(0, pv ?? 0), loadW = Math.max(0, load ?? 0);

  let mode: 'grid' | 'own' | null = null;
  for (const n of MODE_FIELDS) {
    const v = b.text(n).toLowerCase();
    if (!v || (n === 'model' && !v.includes('mode'))) continue; // "Model" is a product name on some inverters
    mode = /hybrid|grid.?tie|normal/.test(v) ? null : /off.?grid|batt|invert|solar|pv|contravariant/.test(v) ? 'own' : /line|mains|grid|utility|bypass/.test(v) ? 'grid' : null;
    break;
  }

  const gridV = b.num(...GRID_V);
  const gridUp = gridV === null || gridV >= 100;
  // Grid power with a sign: taking is positive, giving back is negative.
  const gp = b.watts('gridpower', 'pgrid', 'gridactivepower', 'mainspower');
  const feed = b.watts('solarfeedtogridpower', 'feedinpower', 'gridfeedinpower');

  // Battery: stated powers, else both currents, else one signed figure whose sign has to be worked out.
  const volts = b.num('batteryvoltage');
  let charge = b.watts('batterychargingpower', 'batterychargepower', 'chargingpower'), discharge = b.watts('batterydischargepower', 'batterydischargingpower');
  const chargeA = b.num('batterychargingcurrent', 'batterychargecurrent', 'chargingcurrent'), dischargeA = b.num('batterydischargecurrent', 'batterydischargingcurrent');
  if (volts !== null && chargeA !== null && dischargeA !== null) { charge ??= volts * Math.max(0, chargeA); discharge ??= volts * Math.max(0, dischargeA); }
  if (charge === null || discharge === null) {
    let signed = b.watts('batterypower', 'battpower');
    const amps = b.num('batterycurrent', 'battcurrent', 'bmslithiumbatterycurrent');
    if (signed === null && amps !== null && volts !== null) signed = amps * volts;
    if (signed !== null) {
      // Negative always means giving. Positive means taking only when there is something to take from.
      const spare = pvW + Math.max(0, gp ?? 0) > loadW * 0.9 || mode === 'grid';
      if (signed < 0 || !spare) { discharge ??= Math.abs(signed); charge ??= 0; } else { charge ??= signed; discharge ??= 0; }
    } else if (volts !== null) {
      if (chargeA !== null) charge ??= volts * Math.max(0, chargeA);
      if (dischargeA !== null) discharge ??= volts * Math.max(0, dischargeA);
    }
  }
  const chargeW = charge === null ? null : Math.round(Math.max(0, charge)), dischargeW = discharge === null ? null : Math.round(Math.max(0, discharge));

  let battPct = pct(b.num(...SOC));
  if (battPct === null) { const e = entries.find((x) => x.unit.trim() === '%' && x.name.includes('soc') && !/protect|recover|low|set|point|stop|restart|back|cut/.test(x.name)); battPct = pct(e ? numOrNull(e.text) : null); }
  // No level from the inverter: judge it from the voltage, and say so. Rough, and too high while charging.
  let battEst = false;
  if (battPct === null && volts !== null && volts > 9) {
    const per12 = volts / (volts < 18 ? 1 : volts < 36 ? 2 : 4);
    battPct = Math.round(Math.max(0, Math.min(100, ((per12 - 11.6) / (13.3 - 11.6)) * 100))); battEst = true;
  }
  const rawLoadPct = b.num('outputloadpercent', 'loadpercent', 'loadpercentage', 'acoutputload', 'loadl1percentage', 'aphaseloadrate');
  const loadPct = rawLoadPct !== null && rawLoadPct >= 0 && rawLoadPct <= 200 ? rawLoadPct : null; // loggers do send garbled ones
  const returnV = b.num('backtodischargevoltage', 'batteryredischargevoltage'), leaveV = b.num('batteryrechargevoltage', 'backtogridvoltage', 'backtoutilityvoltage');

  const s: Sample = {
    ts, pvW, loadW, battPct, loadPct, gridV,
    onBattery: mode !== 'grid',
    ...(chargeW !== null ? { chargeW } : {}), ...(dischargeW !== null ? { dischargeW } : {}),
    ...(volts !== null ? { battV: volts } : {}), ...(battEst ? { battEst } : {}), ...(returnV !== null && returnV > 0 ? { returnV } : {}), ...(leaveV !== null && leaveV > 0 ? { leaveV } : {}),
    ...(strings.size > 1 ? { strings: [...strings.values()].map((v) => Math.round(Math.max(0, v))) } : {}),
    ...(phases.size > 1 ? { phases: [...phases.entries()].sort((x, y) => x[0] - y[0]).map(([, v]) => Math.round(Math.max(0, v))) } : {}),
  };

  // Power going back to the grid cannot be more than the sun and the battery are giving.
  const sold = Math.max(0, feed ?? (gp !== null && gp < 0 ? -gp : 0));
  if (sold >= 20 && sold <= pvW + (dischargeW ?? 0) + 60) s.exportW = Math.round(sold);

  if (gp !== null && gridUp) {
    // The inverter measures what it takes from the grid: nothing to work out.
    s.gridW = Math.round(Math.max(0, gp));
    s.onBattery = s.gridW < Math.max(30, 0.05 * loadW);
    if (s.onBattery) s.gridW = 0;
  } else if (mode === null) {
    let gridW = 0;
    // Whole amps and conversion losses make small gaps meaningless.
    if (gridUp && (chargeW !== null || dischargeW !== null)) {
      const need = loadW + (chargeW ?? 0), gap = need - pvW - (dischargeW ?? 0);
      if (gap > Math.max(60, 0.12 * need)) gridW = Math.round(gap);
    }
    s.gridW = gridW; s.onBattery = gridW === 0;
  } else if (!gridUp) s.onBattery = true; // a mode cannot say "line" with no line
  return s;
}

/** What the inverter itself has counted the panels making: today, this month, this year and since it was installed (kWh). */
export interface Made { todayKwh: number | null; monthKwh: number | null; yearKwh: number | null; totalKwh: number | null }
const OTHER_ENERGY = /charg|grid|load|feed|output|consum|bat|import|export|sell|buy|mains|utility|^ac|reset/;
/**
 * Many models send these as ordinary readings. They are read by their unit, because the names vary and some labels lie
 * (a lifetime figure marked kWh that is really Wh).
 */
export function countersOf(entries: Entry[]): Made {
  const out: Made = { todayKwh: null, monthKwh: null, yearKwh: null, totalKwh: null };
  for (const e of entries) {
    const n = plainName(e.name), unit = e.unit.trim().toLowerCase(), read = numOrNull(e.text), v = read ?? NaN; // an empty field is no count, not a count of zero
    if (!/^(wh|kwh|mwh)$/.test(unit) || read === null || v < 0 || OTHER_ENERGY.test(n) || !/generation|energy|yield|production/.test(n)) continue;
    const kwh = unit === 'wh' ? v / 1000 : unit === 'mwh' ? v * 1000 : v;
    const key = /today|daily|ofday|oftheday|^day/.test(n) ? 'todayKwh' : /month/.test(n) ? 'monthKwh' : /year|annual/.test(n) ? 'yearKwh' : /total|accumulat|cumulat|lifetime/.test(n) ? 'totalKwh' : null;
    if (key && out[key] === null) out[key] = kwh;
  }
  // A house does not make 500 kWh in a day or five million in its life: such a figure was in Wh.
  if (out.todayKwh !== null && out.todayKwh > 500) out.todayKwh /= 1000;
  if (out.totalKwh !== null && (out.totalKwh > 5e6 || (out.yearKwh !== null && out.yearKwh >= 300 && out.totalKwh > out.yearKwh * 200 && out.totalKwh / 1000 >= out.yearKwh))) out.totalKwh /= 1000;
  const r = (x: number | null, d: number) => (x === null ? null : Math.round(x * d) / d);
  return { todayKwh: r(out.todayKwh, 100), monthKwh: r(out.monthKwh, 10), yearKwh: r(out.yearKwh, 1), totalKwh: r(out.totalKwh, 1) };
}
