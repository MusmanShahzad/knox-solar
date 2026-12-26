/**
 * "What ran?": find the big loads switching on and off from the 5-minute load curve.
 *
 * A sustained step up in AC output power is paired with the matching step down later
 * (last-on, first-matched, within ±40% of the same size). The inverter only reports
 * total load, so labels are GUESSES from size and duration, never facts.
 */
import type { Sample } from './planner.js';
import { hhmm } from './naive.js';

const MAX_GAP_S = 900;
const DEFAULT_STEP_S = 300;

export interface LoadEvent {
  start: string;
  end: string;
  minutes: number;
  /** Size of the load: the step it added to the inverter output. */
  watts: number;
  kwh: number;
  /** Share of the time this load ran while WAPDA was feeding the house (0–100). */
  onGridPct: number;
  /** A guess, from size and duration. */
  guess: string;
  /** Still running at the latest reading. */
  ongoing: boolean;
}

export function guessAppliance(watts: number, minutes: number): string {
  if (watts >= 1800) return minutes <= 90 ? 'Geyser / kettle / heater' : 'Large AC / heater';
  if (watts >= 900) return minutes >= 45 ? 'AC / cooler' : 'Iron / microwave / kettle';
  if (watts >= 450) return minutes >= 30 ? 'Pump / washing machine' : 'Pump / blender / iron';
  return 'Small appliance';
}

interface Step { i: number; w: number; left?: number }

/** Split into runs without data holes so a gap is never read as "everything switched off". */
function segments(samples: Sample[]): Sample[][] {
  const out: Sample[][] = [];
  let cur: Sample[] = [];
  for (const p of samples) {
    if (cur.length && p.ts - cur[cur.length - 1].ts > MAX_GAP_S) { out.push(cur); cur = []; }
    cur.push(p);
  }
  if (cur.length) out.push(cur);
  return out;
}

function detectInSegment(seg: Sample[], minStepW: number, minMinutes: number): LoadEvent[] {
  const n = seg.length;
  if (n < 4) return [];
  const L = seg.map((p) => p.loadW);
  const at = (i: number) => L[Math.min(n - 1, Math.max(0, i))];
  // Step at i: mean of the next two readings minus mean of the previous two (ignores 1-sample blips).
  const d = Array.from({ length: n }, (_, i) => (at(i) + at(i + 1)) / 2 - (at(i - 1) + at(i - 2)) / 2);
  d[0] = 0;

  // A step only counts if the new level holds for two readings (rejects one-reading spikes).
  const sustained = (i: number): boolean => {
    const before = (at(i - 1) + at(i - 2)) / 2;
    const need = 0.6 * Math.abs(d[i]);
    return d[i] > 0 ? Math.min(at(i), at(i + 1)) - before >= need : before - Math.max(at(i), at(i + 1)) >= need;
  };
  const cand = d.map((v, i) => i >= 1 && Math.abs(v) >= minStepW && sustained(i));
  const steps: Step[] = [];
  for (let i = 1; i < n; i++) {
    if (!cand[i]) continue;
    let peak = true;
    for (let k = i - 2; k <= i + 2; k++) {
      if (k === i || k < 1 || k >= n || !cand[k]) continue;
      if (Math.abs(d[k]) > Math.abs(d[i]) || (Math.abs(d[k]) === Math.abs(d[i]) && k < i)) { peak = false; break; }
    }
    if (peak) steps.push({ i, w: d[i] });
  }

  const open: Step[] = [];
  const events: LoadEvent[] = [];
  const dur = (a: number, b: number) => (seg[b].ts - seg[a].ts) / 60;
  const build = (a: number, b: number, w: number, ongoing: boolean): LoadEvent | null => {
    const minutes = dur(a, b) + (ongoing ? DEFAULT_STEP_S / 60 : 0);
    if (minutes < minMinutes) return null;
    let grid = 0, tot = 0;
    for (let k = a; k < b + (ongoing ? 1 : 0); k++) { tot++; if (!seg[k].onBattery) grid++; }
    const watts = Math.round(w);
    return {
      start: hhmm(seg[a].ts),
      end: hhmm(seg[b].ts + (ongoing ? DEFAULT_STEP_S : 0)),
      minutes: Math.round(minutes),
      watts,
      kwh: Math.round((watts * minutes) / 60) / 1000,
      onGridPct: tot ? Math.round((grid / tot) * 100) : 0,
      guess: guessAppliance(watts, minutes),
      ongoing,
    };
  };

  for (const st of steps) {
    if (st.w > 0) { open.push({ ...st, left: st.w }); continue; }
    // A step down: close the most recent matching step up.
    const size = -st.w;
    let matched = false;
    for (let k = open.length - 1; k >= 0 && !matched; k--) {
      const left = open[k].left!;
      if (Math.abs(left - size) <= 0.4 * Math.max(left, size)) {
        const up = open.splice(k, 1)[0];
        const ev = build(up.i, st.i, left === up.w ? (up.w + size) / 2 : up.w, false);
        if (ev) events.push(ev);
        matched = true;
      }
    }
    // Part of something bigger going off (two things that came on together, or one that winds down in stages).
    if (!matched) for (let k = open.length - 1; k >= 0; k--) if (open[k].left! > size) { open[k].left! -= size; break; }
  }
  for (const up of open) {
    // Still running only if the load really is still up. If it has fallen back to where it was, it ended there.
    const before = (at(up.i - 1) + at(up.i - 2)) / 2, back = before + 0.35 * up.w;
    let end = -1;
    for (let j = up.i + 2; j < n - 1; j++) if (L[j] <= back && L[j + 1] <= back) { end = j; break; }
    const ev = end > 0 ? build(up.i, end, up.w, false) : build(up.i, n - 1, up.w, true);
    if (ev) events.push(ev);
  }
  return events;
}

/** Big loads of one day, largest energy first. */
export function detectLoads(samples: Sample[], opts: { minStepW?: number; minMinutes?: number } = {}): LoadEvent[] {
  const minStepW = opts.minStepW ?? 350;
  const minMinutes = opts.minMinutes ?? 10;
  const all = segments(samples).flatMap((seg) => detectInSegment(seg, minStepW, minMinutes));
  return all.sort((a, b) => b.kwh - a.kwh);
}
