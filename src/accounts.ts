/** Accounts: sign in with a Knox login, keep each user's data apart, and check everyone's inverter on a schedule. */
import { createHash } from 'node:crypto';
import { explainRefusal } from './controls.js';
import { AlertCenter, AlertEvent } from './alerts.js';
import { InverterClient, Records, summarise } from './inverter.js';
import { MockTransport, MockWeather } from './mock.js';
import { dateStr, hhmm, hourOf, nowNaive } from './naive.js';
import { PlanService } from './plan.js';
import { DEFAULT_SETTINGS, EnergySettings, analyzeDay, sanitizeSettings } from './planner.js';
import { Device, FcmPush, FirebaseSetup } from './push.js';
import type { Store } from './store.js';
import { ApiError, HttpTransport, KNOX, LoginRefused, Transport } from './transport.js';
import { Vault } from './vault.js';
import { OpenMeteo, WeatherProvider } from './weather.js';

const DAY = 86_400;
/** Everything about a user disappears by itself after this long without opening the app or widget. */
export const KEEP_S = 90 * DAY;
const PARTS = ['login', 'settings', 'devices', 'alerts', 'past'] as const;
/** Each day's production, added up from the inverter's readings: [kWh, most power in W, when]. Collected a few days per check, going back. */
export interface Past { days: Record<string, [number, number, string]>; back?: string; empty?: number; done?: boolean; device?: string;
  /** The inverter's own count for the day in progress, and for finished days: more exact than adding up readings. */
  meter?: { date: string; kwh: number }; metered?: Record<string, number>;
  /** Recent days the inverter has nothing for. */
  miss?: string[] }
const PAST_DAYS = 400, PER_CHECK = 6;

interface Login { user: string; pass: string; zone: string; refused?: boolean }
type AlertState = { events?: AlertEvent[]; last?: Record<string, number>; setup?: Record<string, string>; perf?: Record<string, number>; perfAt?: string; device?: string };

/** One signed-in user's working set. */
export interface User {
  id: string; plans: PlanService; inverter: InverterClient; alerts: AlertCenter; push: FcmPush;
  now: () => number; settings: EnergySettings; mock: boolean; readAt: number;
}

export class HttpError extends Error { constructor(public readonly status: number, message: string) { super(message); } }

export interface AccountOptions {
  store: Store; secret: string; firebase: FirebaseSetup; maxUsers: number;
  transport?: (user: string, passwordSha1: string) => Transport & { register?: (pn: string, email?: string) => Promise<void> };
  /** Between sending a change and asking the inverter whether it took it. */
  settleMs?: number;
  weather?: WeatherProvider; nowMs?: () => number;
}

function validZone(z: unknown): string {
  try { if (typeof z === 'string' && z.length < 60) { new Intl.DateTimeFormat('en', { timeZone: z }); return z; } } catch { /* unknown zone */ }
  return 'Asia/Karachi';
}

export class Accounts {
  private readonly vault: Vault;
  private readonly live = new Map<string, User>();
  private demoUser: User | null = null;
  private readonly nowMs: () => number;
  constructor(private readonly o: AccountOptions) { this.vault = new Vault(o.secret); this.nowMs = o.nowMs ?? Date.now; }

  private key(id: string, part: string) { return `u:${id}:${part}`; }
  private async save(id: string, part: typeof PARTS[number], v: unknown) { const k = this.key(id, part); await this.o.store.write(k, this.vault.seal(k, v), KEEP_S); }
  private connect(l: Login) {
    return this.o.transport?.(l.user, l.pass) ?? new HttpTransport({ user: l.user, passwordSha1: l.pass, companyKey: KNOX.companyKey, appId: KNOX.appId });
  }

