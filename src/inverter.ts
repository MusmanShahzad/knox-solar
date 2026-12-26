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

/** Shared by live + history: field name → Sample. */
function toSample(get: (name: string) => unknown): Sample | null {
  const ts = parseNaive(String(get('Timestamp') ?? ''));
  if (ts === null) return null;
  const mode = String(get('Model') ?? '');
  const volts = numOrNull(get('Battery Voltage')), amps = numOrNull(get('Battery Charging Current'));
  return {
    ts,
    pvW: Math.max(0, numOrNull(get('PV1 Charging Power')) ?? 0),
    loadW: Math.max(0, numOrNull(get('AC Output Active Power')) ?? 0),
    battPct: numOrNull(get('Battery Capacity')),
    loadPct: numOrNull(get('Output Load Percent')),
    gridV: numOrNull(get('Grid Voltage')),
    onBattery: mode.toLowerCase().includes('battery'),
    ...(volts !== null && amps !== null ? { chargeW: Math.round(volts * amps) } : {}),
  };
}

/** `queryDeviceDataOneDay`: { title:[{title,unit}], row:[{field:[...]}] } → sorted, de-duplicated samples. */
export function parseHistory(raw: any): Sample[] {
  const titles: any[] = raw?.title;
  const rows: any[] = raw?.row;
  if (!Array.isArray(titles) || !Array.isArray(rows)) return [];
  const idx = new Map<string, number>();
  titles.forEach((t, i) => { const n = typeof t === 'string' ? t : t?.title; if (typeof n === 'string' && !idx.has(n)) idx.set(n, i); });
  if (!idx.has('Timestamp')) return [];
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
  const sample = toSample((n) => readings[n]?.value);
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

  constructor(private readonly t: Transport, private readonly nowS: () => number = () => Date.now() / 1000, private readonly nowN: () => Naive = nowNaive) {}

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

  private async resolveChain(): Promise<Chain> {
    try {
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
    if (!c.kind || !c.options.some((o) => o.value === value)) throw new ApiError('Not allowed');
    this.cache.delete(`ctrl:${c.id}`); this.cache.delete('live');
    const r = await this.t.call('ctrlDevice', { ...InverterClient.dev(await this.chain()), id: c.id, val: value }, true);
    if (Number(r?.status) === 1) throw new ApiError('ctrlDevice: the inverter refused');
    return Number(r?.status) === 0 ? true : null;
  }
}
