/**
 * A simulated Knox system for trying the dashboard without an inverter (KNOX_MOCK=1) and for tests.
 * It speaks the same wire format as the real portal, so the real parsers and planner run on it.
 */
import { ApiError, Transport } from './transport.js';
import type { HourForecast } from './planner.js';
import type { WeatherProvider } from './weather.js';
import { Naive, dateStr, hhmm, nowNaive, parseNaive, startOfDay } from './naive.js';

const PANEL_W = 5000;
const BATT_WH = 4800;
const ACTUAL_PR = 0.78;
const FLOOR = 20;

function hash01(s: string, salt = 0): number {
  let h = 2166136261 ^ salt;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return ((h >>> 0) % 100000) / 100000;
}

interface Row { ts: Naive; out: boolean; line: boolean; pvW: number; loadW: number; soc: number; chgA: number; disA: number }

export class MockWorld {
  private days = new Map<string, Row[]>();
  constructor(private readonly nowN: () => Naive = nowNaive) {}

  /** Fraction of clear-sky sun that reaches the panels (0.15 – 1). */
  clearness(date: string, hour: number): number {
    const base = 0.35 + 0.65 * hash01(date);
    const phase = hash01(date, 7) * 6.28;
    return Math.min(1, Math.max(0.15, base + 0.12 * Math.sin(hour * 1.1 + phase)));
  }

  /** Clear-sky irradiance, W/m² (winter day: 07:00 – 17:12). */
  static clearSky(h: number): number {
    const x = (h - 7) / 10.2;
    return x > 0 && x < 1 ? 900 * Math.sin(Math.PI * x) ** 1.3 : 0;
  }

  static loadAt(date: string, h: number): number {
    let w = 220 + (Math.floor(h * 60) % 60 < 20 ? 120 : 0);
    if (h >= 6.5 && h < 7.2) w += 1800; // geyser / kettle
    if (hash01(date, 3) > 0.45 && h >= 10 && h < 10.75) w += 2300; // washing machine + iron
    if (hash01(date, 5) > 0.5 && h >= 13 && h < 15.5) w += 1000; // AC
    if (h >= 18.5 && h < 23.5) w += 350; // lights, TV, fans
    if (hash01(date, 11) > 0.55 && h >= 21.5 && h < 23) w += 900; // bedroom AC
    if (h >= 23.5 || h < 6) w += 150;
    return w * (1 + 0.08 * Math.sin(h * 37 + hash01(date, 9) * 6));
  }

  day(date: string, depth = 0): Row[] {
    const hit = this.days.get(date);
    if (hit) return hit;
    const day0 = parseNaive(`${date} 00:00:00`)!;
    let soc = 60;
    if (depth < 4) {
      const prev = this.day(dateStr(day0 - 86400), depth + 1);
      soc = prev[prev.length - 1].soc;
    }
    let line = soc <= FLOOR;
    const rows: Row[] = [];
    const dtH = 1 / 12;
    for (let k = 0; k < 288; k++) {
      const h = k / 12;
      const rad = MockWorld.clearSky(h) * this.clearness(date, h);
      const pvW = Math.round(PANEL_W * ACTUAL_PR * (rad / 1000));
      const loadW = Math.round(MockWorld.loadAt(date, h));
      // Load-shedding on some evenings: WAPDA is gone, so the battery carries the house whatever its level.
      const out = hash01(date, 13) > 0.55 && h >= 19.5 && h < 20.75;
      if (out) line = false;
      let chg = 0, dis = 0;
      if (!line) {
        const net = pvW - loadW;
        if (net >= 0) { const dSoc = (net * dtH * 0.92 / BATT_WH) * 100; chg = Math.min(dSoc, 100 - soc); soc += chg; }
        else { dis = (-net * dtH / 0.92 / BATT_WH) * 100; soc -= dis; if (out) soc = Math.max(5, soc); else if (soc <= FLOOR) { soc = FLOOR; line = true; } }
      } else {
        const dSoc = (pvW * dtH * 0.92 / BATT_WH) * 100; chg = Math.min(dSoc, 100 - soc); soc += chg;
        if (soc >= 40 || (pvW > loadW + 200 && soc >= 25)) line = false;
      }
      rows.push({ ts: day0 + k * 300, out, line, pvW, loadW, soc, chgA: Math.round((chg / 100 * BATT_WH / dtH) / 25.6 * 10) / 10, disA: Math.round((dis / 100 * BATT_WH / dtH) / 25.6 * 10) / 10 });
    }
    this.days.set(date, rows);
    return rows;
  }

  /** What the portal has right now: rows up to the last finished 5-minute report (it lags a little). */
  visible(date: string): Row[] {
    const lastReport = Math.floor((this.nowN() - 90) / 300) * 300;
    return this.day(date).filter((r) => r.ts <= lastReport);
  }