  /** Checks the login with Knox and returns a session token. */
  async signIn(userRaw: unknown, passwordRaw: unknown, zone: unknown, address: string): Promise<string> {
    const user = typeof userRaw === 'string' ? userRaw.trim() : '', password = typeof passwordRaw === 'string' ? passwordRaw : '';
    if (!user || !password || user.length > 120 || password.length > 200) throw new HttpError(400, 'Enter your Knox username and password.');
    const id = this.vault.id('user', user.toLowerCase());
    const [byAddress, byUser] = await Promise.all([
      this.o.store.count(`try:${this.vault.id('address', address)}`, 900), this.o.store.count(`try:${id}`, 900),
    ]);
    if (byAddress > 20 || byUser > 8) throw new HttpError(429, 'Too many tries. Wait 15 minutes and try again.');

    const login: Login = { user, pass: createHash('sha1').update(password).digest('hex'), zone: validZone(zone) };
    try {
      const plant = (await this.connect(login).call('queryPlants', { page: 0, pagesize: 20 }))?.plant?.[0];
      // The house's clock counts, not the phone's: people also sign in while travelling.
      if (/pakistan/i.test(String(plant?.address?.country ?? ''))) login.zone = 'Asia/Karachi';
    } catch (e) {
      if (e instanceof LoginRefused) throw new HttpError(401, 'Knox did not accept that username and password.');
      if (e instanceof ApiError && /NO_RECORD|NOT_FOUND_PLANT/i.test(e.message)) throw new HttpError(422, 'This Knox account has no inverter yet. Add it in the Knox app first.');
      throw new HttpError(502, 'Knox is not answering right now. Try again in a few minutes.');
    }
    await this.room(id);
    return this.admit(id, login);
  }

  private async room(id: string): Promise<void> {
    const [known] = await this.o.store.read([this.key(id, 'login')]);
    if (!known && (await this.o.store.members('users')).length >= this.o.maxUsers) throw new HttpError(503, 'This server is full. You can run your own copy: see the project page.');
  }

  private async admit(id: string, login: Login): Promise<string> {
    await this.save(id, 'login', login);
    await this.o.store.addMember('users', id);
    this.live.delete(id);
    const token = Vault.token();
    await this.o.store.write(`s:${this.vault.id('session', token)}`, id, KEEP_S);
    return token;
  }

  /** Creates a Knox account with the number on the inverter's Wi-Fi plug, then signs in. */
  async signUp(b: Record<string, unknown>, address: string): Promise<string> {
    const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
    const user = str(b.user), password = typeof b.password === 'string' ? b.password : '', pn = str(b.plug).toUpperCase().replace(/[\s-]/g, ''), email = str(b.email);
    if (!/^[\w.@-]{4,60}$/.test(user)) throw new HttpError(400, 'Choose a username of 4 or more letters and numbers, without spaces.');
    if (password.length < 8 || password.length > 200) throw new HttpError(400, 'Choose a password of at least 8 characters.');
    if (!/^[A-Z0-9]{10,24}$/.test(pn)) throw new HttpError(400, 'Enter the number printed on the Wi-Fi plug. It usually has 14 letters and numbers.');
    if (email && !/^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/.test(email)) throw new HttpError(400, 'That email address is not right.');
    if ((await this.o.store.count(`join:${this.vault.id('address', address)}`, 3600)) > 8) throw new HttpError(429, 'Too many tries. Wait an hour and try again.');
    const id = this.vault.id('user', user.toLowerCase());
    await this.room(id);
    const login: Login = { user, pass: createHash('sha1').update(password).digest('hex'), zone: validZone(b.zone) }, t = this.connect(login);
    if (!t.register) throw new HttpError(501, 'New accounts cannot be made here. Use the Knox app.');
    try { await t.register(pn, email || undefined); } catch (e) {
      const m = e instanceof ApiError ? e.message : '';
      const say = ([
        [/USR_EXISTED|USR_NAME_DUPLICATE/, 'That username is taken. Choose another.'],
        [/PN_REGISTER|COLLECTOR_EXISTED/, 'This inverter already has a Knox account. Sign in with it, or ask your installer for the login.'],
        [/INVALID_PN|NOT_FOUND_COLLECTOR|OTHER_VCODE/, 'Knox does not know that Wi-Fi plug number. Check it and try again.'],
        [/USRNAME_FORMAT/, 'Knox does not allow that username. Use only letters and numbers.'],
        [/EMAIL_FORMAT/, 'That email address is not right.'],
        [/PASSWORD/, 'Knox does not allow that password. Try letters and numbers only.'],
      ] as Array<[RegExp, string]>).find(([re]) => re.test(m));
      if (say) throw new HttpError(422, say[1]);
      throw new HttpError(502, 'Knox did not answer. The account may still have been made: try signing in before trying again.');
    }
    return this.admit(id, login);
  }

