/** Inverter data on top of a Transport: device chain, live readings, daily history. */
import { Transport, ApiError, LoginRefused } from './transport.js';
import type { Sample } from './planner.js';
import { Control, explainRefusal, matchOption, parseControls } from './controls.js';
import { Naive, nowNaive, dateStr } from './naive.js';
import { Entry, SystemShape, interpret, plainName, shapeOf, Made, countersOf } from './readings.js';
export { plainName } from './readings.js';

export interface Reading { value: string; unit: string }
export type Readings = Record<string, Reading>;

/** Long-term production: a total for each day, from the platform's own daily totals or added up from the inverter's readings. */
export interface Records {
  days: Array<[string, number]>; months: Array<[string, number]>; totalKwh: number | null; bestDay: [string, number] | null; bestMonth: [string, number] | null; since: string | null;
  /** The most power the panels gave at one time: day, watts, time of day. Known only when built from readings. */
  peak?: [string, number, string] | null;
  /** The best power seen in each month, the same way. */
  peaks?: Array<[string, number]>;
  /** True while older days are still being collected. */
  filling?: boolean;
  /** The inverter's own counters: today, this month, this year, in all. */
  made?: Made | null;
}
export function summarise(days: Array<[string, number]>, totalKwh: number | null): Records {
  days = [...days].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const byMonth = new Map<string, number>();
  for (const [d, v] of days) byMonth.set(d.slice(0, 7), (byMonth.get(d.slice(0, 7)) ?? 0) + v);
  const months = [...byMonth].map(([k, v]) => [k, Math.round(v * 10) / 10] as [string, number]);
  const top = <T extends [string, number]>(v: T[]) => v.reduce<T | null>((a, b) => (!a || b[1] > a[1] ? b : a), null);
  return { days, months, totalKwh, bestDay: top(days), bestMonth: top(months), since: days[0]?.[0] ?? null };
}
export interface PlantInfo {
  name: string;
  city: string;
  province: string;
  country: string;
  lat: number | null;
  lon: number | null;
  nominalPowerW: number | null;
}

export interface Live {
  sample: Sample | null;
  /** The inverter's own count of what the panels made, where it sends one. */
  made: Made;
  /** What kind of system the readings describe. */
  shape: SystemShape | null;
  readings: Readings;
  /** Timestamp reported by the data logger. */
  ts: Naive | null;
}

const STATIC_TTL_S = 6 * 3600;
const LIVE_TTL_S = 240;
const STALE_LIVE_TTL_S = 30;
const TODAY_TTL_S = 240;
const PAST_TTL_S = 6 * 3600;
const COLLECTOR_INTERVAL_S = 300;

