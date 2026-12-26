/** The words the app shows: one headline, and a list of things to do ordered by time. Pure. */
import type { DayReport, GridSpan, SimHour, SolarWindow, DayOutlook, EnergySettings } from './planner.js';
import type { LoadEvent } from './appliances.js';
import type { Plan } from './plan.js';
import { Naive, dateStr, hhmm, hourOf, parseNaive } from './naive.js';

/** "22:00" -> "10 pm", "22:05" -> "10:05 pm", 12:00 -> "noon", 00:00 -> "midnight". */
export function clock(hm: string): string {
  const [h, m] = hm.split(':').map(Number);
  if (m === 0 && h === 0) return 'midnight';
  if (m === 0 && h === 12) return 'noon';
  return `${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''} ${h < 12 ? 'am' : 'pm'}`;
}

const WEEKDAY = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const time = (slot: string) => parseNaive(slot)!;

/** The day a moment belongs to in speech: 2 am after today is still "tonight". */
function dayName(t: Naive, now: Naive): string {
  const h = hourOf(t);
  if (dateStr(t) === dateStr(now)) return h >= 17 && hourOf(now) < 24 ? 'tonight' : 'today';
  if (dateStr(t) === dateStr(now + 86400)) return h < 5 ? 'tonight' : h >= 17 ? 'tomorrow night' : 'tomorrow';
  return WEEKDAY[new Date(t * 1000).getUTCDay()];
}
export function moment(slot: string, now: Naive): string {
  const t = time(slot);
  const day = dayName(t, now);
  return day === 'today' ? clock(hhmm(t)) : `${clock(hhmm(t))} ${day}`;
}
function range(start: string, end: string, now: Naive): string {
  const day = dayName(time(start), now);
  const r = `${clock(hhmm(time(start)))} to ${clock(hhmm(time(end)))}`;
  return day === 'today' ? `Today, ${r}` : `${day[0].toUpperCase()}${day.slice(1)}, ${r}`;
}

export const watts = (w: number) => (w >= 1000 ? `${(w / 1000).toFixed(1)} kW` : `${Math.round(w)} W`);
const round50 = (w: number) => Math.max(50, Math.round(w / 50) * 50);

export type HeroState = 'free' | 'wapda' | 'stale' | 'waiting';
export interface Hero { state: HeroState; title: string; body: string }
export interface Action { when: string; title: string; body: string; tone: 'now' | 'sun' | 'wapda' | 'info' }

export const REASON: Record<GridSpan['reason'], string> = {
  battery_low: 'The battery was down to its reserve',
  battery_full_on_grid: 'The battery was nearly full and the sun was up, but the inverter stayed on WAPDA. Check its output priority and battery return voltage',
  solar_shortfall: 'The house needed more than the sun was giving',
  grid_priority: 'The battery still had charge, but the inverter stayed on WAPDA. Check its output priority and battery return voltage',
};

/** On WAPDA with charge to spare, because the battery has not yet climbed back to the inverter's return voltage. */
export const waitingForVolts = (l: NonNullable<Plan['latest']>) => l.returnV !== null && l.battV !== null && l.battV < l.returnV && (l.battPct ?? 0) >= 40;

/** When the current stretch on WAPDA began, following it back across midnight. */
/** The stretch on WAPDA that is still running, followed back over midnight when it began the day before. */
export function wapdaSince(today: DayReport, yesterday: DayReport): (GridSpan & { yesterday?: boolean; allDay?: boolean }) | null {
  const span = today.gridSpans[today.gridSpans.length - 1];
  const prev = yesterday.gridSpans[yesterday.gridSpans.length - 1];
  const toMidnight = !!prev && (prev.end >= '23:45' || (prev.end <= '00:10' && (prev.start > prev.end || prev.minutes >= 1000)));
  // Just after midnight, before the day's first reading: yesterday's stretch is the one still running.
  if (!span) return today.samples === 0 && toMidnight ? { ...prev, yesterday: true, allDay: prev.start <= '00:10' } : null;
  // Readings come every five minutes, so "from the start of today" and "to the end of yesterday" are within a reading of midnight.
  const early = span.start <= '00:10', late = !!prev && (prev.end >= '23:45' || (prev.end <= '00:10' && (prev.start > prev.end || prev.minutes >= 1000))); // an end just past midnight is written as the next day's first minutes
  return early && late ? { ...span, start: prev.start, minutes: prev.minutes + span.minutes, kwh: prev.kwh + span.kwh, battStart: prev.battStart, yesterday: true, allDay: prev.start <= '00:10' } : span;
}

/**
 * Why WAPDA is on, judged as things stand: a stretch that began with an empty battery is no longer "the battery ran low"
 * once the battery has charged up again and the inverter is simply staying on WAPDA.
 */