  async signOut(token: string): Promise<void> { await this.o.store.remove(`s:${this.vault.id('session', token)}`); }

  /** The user behind a session token, or null. */
  async who(token: string): Promise<User | null> {
    if (token === 'demo') return this.demo();
    if (!/^[\w-]{43}$/.test(token)) return null;
    const [id] = await this.o.store.read([`s:${this.vault.id('session', token)}`], KEEP_S);
    return id ? this.load(id, true) : null;
  }

  async load(id: string, active: boolean): Promise<User | null> {
    const cached = this.live.get(id);
    if (active && cached && this.nowMs() - cached.readAt < 60_000) return cached;
    const keys = PARTS.map((p) => this.key(id, p));
    const raw = await this.o.store.read(keys, active ? KEEP_S : undefined);
    const part = <T>(i: number) => this.vault.open<T>(keys[i], raw[i]);
    const login = part<Login>(0);
    if (!login) { this.live.delete(id); return null; }
    if (login.refused) { this.live.delete(id); throw new HttpError(401, 'Knox no longer accepts this login. Sign in again.'); }
    const u = cached ?? this.build(id, this.connect(login), login.zone, this.o.weather ?? new OpenMeteo());
    const settings = sanitizeSettings(part<EnergySettings>(1) ?? DEFAULT_SETTINGS);
    if (JSON.stringify(settings) !== JSON.stringify(u.settings)) { if (settings.device !== u.settings.device) u.inverter.forget(); u.settings = settings; u.plans.invalidate(); }
    u.push.import(part(2) ?? []);
    u.alerts.import(part<AlertState>(3) ?? undefined);
    u.readAt = this.nowMs();
    this.live.delete(id); this.live.set(id, u);
    if (this.live.size > 100) this.live.delete(this.live.keys().next().value!);
    return u;
  }

  private build(id: string, t: Transport, zone: string, weather: WeatherProvider, mock = false): User {
    const now = () => nowNaive(new Date(this.nowMs()), zone);
    const inverter = new InverterClient(t, () => this.nowMs() / 1000, now, () => u.settings.device);
    const push = new FcmPush({ setup: this.o.firebase, devices: [] });
    const u: User = { id, inverter, push, now, mock, settings: { ...DEFAULT_SETTINGS }, readAt: 0, alerts: new AlertCenter([push], (m) => console.warn(m)), plans: null as never };
    u.plans = new PlanService({ inverter, weather, getSettings: () => u.settings, perf: () => u.alerts.yields(), now, nowS: () => this.nowMs() / 1000 });
    return u;
  }

  /** Read-only tour with a simulated house. Nothing is stored. */
  private demo(): User {
    if (!this.demoUser) {
      const now = () => nowNaive(new Date(this.nowMs()), 'Asia/Karachi'), t = new MockTransport(now);
      this.demoUser = this.build('demo', t, 'Asia/Karachi', new MockWeather(t.world), true);
      this.demoUser.settings = { ...DEFAULT_SETTINGS, panelKw: 5, batteryKwh: 4.8, inverterKw: 5, city: 'Lahore', tariffPerKwh: 45 };
    }
    return this.demoUser;
  }

  async saveSettings(u: User, input: unknown): Promise<EnergySettings> {
    const s = sanitizeSettings({ ...(input as Record<string, unknown>), device: u.settings.device }); // the inverter is chosen in its own place
    await this.save(u.id, 'settings', s);
    u.settings = s; u.plans.invalidate();
    return s;
  }

  /** Follow another inverter on the same Knox account. */
  async pickDevice(u: User, key: unknown): Promise<void> {
    const all = (await u.inverter.devices()).flatMap((p) => p.plugs.flatMap((g) => g.inverters));
    if (typeof key !== 'string' || !all.some((d) => d.key === key)) throw new HttpError(404, 'That inverter is not on this account.');
    const s = { ...u.settings, device: key };
    await this.save(u.id, 'settings', s);
    u.settings = s; u.inverter.forget(); u.plans.invalidate();
  }