function numOrNull(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') {
    const t = v.trim();
    if (t === '' || t === '-') return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** `queryDeviceDataOneDay`: { title:[{title,unit}], row:[{field:[...]}] } → sorted, de-duplicated samples. */
export function parseHistory(raw: any): Sample[] {
  const titles: any[] = raw?.title;
  const rows: any[] = raw?.row;
  if (!Array.isArray(titles) || !Array.isArray(rows)) return [];
  const cols = titles.map((t) => ({ name: plainName(String((typeof t === 'string' ? t : t?.title) ?? '')), unit: String(t?.unit ?? '') }));
  if (!cols.some((c) => c.name === 'timestamp')) return [];
  const out: Sample[] = [];
  for (const r of rows) {
    const f = r?.field;
    if (!Array.isArray(f)) continue;
    const s = interpret(cols.map((c, i): Entry => ({ name: c.name, unit: c.unit, text: String(f[i] ?? '') })).filter((e) => e.name));
    if (s) out.push(s);
  }
  out.sort((a, b) => a.ts - b.ts);
  return out.filter((s, i) => i === 0 || s.ts !== out[i - 1].ts);
}

/** `queryDeviceLastData` comes as [{title,val,unit}] on some firmwares and {title:[],field:[]} on others. */
export function parseLive(raw: any, now: Naive | null = null): Live {
  const readings: Readings = {};
  if (Array.isArray(raw)) {
    for (const it of raw) {
      const name = it?.title;
      if (typeof name === 'string' && name && name !== 'id') readings[name] = { value: String(it.val ?? ''), unit: String(it.unit ?? '') };
    }
  } else if (Array.isArray(raw?.title) && Array.isArray(raw?.field)) {
    raw.title.forEach((t: any, i: number) => {
      const name = typeof t === 'string' ? t : t?.title;
      if (typeof name === 'string' && name && name !== 'id') {
        readings[name] = { value: String(raw.field[i] ?? ''), unit: String(t?.unit ?? '') };
      }
    });
  }
  const entries: Entry[] = Object.entries(readings).map(([name, r]) => ({ name: plainName(name), text: r.value, unit: r.unit }));
  const sample = interpret(entries, entries.length ? now : null);
  return { sample, readings, ts: sample?.ts ?? null, shape: entries.length ? shapeOf(entries) : null, made: countersOf(entries) };
}

function plantFrom(p: any): PlantInfo {
  const a = p?.address ?? {};
  const coord = (v: unknown) => { const n = numOrNull(v); return n; };
  let lat = coord(a.lat ?? p?.lat), lon = coord(a.lon ?? p?.lon);
  if (lat === null || lon === null || (lat === 0 && lon === 0) || Math.abs(lat) > 90 || Math.abs(lon) > 180) { lat = null; lon = null; }
  return {
    name: String(p?.name ?? ''),
    city: String(a.city ?? ''),
    province: String(a.province ?? ''),
    country: String(a.country ?? ''),
    lat, lon,
    nominalPowerW: numOrNull(p?.nominalPower),
  };
}

/** The account works, but there is no inverter data behind it yet. */
export class NoInverter extends ApiError {}

export interface Fault { text: string; at: string; until: string | null; open: boolean }
export interface DeviceInfo { plug: string; serial: string; online: boolean | null; firmware: string }
/** Everything on the account: plants, their Wi-Fi plugs, and the inverters behind each plug. */
export interface PlantDevices {
  id: string; name: string;
  plugs: Array<{ plug: string; name: string; online: boolean | null; inverters: Array<{ key: string; serial: string; current: boolean; now: DeviceNow | null }> }>;
}
/** One inverter at a glance, for choosing between several. */
export interface DeviceNow { battPct: number | null; pvW: number; loadW: number; gridW: number; source: 'wapda' | 'solar' | 'battery'; ageMin: number }
interface Tree { plant: any; plugs: Array<{ c: any; devs: any[] }> }
const keyOf = (pn: string, d: any) => [pn, d?.devcode, d?.devaddr, d?.sn].map((v) => (v === undefined || v === null ? '' : String(v))).join(',');
// 0 online, 1 offline, 2 fault, 3 standby, 4 warning and up: only 1 means contact is lost.
const onlineOf = (v: unknown) => { const n = numOrNull(v); return n === null ? null : n !== 1; };

export function parseFaults(raw: any): Fault[] {
  return (Array.isArray(raw?.warning) ? raw.warning : []).filter((w: any) => w?.desc).map((w: any) => ({
    text: String(w.desc), at: String(w.gts ?? ''), until: w.cts ? String(w.cts) : null, open: w.handle !== true && !w.cts,
  }));
}

interface Chain { collector: any;  pid: string; pn: string; dev: Record<string, unknown>; plant: PlantInfo }

export class InverterClient {
  private chainCache: { at: number; v: Chain } | null = null;
  private cache = new Map<string, { at: number; v: any }>();
  private chainInFlight: Promise<Chain> | null = null;

  constructor(private readonly t: Transport, private readonly nowS: () => number = () => Date.now() / 1000, private readonly nowN: () => Naive = nowNaive, private readonly pick: () => string = () => '') {}

  /** Start again from the account: after another inverter is chosen or a plug is added. */
  forget(): void { this.gen++; this.chainCache = null; this.chainInFlight = null; this.cache.clear(); }
  /** Counts the times it was told to forget: an answer that was asked for before then is about the old inverter and is not kept. */
  private gen = 0;

  private async cached<T>(key: string, ttl: number, fn: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(key);
    if (hit && this.nowS() - hit.at < ttl) return hit.v as T;
    const g = this.gen, v = await fn();
    if (g === this.gen) this.cache.set(key, { at: this.nowS(), v });
    return v;
  }

  /** plant → data collector → inverter, cached for 6 h. */
  private chain(): Promise<Chain> {
    if (this.chainCache && this.nowS() - this.chainCache.at < STATIC_TTL_S) return Promise.resolve(this.chainCache.v);
    if (!this.chainInFlight) { const p = this.resolveChain().finally(() => { if (this.chainInFlight === p) this.chainInFlight = null; }); this.chainInFlight = p; }
    return this.chainInFlight;
  }

  /** Every plant, plug and inverter on the account. Slower than the usual path, so only on request. */
  private tree(): Promise<Tree[]> {
    return this.cached('tree', 600, async () => {
      const plants = (await this.t.call('queryPlants', { page: 0, pagesize: 20 }))?.plant;
      const out: Tree[] = [];
      let budget = 12; // plugs looked at; accounts with more are installers' accounts
      for (const plant of Array.isArray(plants) ? plants.slice(0, 6) : []) {
        const t: Tree = { plant, plugs: [] };
        out.push(t);
        let cs: any[] = [];
        try { cs = (await this.t.call('queryCollectors', { plantid: String(plant.pid), page: 0, pagesize: 50 }))?.collector ?? []; } catch (e) { if (e instanceof LoginRefused) throw e; }
        for (const c of Array.isArray(cs) ? cs : []) {
          if (budget-- <= 0) break;
          let devs: any[] = [];
          try { devs = (await this.t.call('queryCollectorDevices', { pn: String(c.pn) }))?.dev ?? []; } catch (e) { if (e instanceof LoginRefused) throw e; }
          t.plugs.push({ c, devs: Array.isArray(devs) ? devs : [] });
        }
      }
      return out;
    });
  }

  async devices(): Promise<PlantDevices[]> {
    const [tree, now] = await Promise.all([this.tree(), this.chain().catch(() => null)]);
    const current = now ? keyOf(now.pn, now.dev) : '';
    // A glance at each inverter (the first eight), asked for together.
    let budget = 8;
    const glance = (pn: string, d: any): Promise<DeviceNow | null> => {
      if (budget-- <= 0) return Promise.resolve(null);
      const s = (v: unknown) => (v === undefined || v === null ? '' : String(v));
      return this.cached(`now:${keyOf(pn, d)}`, LIVE_TTL_S, async () => parseLive(await this.t.call('queryDeviceLastData', { pn, devcode: s(d.devcode), sn: s(d.sn), devaddr: s(d.devaddr) }), this.nowN()).sample)
        .then((x) => (x ? { battPct: x.battPct, pvW: Math.round(x.pvW), loadW: Math.round(x.loadW), gridW: Math.round(x.gridW ?? (x.onBattery ? 0 : x.loadW)), source: !x.onBattery ? 'wapda' as const : x.pvW >= x.loadW && x.pvW > 15 ? 'solar' as const : 'battery' as const, ageMin: Math.max(0, Math.round((this.nowN() - x.ts) / 60)) } : null), (e) => { if (e instanceof LoginRefused) throw e; return null; });
    };
    return Promise.all(tree.map(async (t) => ({
      id: String(t.plant.pid), name: String(t.plant.name ?? ''),
      plugs: await Promise.all(t.plugs.map(async ({ c, devs }) => ({
        plug: String(c.pn), name: String(c.alias ?? c.name ?? ''), online: onlineOf(c.status),
        inverters: await Promise.all(devs.map(async (d) => ({ key: keyOf(String(c.pn), d), serial: String(d.sn ?? ''), current: keyOf(String(c.pn), d) === current, now: await glance(String(c.pn), d) }))),
      }))),
    })));
  }

  /** Puts another Wi-Fi plug on the account's plant. Sent once. */
  async addPlug(plantId: string, pn: string, alias: string): Promise<void> {
    await this.t.call('addCollectorToPlant', { plantid: plantId, pn, alias }, true);
    this.forget();
  }

  /** Is this plug talking to Knox right now? */
  plugOnline(pn: string): Promise<boolean | null> {
    return this.cached(`plug:${pn}`, 8, async () => onlineOf((await this.t.call('queryCollectorStatus', { pn }))?.collector?.[0]?.status));
  }

  async renamePlug(pn: string, alias: string): Promise<void> {
    await this.t.call('editCollector', { pn, alias }, true);
    this.forget();
  }

  /** Restarts the Wi-Fi plug, not the inverter. False when the plug could not be reached. */
  async restartPlug(pn: string): Promise<boolean> {
    return numOrNull((await this.t.call('restartCollector', { pn }, true))?.ret) !== 2;
  }

  private async resolveChain(): Promise<Chain> {
    const g = this.gen;
    try {
      const want = this.pick();
      if (want) {
        for (const t of await this.tree()) for (const { c, devs } of t.plugs) for (const dev of devs) {
          if (keyOf(String(c.pn), dev) !== want) continue;
          const v: Chain = { collector: c, pid: String(t.plant.pid), pn: String(c.pn), dev, plant: plantFrom(t.plant) };
          if (g === this.gen) this.chainCache = { at: this.nowS(), v };
          return v;
        }
      }
      const plants = (await this.t.call('queryPlants', { page: 0, pagesize: 20 }))?.plant;
      if (!Array.isArray(plants) || plants.length === 0) throw new NoInverter('No solar plant found on this account');
      const pid = String(plants[0].pid);
      const collectors = (await this.t.call('queryCollectors', { plantid: pid, page: 0, pagesize: 50 }))?.collector;
      if (!Array.isArray(collectors) || collectors.length === 0) throw new NoInverter('No data collector found on this plant');
      const pn = String(collectors[0].pn);
      const devs = (await this.t.call('queryCollectorDevices', { pn }))?.dev;
      if (!Array.isArray(devs) || devs.length === 0) throw new NoInverter('No inverter found on this data collector');
      const v: Chain = { collector: collectors[0], pid, pn, dev: devs[0], plant: plantFrom(plants[0]) };
      if (g === this.gen) this.chainCache = { at: this.nowS(), v };
      return v;
    } catch (e) {
      // Keep working from a stale chain if the portal hiccups.
      if (this.chainCache && !(e instanceof LoginRefused)) return this.chainCache.v;
      throw e;
    }
  }

  private static dev(c: Chain): Record<string, string> {
    const s = (v: unknown) => (v === undefined || v === null ? '' : String(v));
    return { pn: c.pn, devcode: s(c.dev.devcode), sn: s(c.dev.sn), devaddr: s(c.dev.devaddr) };
  }

  async plant(): Promise<PlantInfo> { return (await this.chain()).plant; }

  /** What the plant made day by day over the last 13 months, and in all, as the platform keeps it. */
  async records(): Promise<Records> {
    const c = await this.chain();
    return this.cached(`records:${c.pid}`, 3 * 3600, async () => {
      const today = dateStr(this.nowN()), y = +today.slice(0, 4), m = +today.slice(5, 7), days: Array<[string, number]> = [];
      let failed = 0, perDevice = false;
      for (let k = 0; k < 13; k++) {
        const d = new Date(Date.UTC(y, m - 1 - k, 1)), ym = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
        try {
          // The plant's totals first; many inverters report them only per device, so that is asked next.
          const good = (x: any) => (x?.perday ?? []).some((p: any) => Number(p?.val) > 0);
          let r = perDevice ? null : await this.t.call('queryPlantEnergyMonthPerDay', { plantid: c.pid, date: ym }).catch((e) => { if (e instanceof LoginRefused) throw e; return null; });
          if (!good(r)) { const d = await this.t.call('queryDeviceEnergyMonthPerDay', { ...InverterClient.dev(c), date: ym }); if (good(d)) { r = d; perDevice = true; } else if (!r) r = d; }
          for (const p of r?.perday ?? []) { const v = Number(p?.val), day = String(p?.ts ?? '').slice(0, 10); if (v > 0 && v < 2000 && /^\d{4}-\d\d-\d\d$/.test(day) && day <= today) days.push([day, Math.round(v * 100) / 100]); }
        } catch (e) { if (e instanceof LoginRefused) throw e; if (++failed >= 3) break; }
      }
      if (failed >= 3 && !days.length) throw new Error('The inverter platform did not give the long-term history.');
      days.sort((a, b) => (a[0] < b[0] ? -1 : 1));
      let totalKwh: number | null = null;
      for (const [action, q] of [['queryPlantEnergyTotal', { plantid: c.pid }], ['queryDeviceEnergyTotal', InverterClient.dev(c)]] as const) {
        if (totalKwh !== null) break;
        try { const v = Number((await this.t.call(action, q))?.energy); if (v > 0) totalKwh = Math.round(v * 10) / 10; } catch (e) { if (e instanceof LoginRefused) throw e; }
      }
      return summarise(days, totalKwh);
    });
  }

  async live(): Promise<Live> {
    const c = await this.chain();
    // Check sooner when the logger is overdue (it reports every 5 minutes).
    const last = this.cache.get('live')?.v as Live | undefined;
    const overdue = last?.ts != null && this.nowN() - last.ts > COLLECTOR_INTERVAL_S;
    return this.cached('live', overdue ? STALE_LIVE_TTL_S : LIVE_TTL_S, async () => parseLive(await this.t.call('queryDeviceLastData', InverterClient.dev(c)), this.nowN()));
  }

  /** One calendar day of samples. Today is refreshed every few minutes; past days are cached for hours. */
  async history(date: string, keep = true): Promise<Sample[]> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new ApiError('Invalid date, expected YYYY-MM-DD');
    const c = await this.chain();
    const live = date >= dateStr(this.nowN());
    const ask = async () => {
      try { return parseHistory(await this.t.call('queryDeviceDataOneDay', { ...InverterClient.dev(c), date })); }
      catch (e) { if (e instanceof ApiError && !(e instanceof LoginRefused) && /NO_RECORD/.test(e.message)) return []; throw e; } // nothing recorded that day
    };
    if (!keep) return ask();
    // What was fetched while the day was still running is kept under another name, so it is never taken for the whole day.
    return this.cached(live ? `hist:${date}:live` : `hist:${date}`, live ? TODAY_TTL_S : PAST_TTL_S, ask);
  }

  async device(): Promise<DeviceInfo> {
    const c = await this.chain(), d = InverterClient.dev(c);
    const status = await this.cached('status', 120, async () => {
      const r = await this.t.call('queryDeviceStatus', { device: `${d.pn},${d.devcode},${d.devaddr},${d.sn}` });
      return numOrNull(r?.device?.[0]?.status);
    }).catch(() => null);
    return { plug: d.pn, serial: d.sn, online: status === null ? null : status !== 1, firmware: String(c.collector?.fireware ?? c.collector?.firmware ?? '') };
  }

  /** The inverter's own fault log, newest first. */
  async faults(): Promise<Fault[]> {
    const d = InverterClient.dev(await this.chain());
    return this.cached('faults', 600, async () => {
      try { return parseFaults(await this.t.call('queryDeviceWarning', { ...d, i18n: 'en_US', page: 0, pagesize: 20 })); } catch (e) {
        if (e instanceof ApiError && /NO_RECORD|NOT_FOUND_DEVICE_WARNING/.test(e.message)) return [];
        throw e;
      }
    });
  }

  /** Which settings this model has. */
  async controls(): Promise<Control[]> {
    const d = InverterClient.dev(await this.chain());
    return this.cached('controls', STATIC_TTL_S, async () => {
      try { return parseControls(await this.t.call('queryDeviceCtrlField', { ...d, i18n: 'en_US' })); } catch (e) {
        if (explainRefusal(e)) return []; // no settings over the internet for this model or account
        throw e;
      }
    });
  }

  /** Asks the inverter itself, which takes a few seconds. Null when it does not answer. */
  async readControl(c: Control, fresh = false): Promise<string | null> {
    if (fresh) this.cache.delete(`ctrl:${c.id}`);
    try {
      return await this.cached(`ctrl:${c.id}`, 300, async () => {
        const v = matchOption(c, (await this.t.call('queryDeviceCtrlValue', { ...InverterClient.dev(await this.chain()), id: c.id, i18n: 'en_US' }, true))?.val);
        if (v === null) throw new ApiError('No value');
        return v;
      });
    } catch (e) { if (e instanceof LoginRefused) throw e; return null; }
  }

  /** Sends one change. Returns true when the inverter took it, null when nobody confirmed. */
  async writeControl(c: Control, value: string): Promise<true | null> {
    if (!c.level || !c.options.some((o) => o.value === value)) throw new ApiError('Not allowed');
    this.cache.delete(`ctrl:${c.id}`); this.cache.delete('live');
    const r = await this.t.call('ctrlDevice', { ...InverterClient.dev(await this.chain()), id: c.id, val: value }, true);
    if (Number(r?.status) === 1) throw new ApiError('ctrlDevice: the inverter refused');
    return Number(r?.status) === 0 ? true : null;
  }
}