  forecast(): HourForecast[] {
    const t0 = startOfDay(this.nowN()) - 3 * 86400; // like the real service: 3 past days + today + 2
    const out: HourForecast[] = [];
    for (let k = 0; k < 144; k++) {
      const time = t0 + k * 3600;
      const date = dateStr(time);
      const h = (k % 24) + 0.5;
      const noise = 1 + 0.1 * Math.sin(k * 2.3 + 1);
      const clear = this.clearness(date, h);
      out.push({ time, radiationWm2: Math.round(MockWorld.clearSky(h) * clear * noise), cloudPct: Math.round((1 - clear) * 100), tempC: 14 + 8 * Math.sin(((h - 9) / 24) * 6.28) });
    }
    return out;
  }
}

const TITLES = [
  ['Timestamp', ''], ['Model', ''], ['PV1 Input Voltage', 'V'], ['PV1 Charging Power', 'W'], ['AC Output Active Power', 'W'],
  ['Output Load Percent', '%'], ['Grid Voltage', 'V'], ['Battery Capacity', '%'], ['Battery Voltage', 'V'],
  ['Battery Charging Current', 'A'], ['Battery Discharge Current', 'A'],
] as const;

function fields(r: Row): string[] {
  const ts = `${dateStr(r.ts)} ${hhmm(r.ts)}:00`;
  return [
    ts, r.line ? 'Line Mode' : 'Battery Mode', r.pvW > 0 ? String(Math.round(150 + r.pvW / 40)) : '0', String(r.pvW), String(r.loadW),
    String(Math.round(r.loadW / 50)), r.out ? '0' : String(228 + Math.round(hash01(ts) * 6)), String(Math.round(r.soc)),
    (22.5 + (5 * r.soc) / 100).toFixed(1), String(r.chgA), String(r.disA),
  ];
}

/** Names and codes as a real 24 V hybrid reports them. */
const MOCK_FIELDS: Array<{ id: string; name: string; unit?: string; item?: Array<{ key: string; val: string }>; now: string }> = [
  { id: 'bse_output_source_priority', name: 'Output source priority', item: [{ key: '12336', val: 'Utility first' }, { key: '12337', val: 'Solar first' }, { key: '12338', val: 'SBU priority' }], now: 'SBU priority' },
  { id: 'bat_charger_source_priority', name: 'Charger source priority', item: [{ key: '12337', val: 'Solar first' }, { key: '12338', val: 'Solar and Utility' }, { key: '12339', val: 'Solar only' }], now: 'Solar only' },
  { id: 'ctl_buzzer', name: 'Buzzer alarm', item: [{ key: '0', val: 'Off' }, { key: '1', val: 'On' }], now: '1' },
  { id: 'bat_max_charging_current', name: 'Max charging current', unit: 'A', now: '60' },
  { id: 'bat_charging_bulk_voltage', name: 'Bulk charging voltage', unit: 'V', now: '28.2' },
  { id: 'bat_battery_charging_voltage', name: 'Back To Grid Voltage', item: [{ key: '220', val: '22.0' }, { key: '230', val: '23.0' }, { key: '240', val: '24.0' }], now: '23.0' },
  { id: 'bat_battery_dischargevoltage', name: 'Back To Discharge Voltage', item: [{ key: '000', val: 'FULL' }, { key: '250', val: '25.0' }, { key: '260', val: '26.0' }, { key: '270', val: '27.0' }], now: '27.0' },
  { id: 'gd_bse_output_frequency', name: 'AC Output Rating Frequency', item: [{ key: '50', val: '50.0' }, { key: '60', val: '60.0' }], now: '50.0' },
  { id: 'std_feed', name: 'Solar Feed To Grid', item: [{ key: '68', val: 'Disable' }, { key: '69', val: 'Enable' }], now: 'Disable' },
  { id: 'sys_set_default', name: 'Restore To The Default', item: [{ key: '49', val: 'Restore To The Default' }], now: '' },
  { id: 'bat_type', name: 'Battery type', item: [{ key: '0', val: 'AGM' }, { key: '1', val: 'Flooded' }, { key: '2', val: 'User' }], now: '2' },
];

export class MockTransport implements Transport {
  readonly world: MockWorld;
  private set = new Map<string, string>();
  private plugs = ['W0000000000001'];
  private names = new Map<string, string>();
  constructor(private readonly nowN: () => Naive = nowNaive) { this.world = new MockWorld(nowN); }

