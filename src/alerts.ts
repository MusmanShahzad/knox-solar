/**
 * Alerts: turn the plan into a few high-signal notifications, each with a cooldown
 * so a long evening of overuse does not spam the phone.
 */
import type { Plan } from './plan.js';
import type { GridSpan } from './planner.js';
import { Naive, fmtFull, hourOf, parseNaive } from './naive.js';

export type AlertLevel = 'info' | 'warn' | 'critical';

export interface Candidate { key: string; level: AlertLevel; title: string; text: string; cooldownMin: number }
export interface AlertEvent { id: number; level: AlertLevel; title: string; text: string; at: string; key: string }

const REASON_TEXT: Record<GridSpan['reason'], string> = {
  battery_full_on_grid: 'the battery is full and the sun is up, so this is a priority setting problem: set Output Source Priority to Solar/Battery first (SBU)',
  battery_low: 'the battery ran low, so cut non-essential load until the sun is back',
  solar_shortfall: 'solar is not covering the load right now',
  grid_priority: 'the battery still has charge, so check Output Source Priority and the battery-return voltage setting',
};

export function evaluateAlerts(plan: Plan, now: Naive): Candidate[] {
  const out: Candidate[] = [];
  const a = plan.assessment;
  const l = plan.latest;
  const t = (s: string) => s.split(' ')[1] ?? s;

  if (l && l.ageMin > 45) {
    out.push({ key: 'stale', level: 'warn', title: 'No fresh inverter data', text: `The last reading is ${l.ageMin} min old. Check the inverter's Wi-Fi / data logger.`, cooldownMin: 180 });
  }

  // WAPDA actually feeding the load for a while.
  if (l && !l.onBattery && l.ageMin <= 20) {
    const span = plan.today.gridSpans[plan.today.gridSpans.length - 1];
    if (span && span.minutes >= 10) {
      out.push({
        key: `wapda-now:${span.reason}`, level: 'warn', title: 'WAPDA is feeding the house',
        text: `On WAPDA for ${Math.round(span.minutes)} min at ~${Math.round(l.loadW)} W: ${REASON_TEXT[span.reason]}.`,
        cooldownMin: 90,
      });
    }
  }

  if (l && l.overLimit) {
    out.push({ key: 'overload', level: 'warn', title: 'Inverter overloaded', text: `Load is ${l.loadW} W${l.loadPct !== null ? ` (${Math.round(l.loadPct)}%)` : ''}, over your ${Math.round(plan.settings.overloadPct)}% limit. Switch off something heavy.`, cooldownMin: 30 });
  }

  if (a.overByW > 0 && a.status !== 'ok') {
    out.push({ key: 'overdoing', level: a.status === 'critical' ? 'critical' : 'warn', title: a.status === 'critical' ? 'Battery about to run out' : plan.hero.title, text: plan.hero.body, cooldownMin: a.status === 'critical' ? 20 : 180 });
  }

  // WAPDA predicted soon (once per predicted hour).
  if (a.firstGridHour) {
    const t0 = parseNaive(a.firstGridHour);
    if (t0 !== null && t0 - now <= 3 * 3600 && !(l && !l.onBattery)) {
      out.push({ key: `grid-forecast:${a.firstGridHour}`, level: 'warn', title: 'WAPDA predicted', text: `At the current pattern WAPDA will be needed from ${t(a.firstGridHour)}. Cut load now to stay on solar/battery.`, cooldownMin: 360 });
    }
  }

  // Free solar happening now: the "use it before you lose it" nudge.
  const w = plan.forecast.windows.find((x) => {
    const s0 = parseNaive(`${x.start}:00`), e0 = parseNaive(`${x.end}:00`);
    return s0 !== null && e0 !== null && s0 - now <= 1800 && e0 - now >= 3600 && x.minSpareW >= 800;
  });
  if (w) {
    out.push({ key: `solar-window:${w.start}`, level: 'info', title: 'Free solar available', text: `About ${(w.minSpareW / 1000).toFixed(1)} kW of solar is going spare until ${t(w.end)}. Good time for the AC, geyser, pump or washing machine.`, cooldownMin: 180 });
  }

  // Evening wrap-up, once per day.
  if (hourOf(now) >= 21 && plan.today.samples > 100) {
    const d = plan.today;
    const money = plan.money ? ` WAPDA bill so far today ~Rs ${plan.money.todayGridRs}; solar saved ~Rs ${plan.money.todaySavedRs}.` : '';
    out.push({
      key: `daily:${d.date}`, level: 'info', title: 'Today with solar',
      text: `Solar ${d.solarKwh.toFixed(1)} kWh, used ${d.loadKwh.toFixed(1)} kWh, WAPDA ${d.gridMinutes < 1 ? 'none' : `${d.gridKwhEst.toFixed(1)} kWh`}. ${Math.round(d.selfSufficiencyPct)}% self-sufficient.${money}`,
      cooldownMin: 20 * 60,
    });
  }
  return out;
}

export interface Notifier { send(e: AlertEvent): Promise<void> }

/** Phone push via ntfy.sh. Header values must be plain ASCII. */
export class NtfyNotifier implements Notifier {
  constructor(private readonly topic: string, private readonly doFetch: typeof fetch = fetch, private readonly server = 'https://ntfy.sh') {}
  async send(e: AlertEvent): Promise<void> {
    const prio = e.level === 'critical' ? '5' : e.level === 'warn' ? '4' : '2';
    const tag = e.level === 'info' ? 'sunny' : e.level === 'critical' ? 'rotating_light' : 'warning';
    const res = await this.doFetch(`${this.server}/${encodeURIComponent(this.topic)}`, {
      method: 'POST',
      headers: { Title: e.title.replace(/[^\x20-\x7e]/g, ''), Priority: prio, Tags: tag },
      body: e.text,
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`ntfy HTTP ${res.status}`);
  }
}

export class AlertCenter {
  private last = new Map<string, number>();
  // Seeded from the clock so ids keep rising across restarts: the phone remembers the last id it saw.
  private seq = Date.now();
  private events: AlertEvent[] = [];
  constructor(private readonly notifiers: Notifier[] = [], private readonly onError: (m: string) => void = () => {}) {}

  export() { return { events: this.events, last: Object.fromEntries(this.last) }; }
  import(s: { events?: AlertEvent[]; last?: Record<string, number> } | undefined): void {
    this.events = Array.isArray(s?.events) ? [...s.events] : [];
    this.last = new Map(Object.entries(s?.last ?? {}));
  }

  list(): AlertEvent[] { return [...this.events].reverse(); }

  /** Fire every candidate whose cooldown has expired. Returns what fired. */
  async process(plan: Plan, now: Naive): Promise<AlertEvent[]> {
    const fired: AlertEvent[] = [];
    for (const c of evaluateAlerts(plan, now)) {
      const prev = this.last.get(c.key);
      if (prev !== undefined && now - prev < c.cooldownMin * 60) continue;
      this.last.set(c.key, now);
      fired.push(await this.emit(c.level, c.title, c.text, c.key, now));
    }
    return fired;
  }

  async emit(level: AlertLevel, title: string, text: string, key: string, now: Naive): Promise<AlertEvent> {
    const e: AlertEvent = { id: ++this.seq, level, title, text, at: fmtFull(now), key };
    this.events.push(e);
    if (this.events.length > 50) this.events.shift();
    for (const n of this.notifiers) {
      try { await n.send(e); } catch (err) { this.onError(`Notifier failed: ${err instanceof Error ? err.message : err}`); }
    }
    return e;
  }
}
