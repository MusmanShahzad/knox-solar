/**
 * "Naive" wall-clock time: seconds since 1970 computed as if the wall clock
 * were UTC. The inverter portal reports local clock times without a zone, and
 * Open-Meteo (timezone=auto) does the same, so everything is compared on this
 * one scale. It makes the planner independent of the host's timezone.
 */
export type Naive = number;

const RE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/;

export function parseNaive(s: string): Naive | null {
  const m = RE.exec(String(s).trim());
  if (!m) return null;
  const [, y, mo, d, h, mi, se] = m;
  const t = Date.UTC(+y, +mo - 1, +d, +h, +mi, +(se ?? 0)) / 1000;
  return Number.isFinite(t) ? t : null;
}

const p2 = (n: number) => String(n).padStart(2, '0');
const dt = (t: Naive) => new Date(t * 1000);

export function hourOf(t: Naive): number { return dt(t).getUTCHours(); }
export function minuteOf(t: Naive): number { return dt(t).getUTCMinutes(); }
export function dateStr(t: Naive): string {
  const d = dt(t);
  return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}`;
}
export function hhmm(t: Naive): string {
  const d = dt(t);
  return `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`;
}
export function fmtFull(t: Naive): string { return `${dateStr(t)} ${hhmm(t)}:${p2(dt(t).getUTCSeconds())}`; }
export function fmtSlot(t: Naive): string { return `${dateStr(t)} ${p2(hourOf(t))}:00`; }
export function floorHour(t: Naive): Naive { return t - (((t % 3600) + 3600) % 3600); }
export function startOfDay(t: Naive): Naive { return t - (((t % 86400) + 86400) % 86400); }

/** The host's current wall clock as a Naive value (set TZ to change zone). */
export function nowNaive(at: Date = new Date(), zone?: string): Naive {
  if (zone) return parseNaive(at.toLocaleString('sv-SE', { timeZone: zone }))!;
  const d = at;
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()) / 1000;
}
