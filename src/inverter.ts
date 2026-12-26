/** Inverter data on top of a Transport: device chain, live readings, daily history. */
import { Transport, ApiError, LoginRefused } from './transport.js';
import type { Sample } from './planner.js';
import { Control, explainRefusal, matchOption, parseControls } from './controls.js';
import { Naive, nowNaive, parseNaive, dateStr } from './naive.js';

export interface Reading { value: string; unit: string }
export type Readings = Record<string, Reading>;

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

/** Loggers now and then send a garbled value such as 538%. */
const pct = (v: number | null) => (v !== null && v >= 0 && v <= 100 ? v : null);

/** Models name the same reading differently ("AC Output Active Power", "AC output active power"): compare without case or spacing. */
export const plainName = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
const MODE_FIELDS = ['model', 'operatingmode', 'operationmode', 'workingmode', 'workmode', 'workstate', 'workingstate', 'invertermode'];

/**
 * Shared by live + history: plain field name → Sample.
 *
 * Some models say which mode they are in ("Line Mode", "Battery Mode"). Others, like the 6.2 kW hybrid, mix sun, battery and
 * WAPDA at the same moment and only report the powers; there WAPDA is whatever the sun and the battery do not explain.
 */
function toSample(get: (plain: string) => unknown): Sample | null {
  const ts = parseNaive(String(get('timestamp') ?? ''));
  if (ts === null) return null;
  const num = (...names: string[]) => { for (const n of names) { const v = numOrNull(get(n)); if (v !== null) return v; } return null; };
  let pv: number | null = null;
  for (const k of [1, 2, 3]) {
    const v = num(`pv${k}inputpower`, `pv${k}chargingpower`, `pv${k}chargerpower`, `pv${k}power`);
    if (v !== null) pv = (pv ?? 0) + Math.max(0, v);
  }
  pv ??= num('pvinputpower', 'pvpower', 'totalpvpower', 'pvtotalpower', 'pvchargingpower', 'pvchargepower', 'solarpower');
  const load = num('acoutputactivepower', 'outputactivepower', 'totaloutputactivepower', 'loadactivepower', 'loadpower', 'outputpower');
  if (load === null && pv === null) return null; // a model this app cannot read
  const pvW = Math.max(0, pv ?? 0), loadW = Math.max(0, load ?? 0);

  let mode: 'grid' | 'own' | null = null;
  for (const n of MODE_FIELDS) {
    const v = String(get(n) ?? '').toLowerCase();
    if (!v || (n === 'model' && !v.includes('mode'))) continue; // "Model" is a product name on some inverters
    mode = /hybrid/.test(v) ? null : /off.?grid|batt|invert|solar|pv/.test(v) ? 'own' : /line|mains|grid|utility|bypass/.test(v) ? 'grid' : null;
    break;
  }
  const volts = num('batteryvoltage'), chargeA = num('batterychargingcurrent', 'batterychargecurrent'), dischargeA = num('batterydischargingcurrent', 'batterydischargecurrent');
  const chargeW = volts !== null && chargeA !== null ? Math.round(volts * Math.max(0, chargeA)) : null;
  const dischargeW = volts !== null && dischargeA !== null ? Math.round(volts * Math.max(0, dischargeA)) : null;
  const gridV = num('gridvoltage', 'mainsvoltage', 'utilityvoltage', 'acinputvoltage');
  const returnV = num('backtodischargevoltage', 'batteryredischargevoltage'), leaveV = num('batteryrechargevoltage', 'backtogridvoltage', 'backtoutilityvoltage');
  const s: Sample = {
    ts, pvW, loadW,
    battPct: pct(num('batterycapacity', 'batterysoc', 'batterypercentage', 'batterylevel')),
    loadPct: num('outputloadpercent', 'loadpercent', 'loadpercentage'),
    gridV,
    onBattery: mode !== 'grid',
    ...(chargeW !== null ? { chargeW } : {}), ...(dischargeW !== null ? { dischargeW } : {}),
    ...(volts !== null ? { battV: volts } : {}), ...(returnV !== null && returnV > 0 ? { returnV } : {}), ...(leaveV !== null && leaveV > 0 ? { leaveV } : {}),
  };
  if (mode === null) {
    let gridW = 0;
    // Whole amps and conversion losses make small gaps meaningless.
    if ((gridV === null || gridV >= 100) && chargeW !== null && dischargeW !== null) {
      const need = loadW + chargeW, gap = need - pvW - dischargeW;
      if (gap > Math.max(60, 0.12 * need)) gridW = Math.round(gap);
    }
    s.gridW = gridW; s.onBattery = gridW === 0;
  }
  return s;
}

