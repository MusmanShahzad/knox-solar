/** Accounts: sign in with a Knox login, keep each user's data apart, and check everyone's inverter on a schedule. */
import { createHash } from 'node:crypto';
import { AlertCenter, AlertEvent } from './alerts.js';
import { InverterClient } from './inverter.js';
import { MockTransport, MockWeather } from './mock.js';
import { nowNaive } from './naive.js';
import { PlanService } from './plan.js';
import { DEFAULT_SETTINGS, EnergySettings, sanitizeSettings } from './planner.js';
import { Device, FcmPush, FirebaseSetup } from './push.js';
import type { Store } from './store.js';
import { ApiError, HttpTransport, KNOX, LoginRefused, Transport } from './transport.js';
import { Vault } from './vault.js';
import { OpenMeteo, WeatherProvider } from './weather.js';

const DAY = 86_400;
/** Everything about a user disappears by itself after this long without opening the app or widget. */
export const KEEP_S = 90 * DAY;
const PARTS = ['login', 'settings', 'devices', 'alerts'] as const;

interface Login { user: string; pass: string; zone: string; refused?: boolean }
type AlertState = { events?: AlertEvent[]; last?: Record<string, number> };

/** One signed-in user's working set. */
export interface User {
  id: string; plans: PlanService; inverter: InverterClient; alerts: AlertCenter; push: FcmPush;
  now: () => number; settings: EnergySettings; mock: boolean; readAt: number;
}

export class HttpError extends Error { constructor(public readonly status: number, message: string) { super(message); } }

export interface AccountOptions {
  store: Store; secret: string; firebase: FirebaseSetup; maxUsers: number;
  transport?: (user: string, passwordSha1: string) => Transport;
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
  private connect(l: Login): Transport {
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
    const [known] = await this.o.store.read([this.key(id, 'login')]);
    if (!known && (await this.o.store.members('users')).length >= this.o.maxUsers) throw new HttpError(503, 'This server is full. You can run your own copy: see the project page.');
    await this.save(id, 'login', login);
    await this.o.store.addMember('users', id);
    this.live.delete(id);
    const token = Vault.token();
    await this.o.store.write(`s:${this.vault.id('session', token)}`, id, KEEP_S);
    return token;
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
    if (JSON.stringify(settings) !== JSON.stringify(u.settings)) { u.settings = settings; u.plans.invalidate(); }
    u.push.import(part(2) ?? []);
    u.alerts.import(part<AlertState>(3) ?? undefined);
    u.readAt = this.nowMs();
    this.live.delete(id); this.live.set(id, u);
    if (this.live.size > 100) this.live.delete(this.live.keys().next().value!);
    return u;
  }

  private build(id: string, t: Transport, zone: string, weather: WeatherProvider, mock = false): User {
    const now = () => nowNaive(new Date(this.nowMs()), zone);
    const inverter = new InverterClient(t, () => this.nowMs() / 1000, now);
    const push = new FcmPush({ setup: this.o.firebase, devices: [] });
    const u: User = { id, inverter, push, now, mock, settings: { ...DEFAULT_SETTINGS }, readAt: 0, alerts: new AlertCenter([push], (m) => console.warn(m)), plans: null as never };
    u.plans = new PlanService({ inverter, weather, getSettings: () => u.settings, now, nowS: () => this.nowMs() / 1000 });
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
    const s = sanitizeSettings(input as Record<string, unknown>);
    await this.save(u.id, 'settings', s);
    u.settings = s; u.plans.invalidate();
    return s;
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
        r.alerts += (await u.alerts.process(await u.plans.plan(true), u.now())).length;
        const after = JSON.stringify(u.alerts.export());
        // Never bring back data for an account that was deleted while we were checking it.
        if (after === before && u.push.export().length === devices) { r.checked++; return; }
        if (!(await this.o.store.read([this.key(id, 'login')]))[0]) return;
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