  /** Adds another Wi-Fi plug to the account's plant, as the Knox app does. */
  async addPlug(u: User, plugRaw: unknown, nameRaw: unknown): Promise<void> {
    const pn = (typeof plugRaw === 'string' ? plugRaw : '').toUpperCase().replace(/[\s-]/g, ''), name = (typeof nameRaw === 'string' ? nameRaw.trim() : '').slice(0, 40);
    if (!/^[A-Z0-9]{10,24}$/.test(pn)) throw new HttpError(400, 'Enter the number printed on the Wi-Fi plug. It usually has 14 letters and numbers.');
    if (name && !/^[\p{L}\p{N} ._-]+$/u.test(name)) throw new HttpError(400, 'Use only letters and numbers in the name.');
    if ((await this.o.store.count(`plug:${u.id}`, 3600)) > 6) throw new HttpError(429, 'Too many tries. Wait an hour and try again.');
    const plants = await u.inverter.devices();
    if (!plants.length) throw new HttpError(409, 'This account has no plant yet. Set one up in the Knox app first.');
    if (plants.some((p) => p.plugs.some((g) => g.plug === pn))) throw new HttpError(409, 'That plug is already on your account.');
    try { await u.inverter.addPlug(plants[0].id, pn, name || pn); } catch (e) {
      if (e instanceof LoginRefused) throw e;
      const m = e instanceof ApiError ? e.message : '';
      const say = ([
        [/COLLECTOR_EXISTED|PN_REGISTER|PN_USED|IN_USE/, 'That plug already belongs to a Knox account. If it is yours, it may be on another login.'],
        [/NO_PERMISSION/, 'Knox only lets the owner of the plant add a plug. Ask your installer.'],
        [/INVALID_PN|NOT_FOUND_COLLECTOR|NOT_FOUND_PN|FORMAT/, 'Knox does not know that Wi-Fi plug number. Check it and try again.'],
      ] as const).find(([re]) => re.test(m))?.[1];
      throw new HttpError(say ? 422 : 502, say ?? 'Knox did not answer, so the plug may or may not have been added. Look at the list again in a minute.');
    }
    u.plans.invalidate();
  }

  /** The number, if that plug is on this account. Nobody else's can be looked up or touched. */
  private async ownPlug(u: User, plugRaw: unknown): Promise<string> {
    const pn = typeof plugRaw === 'string' ? plugRaw : '';
    if (!(await u.inverter.devices()).some((p) => p.plugs.some((g) => g.plug === pn))) throw new HttpError(404, 'That plug is not on your account.');
    return pn;
  }
  async plugOnline(u: User, plug: unknown): Promise<boolean | null> { return u.inverter.plugOnline(await this.ownPlug(u, plug)); }

  async renamePlug(u: User, plug: unknown, nameRaw: unknown): Promise<void> {
    const name = typeof nameRaw === 'string' ? nameRaw.trim() : '';
    if (!name || name.length > 40) throw new HttpError(400, 'Type a name of up to 40 letters.');
    if (!/^[\p{L}\p{N} ._-]+$/u.test(name)) throw new HttpError(400, 'Use only letters and numbers in the name.');
    const pn = await this.ownPlug(u, plug);
    if ((await this.o.store.count(`rename:${u.id}`, 3600)) > 12) throw new HttpError(429, 'Too many changes. Wait an hour and try again.');
    try { await u.inverter.renamePlug(pn, name); } catch (e) {
      if (e instanceof LoginRefused) throw e;
      if (e instanceof ApiError && /NONE_OPERATION/.test(e.message)) return; // it already had that name
      if (e instanceof ApiError && /NO_PERMISSION/.test(e.message)) throw new HttpError(422, 'Knox only lets the owner of the plant rename a plug.');
      throw new HttpError(502, 'Knox did not save the name. Try again in a minute.');
    }
  }

