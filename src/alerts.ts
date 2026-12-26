/**
 * Alerts: turn the plan into a few high-signal notifications, each with a cooldown
 * so a long evening of overuse does not spam the phone.
 */
import type { Plan } from './plan.js';
import type { GridSpan } from './planner.js';
import { Naive, fmtFull, hourOf, parseNaive } from './naive.js';
import { waitingForVolts, reasonNow, wapdaSince } from './voice.js';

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

  // An inverter that holds a charged battery back until it has recharged: say it once, not every hour and a half.
  const held = !!l && !l.onBattery && l.ageMin <= 20 && waitingForVolts(l);
  if (held && l) {
    const span = wapdaSince(plan.today, plan.yesterday), volts = `The inverter goes back to the battery at ${l.returnV!.toFixed(1)} V and it is at ${l.battV!.toFixed(1)} V.`;
    if (span && span.minutes >= 120) out.push({ key: 'held', level: 'warn', title: 'On WAPDA with charge in the battery', text: `WAPDA has carried the house for ${Math.round(span.minutes / 60)} hours with the battery at ${Math.round(l.battPct ?? 0)}%. ${volts}`, cooldownMin: 12 * 60 });
    if (hourOf(now) >= 17 && hourOf(now) < 21) out.push({ key: 'held-tonight', level: 'warn', title: 'Tonight will run on WAPDA', text: `The battery did not charge up enough today. ${volts} It will stay on WAPDA until the sun charges it tomorrow.`, cooldownMin: 20 * 60 });
  }

  // Load-shedding: say when it starts, when the battery is running out, and how it went once WAPDA is back.
  const cuts = [...(plan.yesterday.outages ?? []).map((c) => ({ ...c, date: plan.yesterday.date })), ...(plan.today.outages ?? []).map((c) => ({ ...c, date: plan.today.date }))];
  type Cut = (typeof cuts)[number] & { endDate?: string };
  let cut: Cut | undefined = cuts[cuts.length - 1];
  // A cut that ran through midnight is one cut, not two. It keeps the day it began on, and the day it ended on.
  const before = cuts[cuts.length - 2], toMidnight = (c: Cut) => c.ongoing || c.end >= '23:45' || (c.end <= '00:10' && c.start > c.end);
  if (cut && before && cut.date === plan.today.date && before.date === plan.yesterday.date && cut.start <= '00:10' && toMidnight(before)) {
    cut = { ...cut, date: before.date, endDate: plan.today.date, start: before.start, minutes: before.minutes + cut.minutes, battStart: before.battStart, kwh: before.kwh + cut.kwh };
  } else if (cut && cut.date === plan.yesterday.date && toMidnight(cut) && plan.today.samples > 0) {
    // It ran to midnight and today's readings show WAPDA present: it ended as the day turned.
    cut = { ...cut, ongoing: false, end: '00:00', endDate: plan.today.date };
  }
  // A house with no WAPDA at the inverter at all is not in load-shedding.
  const never = !!cut && cut.minutes >= 20 * 60;
  const span = (m: number) => (m >= 90 ? `${Math.round(m / 6) / 10} hours` : `${Math.round(m)} minutes`);
  if (never) { /* nothing to announce */ } else if (l && l.ageMin <= 20 && l.gridUp === false) {
    const draw = Math.max(50, l.loadW - l.pvW), left = plan.settings.batteryKwh > 0 && l.battPct !== null ? (Math.max(0, l.battPct - 5) / 100) * plan.settings.batteryKwh * 1000 * 0.9 / draw : null;
    const eta = left === null ? '' : ` That is about ${left >= 1.5 ? `${Math.round(left)} hours` : `${Math.max(5, Math.round(left * 12) * 5)} minutes`} at the current use.`;
    const batt = l.battPct === null ? '' : ` The battery has ${Math.round(l.battPct)}%.`;
    out.push({ key: `outage:${cut?.ongoing ? `${cut.date} ${cut.start}` : 'now'}`, level: 'warn', title: 'Load-shedding: the house is on the battery', text: `WAPDA went off${cut?.ongoing ? ` at ${cut.start}` : ''}.${batt}${l.pvW > l.loadW ? ' The sun is covering the house for now.' : eta}`, cooldownMin: 6 * 60 });
    if (l.pvW <= l.loadW && ((left !== null && left <= 1) || (l.battPct !== null && l.battPct <= 20))) out.push({ key: 'outage-low', level: 'critical', title: 'Battery running out in load-shedding', text: `${batt.trim()}${eta} Switch off what you can.`.trim(), cooldownMin: 45 });
  } else if (l && l.gridUp && cut && !cut.ongoing && cut.minutes >= 5) {
    const ended = parseNaive(`${cut.endDate ?? cut.date} ${cut.end}:00`);
    if (ended !== null && now - ended >= 0 && now - ended <= 45 * 60) out.push({ key: `outage-end:${cut.endDate ?? cut.date} ${cut.end}`, level: 'info', title: 'WAPDA is back', text: `Load-shedding lasted ${span(cut.minutes)}, from ${cut.start} to ${cut.end}.${cut.battStart !== null && cut.battEnd !== null ? ` The battery went from ${Math.round(cut.battStart)}% to ${Math.round(cut.battEnd)}%.` : ''}`, cooldownMin: 24 * 60 });
  }

  // The inverter's own fault log: each new entry once.
  for (const f of plan.watch.faults ?? []) {
    const at = parseNaive(f.at);
    if (at === null || now - at > 86400 || at - now > 3600) continue;
    const hint = /too high|over ?volt/i.test(f.text) ? ' If it repeats, show your installer: the charging voltage may not suit the battery.' : /under|low/i.test(f.text) ? ' The battery ran very low.' : /short|temperature|overload/i.test(f.text) ? ' Check what was switched on at that time.' : '';
    out.push({ key: `fault:${f.at}:${f.text.slice(0, 40)}`, level: f.open ? 'critical' : 'warn', title: f.open ? 'Inverter fault' : 'The inverter reported a fault', text: `${f.text}, at ${t(f.at).slice(0, 5)}.${f.open ? ' It is still active.' : ''}${hint}`, cooldownMin: 14 * 24 * 60 });
  }

  if (plan.panels.dropPct !== null && plan.panels.dropPct >= 20) out.push({ key: 'panels-dull', level: 'warn', title: 'Your panels may need cleaning', text: `In the same sunshine they now give about ${plan.panels.dropPct}% less than on their better days, three days running. Dust is the usual cause; also look for new shade.`, cooldownMin: 6 * 24 * 60 });

  // Flipping between battery and WAPDA wears the inverter and flickers the lights.
  if (plan.watch.swaps >= 6) out.push({ key: 'swapping', level: 'warn', title: 'The inverter keeps switching', text: `It moved between battery and WAPDA ${plan.watch.swaps} times in three hours. If "Go back to the battery at" was lowered, set it higher again.`, cooldownMin: 6 * 60 });

  // The battery outside the voltages its own settings allow.
  const set = (name: string) => { const v = Object.entries(plan.watch.setup).find(([k]) => k.toLowerCase().replace(/[^a-z]/g, '') === name)?.[1]; const n = Number(v); return v !== undefined && Number.isFinite(n) && n > 0 ? n : null; };
  const bulk = set('batterybulkvoltage'), under = set('batteryundervoltage');
  if (l && l.ageMin <= 20 && l.battV !== null) {
    if (bulk !== null && l.battV > bulk + 0.4) out.push({ key: 'volts-high', level: 'critical', title: 'Battery voltage is above its limit', text: `The battery is at ${l.battV.toFixed(1)} V and charging should stop at ${bulk.toFixed(1)} V. If this repeats, call your installer.`, cooldownMin: 6 * 60 });
    if (under !== null && l.battV < under + 1.5) out.push({ key: 'volts-low', level: 'critical', title: 'Battery is almost empty', text: `The battery is at ${l.battV.toFixed(1)} V. The inverter shuts down at ${under.toFixed(1)} V. Switch off what you can.`, cooldownMin: 3 * 60 });
  }

  // WAPDA actually feeding the load for a while.
  if (l && !l.onBattery && l.ageMin <= 20 && !held) {
    const span = wapdaSince(plan.today, plan.yesterday);
    if (span && span.minutes >= 10) {
      const why = reasonNow(span, l.battPct, plan.settings.batteryFloorPct), long = span.minutes >= 120 ? `${Math.round(span.minutes / 6) / 10} hours` : `${Math.round(span.minutes)} min`;
      out.push({
        key: `wapda-now:${span.yesterday ? plan.yesterday.date : plan.today.date} ${span.start}`, level: 'warn', title: 'WAPDA is feeding the house',
        text: `On WAPDA for ${long} at ~${Math.round(l.loadW)} W: ${REASON_TEXT[why]}.`,
        cooldownMin: 20 * 60, // said once for the stretch, not again every hour and a half
      });
    }
  }

  if (l && l.overLimit) {
    out.push({ key: 'overload', level: 'warn', title: 'Inverter overloaded', text: `Load is ${l.loadW} W${l.loadPct !== null ? ` (${Math.round(l.loadPct)}%)` : ''}, over your ${Math.round(plan.settings.overloadPct)}% limit. Switch off something heavy.`, cooldownMin: 30 });
  }

  if (a.overByW > 0 && a.status !== 'ok' && l && l.ageMin <= 20) { // a warning about now needs a reading from now
    out.push({ key: 'overdoing', level: a.status === 'critical' ? 'critical' : 'warn', title: a.status === 'critical' ? 'Battery about to run out' : plan.hero.title, text: plan.hero.body, cooldownMin: a.status === 'critical' ? 20 : 180 });
  }

  // WAPDA predicted soon (once per predicted hour).
  if (a.firstGridHour) {
    const t0 = parseNaive(a.firstGridHour);
    if (t0 !== null && t0 - now <= 3 * 3600 && l && l.ageMin <= 20 && l.onBattery) {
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
  if (hourOf(now) >= 21 && plan.today.samples > 100 && l?.pvOnly) {
    out.push({ key: `daily:${plan.today.date}`, level: 'info', title: 'Today with solar', text: `The panels made ${plan.today.solarKwh.toFixed(1)} kWh today.`, cooldownMin: 20 * 60 });
  } else if (hourOf(now) >= 21 && plan.today.samples > 100) {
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
  /** Inverter settings as last seen, to notice a change made anywhere: here, in the Knox app or on the inverter. */
  private setup: Record<string, string> | null = null;
  /** Panel output per unit of strong sunshine, by day: a few months of it shows dust building up. */
  private perf = new Map<string, number>();
  private perfAt = '';
  private device: string | null = null;
  yields(): Array<[string, number]> { return [...this.perf]; }
  constructor(private readonly notifiers: Notifier[] = [], private readonly onError: (m: string) => void = () => {}) {}

  export() { return { events: this.events, last: Object.fromEntries(this.last), ...(this.setup ? { setup: this.setup } : {}), ...(this.perf.size ? { perf: Object.fromEntries(this.perf) } : {}), ...(this.perfAt ? { perfAt: this.perfAt } : {}), ...(this.device !== null ? { device: this.device } : {}) }; }
  import(s: { events?: AlertEvent[]; last?: Record<string, number>; setup?: Record<string, string>; perf?: Record<string, number>; perfAt?: string; device?: string } | undefined): void {
    this.device = typeof s?.device === 'string' ? s.device : null;
    this.perfAt = typeof s?.perfAt === 'string' ? s.perfAt : '';
    this.perf = new Map(Object.entries(s?.perf ?? {}).filter(([d, v]) => /^\d{4}-\d\d-\d\d$/.test(d) && typeof v === 'number'));
    this.setup = s?.setup && typeof s.setup === 'object' ? { ...s.setup } : null;
    this.events = Array.isArray(s?.events) ? [...s.events] : [];
    this.last = new Map(Object.entries(s?.last ?? {}));
  }

  list(): AlertEvent[] { return [...this.events].reverse(); }

  /** Fire every candidate whose cooldown has expired. Returns what fired. */
  async process(plan: Plan, now: Naive): Promise<AlertEvent[]> {
    const fired: AlertEvent[] = [];
    // Old keys are of no use once their cooldown is long over.
    for (const [k, at] of this.last) if (now - at > 30 * 86400) this.last.delete(k);
    // Sunshine figures from another place cannot be compared: start the record again when the location changes.
    const at = plan.location ? `${plan.location.lat.toFixed(1)},${plan.location.lon.toFixed(1)}` : '';
    if (at && this.perfAt && at !== this.perfAt) this.perf.clear();
    if (at) this.perfAt = at;
    const dev = plan.settings.device ?? '';
    if (this.device !== null && this.device !== dev) { this.perf.clear(); this.setup = null; } // another inverter: nothing remembered applies
    this.device = dev;
    for (const [d, v] of plan.watch.yields) this.perf.set(d, v);
    for (const d of [...this.perf.keys()].sort().slice(0, -120)) this.perf.delete(d);
    const seen = plan.watch.setup;
    if (Object.keys(seen).length) {
      for (const [name, v] of Object.entries(seen)) {
        const was = this.setup?.[name];
        if (was !== undefined && was !== v) fired.push(await this.emit('warn', 'An inverter setting was changed', `${name} went from ${was} to ${v}. If nobody in the house did this, ask your installer.`, 'setup', now));
      }
      this.setup = { ...(this.setup ?? {}), ...seen };
    }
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