/** `queryDeviceDataOneDay`: { title:[{title,unit}], row:[{field:[...]}] } → sorted, de-duplicated samples. */
export function parseHistory(raw: any): Sample[] {
  const titles: any[] = raw?.title;
  const rows: any[] = raw?.row;
  if (!Array.isArray(titles) || !Array.isArray(rows)) return [];
  const idx = new Map<string, number>();
  titles.forEach((t, i) => { const n = typeof t === 'string' ? t : t?.title; if (typeof n === 'string' && !idx.has(plainName(n))) idx.set(plainName(n), i); });
  if (!idx.has('timestamp')) return [];
  const out: Sample[] = [];
  for (const r of rows) {
    const f = r?.field;
    if (!Array.isArray(f)) continue;
    const s = toSample((name) => { const i = idx.get(name); return i === undefined ? undefined : f[i]; });
    if (s) out.push(s);
  }
  out.sort((a, b) => a.ts - b.ts);
  return out.filter((s, i) => i === 0 || s.ts !== out[i - 1].ts);
}

/** `queryDeviceLastData` comes as [{title,val,unit}] on some firmwares and {title:[],field:[]} on others. */
export function parseLive(raw: any): Live {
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
  const plain = new Map<string, string>();
  for (const [name, r] of Object.entries(readings)) if (!plain.has(plainName(name))) plain.set(plainName(name), r.value);
  const sample = toSample((n) => plain.get(n));
  return { sample, readings, ts: sample?.ts ?? null };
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
const onlineOf = (v: unknown) => { const n = numOrNull(v); return n === null ? null : n === 0; };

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
  forget(): void { this.chainCache = null; this.cache.clear(); }

  private async cached<T>(key: string, ttl: number, fn: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(key);
    if (hit && this.nowS() - hit.at < ttl) return hit.v as T;
    const v = await fn();
    this.cache.set(key, { at: this.nowS(), v });
    return v;
  }

  /** plant → data collector → inverter, cached for 6 h. */
  private chain(): Promise<Chain> {
    if (this.chainCache && this.nowS() - this.chainCache.at < STATIC_TTL_S) return Promise.resolve(this.chainCache.v);
    this.chainInFlight ??= this.resolveChain().finally(() => { this.chainInFlight = null; });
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
      return this.cached(`now:${keyOf(pn, d)}`, LIVE_TTL_S, async () => parseLive(await this.t.call('queryDeviceLastData', { pn, devcode: s(d.devcode), sn: s(d.sn), devaddr: s(d.devaddr) })).sample)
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

  private async resolveChain(): Promise<Chain> {
    try {
      const want = this.pick();
      if (want) {
        for (const t of await this.tree()) for (const { c, devs } of t.plugs) for (const dev of devs) {
          if (keyOf(String(c.pn), dev) !== want) continue;
          const v: Chain = { collector: c, pid: String(t.plant.pid), pn: String(c.pn), dev, plant: plantFrom(t.plant) };
          this.chainCache = { at: this.nowS(), v };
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
      this.chainCache = { at: this.nowS(), v };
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

  async live(): Promise<Live> {
    const c = await this.chain();
    // Check sooner when the logger is overdue (it reports every 5 minutes).
    const last = this.cache.get('live')?.v as Live | undefined;
    const overdue = last?.ts != null && this.nowN() - last.ts > COLLECTOR_INTERVAL_S;
    return this.cached('live', overdue ? STALE_LIVE_TTL_S : LIVE_TTL_S, async () => parseLive(await this.t.call('queryDeviceLastData', InverterClient.dev(c))));
  }

  /** One calendar day of samples. Today is refreshed every few minutes; past days are cached for hours. */
  async history(date: string): Promise<Sample[]> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new ApiError('Invalid date, expected YYYY-MM-DD');
    const c = await this.chain();
    const ttl = date === dateStr(this.nowN()) ? TODAY_TTL_S : PAST_TTL_S;
    return this.cached(`hist:${date}`, ttl, async () => parseHistory(await this.t.call('queryDeviceDataOneDay', { ...InverterClient.dev(c), date })));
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