  async restartPlug(u: User, plug: unknown): Promise<void> {
    const pn = await this.ownPlug(u, plug);
    if ((await this.o.store.count(`restart:${u.id}`, 3600)) > 4) throw new HttpError(429, 'It was restarted several times already. Wait an hour and try again.');
    let ok: boolean;
    try { ok = await u.inverter.restartPlug(pn); } catch (e) {
      if (e instanceof LoginRefused) throw e;
      if (e instanceof ApiError && /NO_PERMISSION/.test(e.message)) throw new HttpError(422, 'Knox does not let this account restart the plug.');
      throw new HttpError(502, 'Knox did not answer, so the plug may or may not be restarting.');
    }
    if (!ok) throw new HttpError(409, 'The plug could not be reached. Unplug it from the inverter for ten seconds instead.');
  }

  /** Changes one inverter setting, checks that it took, and tells every phone on the account. */
  async setControl(u: User, id: unknown, value: unknown): Promise<{ value: string | null; confirmed: boolean }> {
    const all = await u.inverter.controls(), c = all.find((x) => x.id === id), o = c?.options.find((x) => x.value === value);
    if (!c || !c.level || !o) throw new HttpError(403, 'That setting cannot be changed from here.');
    // Too little room between the two voltages makes the inverter flip between battery and WAPDA.
    const other = c.role && all.find((x) => x.role && x.role !== c.role), mine = parseFloat(o.label);
    if (other && Number.isFinite(mine)) {
      const now = await u.inverter.readControl(other), theirs = parseFloat(other.options.find((x) => x.value === now)?.label ?? '');
      if (!Number.isFinite(theirs)) throw new HttpError(409, 'The inverter did not say what its other battery voltage is set to, so this cannot be checked. Try again in a minute.');
      const [back, leave] = c.role === 'return' ? [mine, theirs] : [theirs, mine];
      if (back - leave < 3) throw new HttpError(409, `Keep at least 3 V between leaving the battery (${leave} V) and going back to it (${back} V), or the inverter will keep switching.`);
    }
    if ((await this.o.store.count(`ctrl:${u.id}`, 3600)) > 12) throw new HttpError(429, 'That is a lot of changes. Wait an hour and try again.');
    let took: true | null = null;
    try { took = await u.inverter.writeControl(c, o.value); } catch (e) {
      if (e instanceof LoginRefused) throw e;
      const why = explainRefusal(e);
      if (why) throw new HttpError(409, why);
      if (/refused/.test(e instanceof Error ? e.message : '')) throw new HttpError(409, 'The inverter did not accept the change.');
      // No answer: the change may have arrived anyway, so ask the inverter below.
    }
    await new Promise((r) => setTimeout(r, this.o.settleMs ?? 3000));
    const now = await u.inverter.readControl(c, true);
    if (now !== null && now !== o.value) throw new HttpError(409, `The inverter is still set to ${c.options.find((x) => x.value === now)?.label ?? now}. Try again in a minute.`);
    const confirmed = now === o.value || took === true;
    if (confirmed) {
      await u.alerts.emit('info', `${c.name} changed`, `Set to ${o.label} from the app.`, 'control', u.now());
      await this.save(u.id, 'alerts', u.alerts.export());
      u.plans.invalidate();
    }
    return { value: confirmed ? o.value : null, confirmed };
  }

  /** A phone hears from one account only: signing in as someone else moves it. */
  async addDevice(u: User, token: string, name: string): Promise<void> {
    const k = `d:${this.vault.id('device', token)}`, [owner] = await this.o.store.read([k]);
    if (owner && owner !== u.id) await this.dropDevice(owner, token);
    u.push.register(token, name);
    await this.save(u.id, 'devices', u.push.export());
    await this.o.store.write(k, u.id, KEEP_S);
  }
  async removeDevice(u: User, token: string): Promise<void> {
    u.push.unregister(token);
    await this.save(u.id, 'devices', u.push.export());
    const k = `d:${this.vault.id('device', token)}`, [owner] = await this.o.store.read([k]);
    if (owner === u.id) await this.o.store.remove(k);
  }
  private async dropDevice(id: string, token: string): Promise<void> {
    const k = this.key(id, 'devices'), [raw] = await this.o.store.read([k]);
    const rest = (this.vault.open<Device[]>(k, raw) ?? []).filter((d) => d.token !== token);
    await this.save(id, 'devices', rest);
    this.live.delete(id);
  }