export function reasonNow(span: GridSpan, battPct: number | null, floorPct: number): GridSpan['reason'] {
  return span.reason === 'battery_low' && battPct !== null && battPct >= floorPct + 25 ? 'grid_priority' : span.reason;
}

export interface VoiceInput {
  /** The level the battery is kept above. */
  floorPct?: number;
  now: Naive;
  latest: Plan['latest'];
  today: DayReport;
  yesterday: DayReport;
  hours: SimHour[];
  /** Constant cut (W) from now that avoids the next WAPDA stretch; null when cutting alone cannot. */
  trimW: number | null;
  unreadable?: boolean;
}

export function buildHero(i: VoiceInput): Hero {
  const l = i.latest;
  if (!l && i.unreadable) return { state: 'waiting', title: 'This inverter model is new to the app', body: 'It is online, but the app cannot read its power numbers yet. The Inverter tab shows everything it sends.' };
  if (!l) return { state: 'waiting', title: 'Waiting for the inverter', body: 'The first reading can take about five minutes.' };
  if (l.ageMin > 45) {
    const day = l.ts.slice(0, 10) === dateStr(i.now) ? '' : ' yesterday';
    return { state: 'stale', title: `No reading since ${clock(l.ts.slice(11, 16))}${day}`, body: "Check the inverter's Wi-Fi logger. Everything below is from that last reading." };
  }
  if (l.pvOnly) return { state: 'free', title: l.pvW >= 30 ? `The panels are giving ${watts(l.pvW)}` : 'The panels are resting', body: 'This inverter has no battery and does not measure the house, so the app shows what the panels make.' };
  const h = heroFor(i, l);
  return l.exportW >= 50 && h.state === 'free' ? { ...h, body: `${h.body} Spare power, ${watts(l.exportW)}, is going to WAPDA.` } : h;
}

function heroFor(i: VoiceInput, l: NonNullable<Plan['latest']>): Hero {
  const batt = l.battPct === null ? null : Math.round(l.battPct);
  const dry = i.hours.find((h) => h.gridW >= 50);

  if (!l.onBattery) {
    const span = wapdaSince(i.today, i.yesterday);
    const title = !span ? 'On WAPDA' : span.allDay ? 'On WAPDA for more than a day' : `On WAPDA since ${span.yesterday ? 'yesterday, ' : ''}${clock(span.start)}`;
    const back = i.hours.findIndex((h) => h.gridW < 50 && h.pvW > h.loadW);
    let body: string;
    const why = span ? reasonNow(span, l.battPct, i.floorPct ?? 20) : undefined;
    switch (waitingForVolts(l) && why === 'battery_full_on_grid' ? 'grid_priority' : why) {
      case 'battery_full_on_grid': body = 'The battery is full and the sun is up. Set the inverter to Battery first in the Inverter tab.'; break;
      case 'grid_priority':
        body = waitingForVolts(l)
          ? `The battery has ${batt ?? 'some'}${batt === null ? '' : '%'} but is not being used. The inverter goes back to it at ${l.returnV!.toFixed(1)} V and it is at ${l.battV!.toFixed(1)} V.`
          : `The battery still has ${batt ?? 'some'}${batt === null ? '' : '%'}. Check the inverter output priority.`;
        break;
      case 'solar_shortfall': body = `The sun is giving ${watts(l.pvW)} and the house needs ${watts(l.loadW)}${l.gridW < l.loadW - 50 ? `, so WAPDA adds ${watts(l.gridW)}` : ''}.`; break;
      default: body = `The battery is down to ${batt ?? '–'}%.${back > 0 ? ` The sun should take over around ${moment(i.hours[back].time, i.now)}.` : ''}`;
    }
    return { state: 'wapda', title, body };
  }
  if (dry) {
    if (dry === i.hours[0]) return { state: 'free', title: 'Battery is almost at its reserve', body: 'WAPDA takes over within the hour. Switch off what you can.' };
    const body = i.trimW === null
      ? 'Using less will shorten the time on WAPDA, but will not avoid it.'
      : `Use about ${watts(round50(i.trimW))} less from now and you can stay off WAPDA.`;
    return { state: 'free', title: `Battery lasts until ${moment(dry.time, i.now)}`, body };
  }
  if (i.hours.length) return { state: 'free', title: 'No WAPDA needed', body: `Sun and battery should carry the house for the next ${i.hours.length} hours.` };
  return { state: 'free', title: 'Running without WAPDA', body: batt === null ? 'Solar and battery are carrying the house.' : `The battery is at ${batt}%.` };
}

const fits = (w: number) => (w >= 2500 ? 'Enough for a geyser.' : w >= 1000 ? 'Enough for an AC or an iron.' : w >= 700 ? 'Enough for a water pump.' : 'Enough for a washing machine.');

