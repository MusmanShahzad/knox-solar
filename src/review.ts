/** How the last week went, as a short list of what is going well and what needs attention. Pure. */
import type { DayReport, EnergySettings, PanelHealth } from './planner.js';
import type { LoadEvent } from './appliances.js';
import { Naive, parseNaive } from './naive.js';

export interface ReviewItem { good: boolean; title: string; body: string }

const WEEKDAY = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const dayOf = (date: string) => WEEKDAY[new Date(`${date}T12:00:00Z`).getUTCDay()];
const hours = (min: number) => (min >= 90 ? `${Math.round(min / 60)} hours` : `${Math.round(min)} minutes`);
const times = (n: number) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`);

/** `days` oldest first, with the big loads found on each. Days without readings are left out. */
export function buildReview(days: Array<{ report: DayReport; loads: LoadEvent[] }>, s: EnergySettings, faults: Array<{ text: string; at: string }> | null, now: Naive, pvOnly = false, soldKwh = 0, panels: PanelHealth | null = null): ReviewItem[] {
  const seen = days.filter((d) => d.report.samples >= 12);
  if (!seen.length) return [];
  const out: ReviewItem[] = [], sum = (f: (r: DayReport) => number) => seen.reduce((a, d) => a + f(d.report), 0);
  const rs = (kwh: number) => (s.tariffPerKwh > 0 ? `, about Rs ${Math.round(kwh * s.tariffPerKwh).toLocaleString('en-PK')}` : '');
  const use = sum((r) => r.loadKwh), grid = sum((r) => r.gridKwhEst), sun = sum((r) => r.solarKwh), n = seen.length, span = n === 1 ? 'today' : `the last ${n} days`;

  // The panels against their own past, in the same sunshine.
  if (panels?.dropPct != null && panels.dropPct >= 15) out.push({ good: false, title: `The panels give ${panels.dropPct}% less than they used to`, body: 'That is in the same strength of sunshine, on three days running. Dust is the usual cause: wash them, and look for new shade.' });
  else if (panels?.dropPct === 0) out.push({ good: true, title: 'The panels are giving what they usually do', body: 'In equal sunshine their output matches their better days.' });
  if (soldKwh >= 0.5) out.push({ good: true, title: `You sent ${soldKwh.toFixed(1)} kWh back to WAPDA`, body: 'Spare sun that the house and battery had no use for.' });
  // A system without a battery: only the panels can be judged.
  if (pvOnly) {
    if (sun > 0.2) out.push({ good: true, title: `The panels made ${sun.toFixed(1)} kWh`, body: `Over ${span}${rs(sun).replace(', about', ', worth about')}.` });
    const full = seen.filter((d) => d.report.samples >= 100);
    if (full.length >= 3) {
      const best = full.reduce((a, d) => (d.report.solarKwh > a.report.solarKwh ? d : a)), worst = full.reduce((a, d) => (d.report.solarKwh < a.report.solarKwh ? d : a));
      out.push({ good: true, title: `Best day: ${dayOf(best.report.date)}`, body: `${best.report.solarKwh.toFixed(1)} kWh from the sun.` });
      if (best.report.solarKwh - worst.report.solarKwh >= 1) out.push({ good: false, title: `Weakest day: ${dayOf(worst.report.date)}`, body: `${worst.report.solarKwh.toFixed(1)} kWh. Clouds, dust on the panels or shade all show up here.` });
    }
    const bad = (faults ?? []).filter((f) => { const t = parseNaive(f.at); return t !== null && now - t <= 7 * 86400 && now >= t; });
    if (bad.length) out.push({ good: false, title: `The inverter logged ${bad.length === 1 ? 'a fault' : `${bad.length} faults`}`, body: `${[...new Set(bad.map((f) => f.text))].slice(0, 2).join('; ')}. Show these to your installer if they repeat.` });
    else if (faults) out.push({ good: true, title: 'No faults this week', body: 'The inverter reported nothing wrong.' });
    return out;
  }
  // The headline number: how much of the house ran without WAPDA.
  if (use > 0.5) {
    const own = Math.round(Math.max(0, 1 - Math.min(grid, use) / use) * 100);
    out.push(own >= 85
      ? { good: true, title: `Sun and battery carried ${own}% of the house`, body: `Over ${span} WAPDA supplied only ${grid.toFixed(1)} kWh${rs(grid)}.` }
      : { good: false, title: `WAPDA supplied ${100 - own}% of what the house used`, body: grid > use * 1.05 ? `WAPDA gave ${grid.toFixed(1)} kWh over ${span}${rs(grid)}: the ${use.toFixed(1)} kWh the house used, and the rest to charge the battery.` : `That is ${grid.toFixed(1)} of ${use.toFixed(1)} kWh over ${span}${rs(grid)}.` });
  }

  // WAPDA running while the battery had charge: the cheapest thing to fix.
  const idle = seen.flatMap((d) => d.report.gridSpans).filter((g) => g.reason === 'grid_priority' || g.reason === 'battery_full_on_grid');
  const idleMin = idle.reduce((a, g) => a + g.minutes, 0), idleKwh = idle.reduce((a, g) => a + g.kwh, 0);
  if (idleMin >= 120) out.push({ good: false, title: `WAPDA ran ${hours(idleMin)} while the battery had charge`, body: `That cost ${idleKwh.toFixed(1)} kWh${rs(idleKwh)}. The inverter waits for the battery to recharge before it uses it again; "Go back to the battery at" on the Inverter page, under Battery, decides when.` });
  else if (grid > 0.3) out.push({ good: true, title: 'The battery is used before WAPDA', body: 'WAPDA came on almost only when the battery was down to its reserve.' });

  // Heavy appliances: in the sun they are free.
  const big = seen.flatMap((d) => d.loads), onGrid = big.reduce((a, e) => a + (e.kwh * e.onGridPct) / 100, 0), all = big.reduce((a, e) => a + e.kwh, 0);
  if (onGrid >= 1) out.push({ good: false, title: `Heavy appliances took ${onGrid.toFixed(1)} kWh from WAPDA`, body: `${s.tariffPerKwh > 0 ? `That cost about Rs ${Math.round(onGrid * s.tariffPerKwh).toLocaleString('en-PK')}. ` : ''}Run the geyser, iron, pump or washing machine between about 10 am and 3 pm, when the sun pays for them.` });
  else if (all >= 1) out.push({ good: true, title: 'Heavy appliances ran on free power', body: `Of ${all.toFixed(1)} kWh used by big loads, almost none came from WAPDA.` });

  // Did the panels keep up with the house?
  const ahead = seen.filter((d) => d.report.solarKwh >= d.report.loadKwh && d.report.samples >= 150).length, full = seen.filter((d) => d.report.samples >= 150).length;
  if (full >= 2) out.push(ahead * 2 >= full
    ? { good: true, title: `The panels made more than the house used on ${ahead} of ${full} days`, body: `${sun.toFixed(1)} kWh from the sun against ${use.toFixed(1)} kWh used.` }
    : { good: false, title: `The panels kept up with the house on only ${ahead} of ${full} days`, body: `${sun.toFixed(1)} kWh from the sun against ${use.toFixed(1)} kWh used. Cloudy days, dusty panels or heavy use all show up here.` });

  // Load-shedding and how the battery coped.
  const cuts = seen.flatMap((d) => d.report.outages ?? []);
  if (cuts.length) {
    const min = cuts.reduce((a, c) => a + c.minutes, 0), low = Math.min(...cuts.map((c) => c.battEnd ?? 100));
    out.push(low <= 15
      ? { good: false, title: `Load-shedding drained the battery to ${Math.round(low)}%`, body: `WAPDA went off ${times(cuts.length)}, ${hours(min)} in all. Keep heavy loads off during an outage.` }
      : { good: true, title: `The battery carried ${cuts.length === 1 ? 'the load-shedding' : `all ${cuts.length} spells of load-shedding`}`, body: `WAPDA was off for ${hours(min)} in all, and the battery never went below ${Math.round(low)}%.` });
  }

  const over = seen.flatMap((d) => d.report.overloadEvents);
  if (over.length) out.push({ good: false, title: `The inverter was overloaded ${times(over.length)}`, body: `The highest was ${(Math.max(...over.map((o) => o.peakW)) / 1000).toFixed(1)} kW. Do not run two heavy appliances together.` });

  const recent = (faults ?? []).filter((f) => { const t = parseNaive(f.at); return t !== null && now - t <= 7 * 86400 && now >= t; });
  if (recent.length) out.push({ good: false, title: `The inverter logged ${recent.length === 1 ? 'a fault' : `${recent.length} faults`}`, body: `${[...new Set(recent.map((f) => f.text))].slice(0, 2).join('; ')}. Show these to your installer if they repeat.` });
  else if (faults) out.push({ good: true, title: 'No faults this week', body: 'The inverter reported nothing wrong.' });

  // The best and the hardest day, when they differ enough to be worth naming.
  const fullDays = seen.filter((d) => d.report.samples >= 150);
  if (fullDays.length >= 3) {
    const best = fullDays.reduce((a, d) => (d.report.gridKwhEst < a.report.gridKwhEst ? d : a)), worst = fullDays.reduce((a, d) => (d.report.gridKwhEst > a.report.gridKwhEst ? d : a));
    if (worst.report.gridKwhEst - best.report.gridKwhEst >= 0.5) {
      out.push({ good: true, title: `Best day: ${dayOf(best.report.date)}`, body: best.report.gridKwhEst < 0.05 ? 'No WAPDA at all.' : `Only ${best.report.gridKwhEst.toFixed(1)} kWh from WAPDA.` });
      out.push({ good: false, title: `Hardest day: ${dayOf(worst.report.date)}`, body: `${worst.report.gridKwhEst.toFixed(1)} kWh from WAPDA, with ${worst.report.solarKwh.toFixed(1)} kWh of sun.` });
    }
  }
  return out;
}