  async call(action: string, params: Record<string, string | number> = {}): Promise<any> {
    switch (action) {
      case 'queryPlants':
        return { plant: [{ pid: '1001', name: 'Demo Home (simulated)', address: { country: 'Pakistan', province: 'Punjab', city: 'Lahore' }, nominalPower: 5000, install: '2025-01-01 00:00:00' }] };
      case 'queryCollectors':
        return { collector: this.plugs.map((pn, i) => ({ pn, alias: this.names.get(pn) ?? (i ? 'Second plug' : 'Main plug'), status: 0 })) };
      case 'queryCollectorDevices':
        return { dev: [{ devcode: 2451, sn: `MOCKSN000${this.plugs.indexOf(String(params.pn)) + 1}`, devaddr: 1 }] };
      case 'queryDeviceLastData': {
        const rows = this.world.visible(dateStr(this.nowN()));
        const r = rows[rows.length - 1];
        if (!r) return [];
        const f = fields(r);
        return TITLES.map(([title, unit], i) => ({ title, unit, val: f[i] }));
      }
      case 'queryDeviceDataOneDay': {
        const date = String(params.date ?? '');
        const today = dateStr(this.nowN());
        const rows = date === today ? this.world.visible(date) : date < today ? this.world.day(date) : [];
        return { title: TITLES.map(([title, unit]) => ({ title, unit })), row: rows.map((r) => ({ field: fields(r) })) };
      }
      case 'queryDeviceStatus':
        return { device: [{ status: 0 }] };
      case 'queryPlantEnergyTotal':
        return { energy: '4312.6' };
      case 'queryPlantEnergyMonthPerDay': {
        // A year of days: long bright summers, short winters, the odd dull day.
        const [y, m] = String(params.date).split('-').map(Number), n = new Date(Date.UTC(y, m, 0)).getUTCDate(), today = dateStr(this.nowN());
        return { perday: Array.from({ length: n }, (_, k) => {
          const ts = `${y}-${String(m).padStart(2, '0')}-${String(k + 1).padStart(2, '0')}`, season = 15 + 9 * Math.cos(((m - 6.5) / 12) * 2 * Math.PI), dull = (k * 7 + m * 3) % 11 === 0 ? 0.45 : 1 - ((k * 5 + m) % 7) * 0.03;
          return { ts: `${ts} 00:00:00`, val: ts > today || ts < '2026-01-01' ? '0.00' : (season * dull).toFixed(2) };
        }) };
      }
      case 'queryDeviceWarning':
        return { total: 1, warning: [{ desc: 'Battery low', handle: true, gts: `${dateStr(this.nowN() - 2 * 86400)} 21:40:12`, cts: `${dateStr(this.nowN() - 86400)} 08:15:00` }] };
      case 'queryDeviceCtrlField':
        return { field: MOCK_FIELDS.map(({ now: _n, ...f }) => f) };
      case 'queryDeviceCtrlValue':
        return { val: this.set.get(String(params.id)) ?? MOCK_FIELDS.find((f) => f.id === params.id)?.now };
      case 'queryCollectorStatus': return { collector: [{ pn: String(params.pn), status: 0 }] };
      case 'editCollector': this.names.set(String(params.pn), String(params.alias)); return null;
      case 'restartCollector': return { ret: 0 };
      case 'addCollectorToPlant':
        if (!String(params.pn).startsWith('W00')) throw new ApiError('addCollectorToPlant failed: ERR_COLLECTOR_EXISTED');
        this.plugs.push(String(params.pn));
        return null;
      case 'ctrlDevice':
        this.set.set(String(params.id), String(params.val));
        return { dat: null, status: 0 };
      default:
        throw new ApiError(`Mock: unsupported action ${action}`);
    }
  }
}

export class MockWeather implements WeatherProvider {
  constructor(private readonly world: MockWorld) {}
  async forecast(): Promise<HourForecast[]> { return this.world.forecast(); }
  async geocode(): Promise<{ lat: number; lon: number }> { return { lat: 31.55, lon: 74.34 }; }
  /** Older days: the same kind of weather the simulated world makes, a little duller every third day. */
  async past(_lat: number, _lon: number, from: string, to: string): Promise<HourForecast[]> {
    const out: HourForecast[] = [], a = Date.parse(`${from}T00:00:00Z`) / 1000, b = Date.parse(`${to}T00:00:00Z`) / 1000 + 86400;
    for (let t = a; t < b; t += 3600) { const h = new Date(t * 1000).getUTCHours(), day = Math.floor(t / 86400), dull = day % 3 === 0; out.push({ time: t, radiationWm2: h >= 7 && h <= 17 ? (dull ? 180 : 520) * Math.sin(((h - 6.5) / 11) * Math.PI) : 0, cloudPct: dull ? 85 : 15, tempC: 12 + (h >= 10 && h <= 17 ? 8 : 0), code: dull && h >= 14 && h <= 16 ? 61 : dull ? 3 : 0 }); }
    return out;
  }
}