  /** Forget everything about this user, on every phone. Open sessions stop working at once. */
  async deleteAccount(u: User): Promise<void> {
    await this.o.store.remove(...PARTS.map((p) => this.key(u.id, p)), ...u.push.export().map((d) => `d:${this.vault.id('device', d.token)}`));
    await this.o.store.removeMember('users', u.id);
    this.live.delete(u.id);
  }

  private async past(id: string): Promise<Past> { const k = this.key(id, 'past'), [raw] = await this.o.store.read([k]); return this.vault.open<Past>(k, raw) ?? { days: {} }; }

  /**
   * Adds a few more days to the record: the last two first, then further back until the inverter has nothing older.
   * Returns true when something was learned.
   */
  async collect(u: User, p: Past, max = PER_CHECK, made: { kwh: number; date: string } | null = null): Promise<boolean> {
    const today = dateStr(u.now()), day = (k: number) => dateStr(u.now() - k * 86400), which = u.settings.device ?? '';
    if (p.device !== undefined && p.device !== which) { p.days = {}; delete p.back; delete p.done; p.empty = 0; delete p.meter; delete p.metered; delete p.miss; }
    let changed = p.device !== which; p.device = which;
    // The inverter's counter starts again each midnight: its last value of a day is that day's total.
    if (p.meter && p.meter.date < today) { (p.metered ??= {})[p.meter.date] = p.meter.kwh; delete p.meter; changed = true; }
    // Only a reading taken today counts for today, and a count that falls has started again from nothing.
    if (made && made.date === today && made.kwh >= 0) {
      // The count only rises through a day. A fall in the morning means the first value seen was still yesterday's; a fall
      // later means the inverter's own clock has already begun tomorrow, and the day's count is the highest one seen.
      const fell = !!p.meter && made.kwh < p.meter.kwh - 0.5, morning = hourOf(u.now()) < 12;
      if (!p.meter || made.kwh - p.meter.kwh >= 0.1 || (fell && morning)) { p.meter = { date: today, kwh: made.kwh }; changed = true; }
    }
    for (const d of Object.keys(p.metered ?? {})) if (d < day(PAST_DAYS + 30)) delete p.metered![d];
    const take = async (d: string): Promise<boolean> => {
      const h = await u.inverter.history(d, false); // read once and not kept: a year of days would fill the memory
      if (h.length < 50) return false;
      const sorted = [...h].sort((a, b) => b.pvW - a.pvW), top = sorted[Math.min(2, sorted.length - 1)]; // third highest: a single spike is not a record
      p.days[d] = [Math.round(analyzeDay(h, u.settings, d).solarKwh * 100) / 100, Math.round(top.pvW), hhmm(top.ts)];
      return true;
    };
    // Forward first: every day since the newest one on record, so a pause in checking leaves no hole. A day with nothing
    // in it is noted, so it is not asked for again at every check.
    const have = Object.keys(p.days).sort(), miss = new Set(p.miss ?? []);
    // Oldest first from the first day on record (six weeks back at most), so a hole is filled before newer days hide it.
    const from = Math.min(45, have.length ? Math.max(2, Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${have[0]}T00:00:00Z`)) / 864e5)) : 2);
    for (let k = from; k >= 1 && max > 0; k--) {
      const d = day(k);
      if (p.days[d] || miss.has(d)) continue;
      max--;
      if (await take(d)) changed = true; else if (k > 1) { miss.add(d); changed = true; }
    }
    p.miss = [...miss].filter((d) => d >= day(60)).sort();
    while (!p.done && max-- > 0) {
      const next = dateStr(Date.parse(`${p.back ?? day(2)}T00:00:00Z`) / 1000 - 86400);
      if (next < day(PAST_DAYS) || next >= today) { p.done = true; changed = true; break; }
      p.empty = (await take(next)) ? 0 : (p.empty ?? 0) + 1;
      p.back = next; changed = true;
      if (p.empty >= 21) p.done = true; // three weeks of nothing: that is where the history starts
    }
    for (const d of Object.keys(p.days)) if (d < day(PAST_DAYS + 30)) delete p.days[d];
    return changed;
  }

  /** Long-term production: the platform's own daily totals when it keeps them, otherwise what was added up from readings. */
  async records(u: User): Promise<Records> {
    let r: Records | null = null;
    try { r = await u.inverter.records(); } catch (e) { if (e instanceof LoginRefused) throw e; }
    if (u.mock) return r ?? summarise([], null);
    const p = await this.past(u.id);
    if (!Object.keys(p.days).length && !p.back) { if (await this.collect(u, p, 4)) await this.save(u.id, 'past', p); } // first look: start at once
    const mine = Object.entries(p.days), peak = mine.reduce<[string, number, string] | null>((a, [d, v]) => (!a || v[1] > a[1] ? [d, v[1], v[2]] : a), null);
    const byMonth = new Map<string, number>();
    for (const [d, v] of mine) byMonth.set(d.slice(0, 7), Math.max(byMonth.get(d.slice(0, 7)) ?? 0, v[1]));
    const made = (await u.plans.plan().catch(() => null))?.made ?? null;
    // The inverter's own count of a day is the better figure, but only when it is the whole day's: a count that stopped
    // early, or one from a clock that is off, falls well short of what the readings add up to.
    const counted = (meter: number | undefined, sum: number) => (meter !== undefined && meter >= sum * 0.8 && meter <= Math.max(sum * 1.6, sum + 2) ? meter : sum);
    const base = r?.days.length ? r : summarise(mine.map(([d, v]) => [d, counted(p.metered?.[d], v[0])] as [string, number]).filter((x) => x[1] > 0), r?.totalKwh ?? null);
    return { ...base, totalKwh: base.totalKwh ?? made?.totalKwh ?? null, made, peak, peaks: [...byMonth].sort(), filling: !p.done };
  }

  async mayAsk(u: User, perDay: number): Promise<boolean> { return (await this.o.store.count(`ask:${u.id}`, DAY)) <= perDay; }

  /** Check every user's inverter and send alerts. One user's failure never affects another's. */
  async tick(budgetMs = 240_000): Promise<{ checked: number; failed: number; alerts: number }> {
    const start = Date.now(), r = { checked: 0, failed: 0, alerts: 0 };
    const queue = (await this.o.store.members('users')).map((id) => [Math.random(), id] as const).sort((a, b) => a[0] - b[0]).map((x) => x[1]);
    const one = async (id: string) => {
      try {
        const u = await this.load(id, false);
        if (!u) { await this.o.store.removeMember('users', id); return; } // expired
        const devices = u.push.export().length, before = JSON.stringify(u.alerts.export());
        const plan = await u.plans.plan(true);
        r.alerts += (await u.alerts.process(plan, u.now())).length;
        const after = JSON.stringify(u.alerts.export());
        // Never bring back data for an account that was deleted while we were checking it.
        const past = await this.past(id), learned = await this.collect(u, past, PER_CHECK, plan.made?.todayKwh != null && plan.latest ? { kwh: plan.made.todayKwh, date: plan.latest.ts.slice(0, 10) } : null).catch((e) => { if (e instanceof LoginRefused) throw e; return false; });
        if (after === before && u.push.export().length === devices && !learned) { r.checked++; return; }
        if (!(await this.o.store.read([this.key(id, 'login')]))[0]) return;
        if (learned) await this.save(id, 'past', past);
        if (after !== before) await this.save(id, 'alerts', u.alerts.export());
        if (u.push.export().length !== devices) await this.save(id, 'devices', u.push.export());
        r.checked++;
      } catch (e) {
        r.failed++;
        if (e instanceof LoginRefused) await this.refuse(id).catch(() => {});
      }
    };
    await Promise.all(Array.from({ length: 6 }, async () => { while (queue.length && Date.now() - start < budgetMs) await one(queue.pop()!); }));
    return r;
  }

  /** Knox rejected a stored login (password changed): stop trying, so the account is not locked out. */
  async refuse(id: string): Promise<void> {
    const k = this.key(id, 'login'), [raw] = await this.o.store.read([k]), l = this.vault.open<Login>(k, raw);
    if (l) await this.save(id, 'login', { user: l.user, pass: '', zone: l.zone, refused: true });
    this.live.delete(id);
  }
}