export interface ActionInput extends VoiceInput {
  settings: EnergySettings;
  windows: SolarWindow[];
  outlook: DayOutlook[];
  calibration: number;
  usualW: number | null;
  costly: LoadEvent | null;
}

export function buildActions(i: ActionInput): Action[] {
  const out: Action[] = [];
  const l = i.latest;
  const fresh = l !== null && l.ageMin <= 45;
  const rs = (kwh: number) => (i.settings.tariffPerKwh > 0 ? `, Rs ${Math.round(kwh * i.settings.tariffPerKwh)}` : '');

  if (fresh && l.overLimit) {
    out.push({ when: 'Now', tone: 'now', title: 'Switch something heavy off', body: `The house is drawing ${watts(l.loadW)}${l.loadPct !== null ? `, ${Math.round(l.loadPct)}% of what the inverter can carry` : ''}.` });
  } else if (fresh && l.onBattery && i.usualW !== null && l.loadW > i.usualW + 600 && l.loadW > 1.5 * i.usualW) {
    out.push({ when: 'Now', tone: 'now', title: 'Something heavy is on', body: `The house is using ${watts(l.loadW)}. At this hour it is usually about ${watts(round50(i.usualW))}.` });
  }

  if (fresh && !l.onBattery && waitingForVolts(l)) {
    out.push({ when: 'Now', tone: 'info', title: `The battery waits for ${l.returnV!.toFixed(1)} V`, body: `After a spell on WAPDA this inverter returns to the battery only at that voltage, and it is at ${l.battV!.toFixed(1)} V. On a cloudy day it may not get there. You can lower it one step under Advanced settings in the Inverter tab; ask your installer what is safe for your battery.` });
  }

  const timed: Array<Action & { at: Naive }> = [];
  for (const w of i.windows.filter((x) => x.avgSpareW >= 500).slice(0, 2)) {
    timed.push({ at: time(w.start), when: range(w.start, w.end, i.now), tone: 'sun', title: 'Run heavy appliances', body: `About ${watts(round50(w.avgSpareW))} of sun would go unused. ${fits(w.avgSpareW)}` });
  }
  for (let k = 0, n = 0; k < i.hours.length && n < 2; k++) {
    if (i.hours[k].gridW < 50) continue;
    const a = k;
    while (k + 1 < i.hours.length && i.hours[k + 1].gridW >= 50) k++;
    n++;
    const kwh = i.hours.slice(a, k + 1).reduce((s, h) => s + h.gridW, 0) / 1000;
    const end = time(i.hours[k].time) + 3600;
    const open = k === i.hours.length - 1; // the forecast ends before this stretch does
    const start = i.hours[a].time;
    if (a === 0 && l && !l.onBattery) {
      timed.push({
        at: time(start), tone: 'wapda', title: 'WAPDA carries the house',
        when: open ? 'Now' : `Until ${moment(`${dateStr(end)} ${hhmm(end)}`, i.now)}`,
        body: `${open ? 'At least' : 'About'} ${kwh.toFixed(1)} kWh more${rs(kwh)}. Anything you switch off now comes straight off the bill.`,
      });
      continue;
    }
    timed.push({
      at: time(start), tone: 'wapda', title: 'WAPDA takes over',
      when: open ? range(start, start, i.now).replace(/, .* to /, ', from ') : range(start, `${dateStr(end)} ${hhmm(end)}`, i.now),
      body: `The battery reaches its reserve. ${open ? 'At least' : 'About'} ${kwh.toFixed(1)} kWh from WAPDA${rs(kwh)}.`,
    });
  }
  timed.sort((a, b) => a.at - b.at);
  out.push(...timed.map(({ at: _at, ...a }) => a));

  const cloudy = i.outlook.find((d) => d.label === 'cloudy' && d.date === dateStr(i.now + 86400));
  if (cloudy) out.push({ when: 'Tomorrow', tone: 'info', title: `Cloudy, about ${cloudy.expectedSolarKwh.toFixed(0)} kWh of sun`, body: `You usually use ${cloudy.expectedLoadKwh.toFixed(0)} kWh a day. Do the heavy work today and let the battery fill.` });
  if (i.costly) {
    const c = i.costly;
    out.push({ when: 'Earlier today', tone: 'info', title: `A ${watts(c.watts)} load ran on WAPDA`, body: `${clock(c.start)} to ${clock(c.end)}, ${c.kwh.toFixed(1)} kWh${rs(c.kwh)}. In the sunny hours it would have been free.` });
  }
  if (i.calibration < 0.7) out.push({ when: 'This week', tone: 'info', title: `Panels are giving ${Math.round(i.calibration * 100)}% of what they should`, body: 'Clean them first. If that does not help, look for new shade or a tripped breaker.' });
  return out;
}
