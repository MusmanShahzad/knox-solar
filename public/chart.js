// One time line, three rows: sun against what the house uses, the battery level, and a ribbon naming what runs the house.
import { BATT, SUN, TOWER } from './flow.js';

export function clock(h, m = 0) {
  if (!m && h % 24 === 0) return 'midnight';
  if (!m && h === 12) return 'noon';
  return `${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''} ${h < 12 ? 'am' : 'pm'}`;
}
export const watts = (w) => (w >= 1000 ? `${(w / 1000).toFixed(1)} kW` : `${Math.round(w)} W`);

/** Smooth curve through points that never overshoots them (monotone cubic). */
function curve(pts) {
  const n = pts.length;
  if (n < 2) return '';
  const sl = pts.slice(1).map((p, i) => (p[1] - pts[i][1]) / (p[0] - pts[i][0]));
  const m = pts.map((_, i) => (i === 0 ? sl[0] : i === n - 1 ? sl[n - 2] : sl[i - 1] * sl[i] <= 0 ? 0 : (2 * sl[i - 1] * sl[i]) / (sl[i - 1] + sl[i])));
  return pts.slice(1).map((p, i) => {
    const [ax, ay] = pts[i], t = (p[0] - ax) / 3, f = (v) => v.toFixed(1);
    return `C${f(ax + t)},${f(ay + m[i] * t)} ${f(p[0] - t)},${f(p[1] - m[i + 1] * t)} ${f(p[0])},${f(p[1])}`;
  }).join('');
}

const drawn = new Map();
let uid = 0;
const NAMES = { sun: 'Sun', batt: 'Battery', wapda: 'WAPDA' };
const ICONS = { sun: SUN, batt: BATT, wapda: TOWER };
const kw = (w) => (w >= 1000 ? `${(w / 1000).toFixed(1)} kW` : `${Math.round(w / 10) * 10} W`);

/**
 * hours: [{ hour, pvW, loadW, battPct|null (level at the end of the hour), wapda: 0..1, none: no readings, midnight: day name }]
 * opts: { startPct, floorPct, now: the first hour is the present, onHour(i), describe(i) }
 */
export function timeline(el, hours, opts = {}) {
  drawn.set(el, [hours, opts]);
  const W = Math.round(el.clientWidth), n = hours.length;
  if (!W || !n) return;
  const id = `c${++uid}`, bw = W / n, x = (i) => +(i * bw).toFixed(1);
  // Rows, top to bottom.
  const a0 = 40, a1 = a0 + 76, b0 = a1 + 50, b1 = b0 + 84, r0 = b1 + 36, rh = 36, H = r0 + rh + 26;
  const src = hours.map((h) => (h.none ? null : h.wapda > 0.5 ? 'wapda' : h.pvW >= h.loadW && h.pvW > 15 ? 'sun' : 'batt'));
  let s = `<svg viewBox="0 0 ${W} ${H}" height="${H}" aria-hidden="true"><defs>
    <pattern id="${id}h" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="8" height="8" class="w-a"/><rect width="3.5" height="8" class="w-b"/></pattern>
    <clipPath id="${id}r"><rect x="0" y="${r0}" width="${W}" height="${rh}" rx="9"/></clipPath></defs>`;

  // Days begin at a dashed line that runs through every row.
  hours.forEach((h, i) => { if (i && h.hour === 0) s += `<path class="day" d="M${x(i)},${a0 - 8}V${r0 + rh + 8}"/>`; });

  // Stretches of hours that have readings.
  const spans = [];
  hours.forEach((h, i) => { if (h.none) return; const last = spans[spans.length - 1]; if (last && last[1] === i - 1) last[1] = i; else spans.push([i, i]); });

  // Row 1: the sun as a hill, what the house uses as a line over it. Where the hill is above the line, power is spare.
  const peak = Math.max(800, ...hours.map((h) => Math.max(h.pvW ?? 0, h.loadW ?? 0))) * 1.12;
  const ya = (w) => +(a1 - (a1 - a0) * (w / peak)).toFixed(1);
  s += `<text class="cap" x="0" y="${a0 - 16}">Sun and what the house uses</text><path class="base" d="M0,${a1}H${W}"/>`;
  for (const [i0, i1] of spans) {
    const mid = (f) => [[x(i0), f(hours[i0])], ...Array.from({ length: i1 - i0 + 1 }, (_, k) => [x(i0 + k + 0.5), f(hours[i0 + k])]), [x(i1 + 1), f(hours[i1])]];
    const sun = mid((h) => ya(h.pvW)), use = mid((h) => ya(h.loadW));
    s += `<path class="sun" d="M${sun[0]}${curve(sun)}V${a1}H${sun[0][0]}Z"/><path class="use" d="M${use[0]}${curve(use)}"/>`;
  }
  const live = hours.map((h, i) => (h.none ? -1 : i)).filter((i) => i >= 0);
  if (live.length) {
    const best = live.reduce((a, i) => (hours[i].pvW > hours[a].pvW ? i : a)), top = live.reduce((a, i) => (hours[i].loadW > hours[a].loadW ? i : a));
    const clampX = (v, half) => Math.min(W - half, Math.max(half, v));
    const sx = clampX(x(best + 0.5), 44);
    if (hours[best].pvW > 150) s += `<text class="tag t-sun" x="${sx}" y="${Math.max(a0 - 2, ya(hours[best].pvW) - 7)}" text-anchor="middle">Sun ${kw(hours[best].pvW)}</text>`;
    // The house label goes at its highest point, or at the start when that would sit on the sun's label.
    let hi = top, hx = clampX(x(hi + 0.5), 50);
    if (hours[best].pvW > 150 && Math.abs(hx - sx) < 104) { hi = live[0]; hx = clampX(x(hi + 0.5), 50); if (Math.abs(hx - sx) < 104) { hi = live[live.length - 1]; hx = clampX(x(hi + 0.5), 50); } }
    s += `<text class="tag t-use" x="${hx}" y="${Math.max(a0 - 2, ya(hours[hi].loadW) - 8)}" text-anchor="middle">House ${kw(hours[hi].loadW)}</text>`;
  }

  // Row 2: the battery, with the level the inverter keeps back.
  const yb = (p) => +(b1 - (b1 - b0) * (Math.max(0, Math.min(100, p)) / 100)).toFixed(1);
  s += `<text class="cap" x="0" y="${b0 - 26}">Battery</text><path class="base" d="M0,${b0}H${W}"/>`;
  let prev = opts.startPct ?? null, seg = [], first = null, lastPt = null;
  const marks = [];
  const pour = () => {
    if (seg.length > 1) { const p = seg.map(([px, v]) => [px, yb(v)]); s += `<path class="level" d="M${p[0]}${curve(p)}V${b1}H${p[0][0]}Z"/><path class="levelline" d="M${p[0]}${curve(p)}"/>`; }
    seg = [];
  };
  hours.forEach((h, i) => {
    if (h.none || h.battPct == null) { pour(); prev = null; return; }
    if (!seg.length) { seg.push([x(i), prev ?? h.battPct]); first ??= [x(i), prev ?? h.battPct]; }
    seg.push([x(i + 1), h.battPct]); prev = h.battPct; lastPt = [x(i + 1), h.battPct]; marks.push([x(i + 1), h.battPct]);
  });
  pour();
  s += `<path class="base" d="M0,${b1}H${W}"/>`;
  if (opts.floorPct > 0 && first) s += `<path class="reserve" d="M0,${yb(opts.floorPct)}H${W}"/><text class="scale" x="${W}" y="${yb(opts.floorPct) + 14}" text-anchor="end">reserve ${Math.round(opts.floorPct)}%</text>`;
  if (first) {
    // Name the start, the lowest and the highest point, as long as they do not sit on each other.
    const lo = marks.reduce((a, m) => (m[1] < a[1] ? m : a), first), hi = marks.reduce((a, m) => (m[1] > a[1] ? m : a), first), placed = [];
    const put = (pt, text) => {
      const half = text.length * 3.6 + 4, px = Math.min(W - half, Math.max(half, pt[0]));
      if (placed.some((q) => Math.abs(q - px) < 58)) return;
      placed.push(px);
      s += `<circle class="dot" cx="${Math.min(W - 4, Math.max(4, pt[0]))}" cy="${yb(pt[1])}" r="4"/><text class="tag t-batt" x="${px}" y="${yb(pt[1]) - 9}" text-anchor="middle">${text}</text>`;
    };
    put(first, `${opts.now ? 'Now ' : ''}${Math.round(first[1])}%`);
    if (first[1] - lo[1] >= 6) put(lo, `${Math.round(lo[1])}%`);
    if (hi[1] - Math.min(first[1], lo[1]) >= 6 && hi[1] - first[1] >= 4) put(hi, `${Math.round(hi[1])}%`);
    if (lastPt && Math.abs(lastPt[1] - lo[1]) >= 6 && Math.abs(lastPt[1] - hi[1]) >= 6) put(lastPt, `${Math.round(lastPt[1])}%`);
  }

  // Row 3: what runs the house, as one ribbon with the answer written in it.
  s += `<text class="cap" x="0" y="${r0 - 10}">What runs the house</text><rect class="empty" x="0.75" y="${r0 + 0.75}" width="${W - 1.5}" height="${rh - 1.5}" rx="9"/><g clip-path="url(#${id}r)">`;
  const runs = [];
  src.forEach((k, i) => { const last = runs[runs.length - 1]; if (last && last.k === k) last.b = i; else runs.push({ k, a: i, b: i }); });
  for (const r of runs) {
    if (!r.k) continue;
    const rx = x(r.a), rw = (r.b - r.a + 1) * bw;
    s += `<rect class="r-${r.k}" x="${rx}" y="${r0}" width="${(rw + 0.5).toFixed(1)}" height="${rh}"${r.k === 'wapda' ? ` fill="url(#${id}h)"` : ''}/>`;
    if (r.a) s += `<path class="cut" d="M${rx},${r0}v${rh}"/>`;
    const word = rw >= NAMES[r.k].length * 8.2 + 44, cx = rx + rw / 2;
    if (rw >= 24) s += `<g class="on-${r.k}"><g transform="translate(${(word ? cx - NAMES[r.k].length * 4.1 - 4 : cx).toFixed(1)} ${r0 + rh / 2}) scale(.36)">${ICONS[r.k]}</g>${word ? `<text class="word" x="${(cx + 9).toFixed(1)}" y="${r0 + rh / 2 + 5}" text-anchor="middle">${NAMES[r.k]}</text>` : ''}</g>`;
  }
  s += '</g>';

  // Clock: the moments the source changes matter most; the rest is filled in every six hours.
  const taken = [], free = (px, half) => px - half >= -2 && px + half <= W + 2 && taken.every(([q, h]) => Math.abs(q - px) >= h + half + 6);
  const tick = (i, text, bold) => {
    const half = text.length * 3.5, px = Math.min(W - half, Math.max(half, x(i)));
    if (!free(px, half)) return;
    taken.push([px, half]);
    s += `<text class="clock${bold ? ' strong' : ''}" x="${px}" y="${H - 7}" text-anchor="middle">${text}</text>`;
  };
  if (opts.now) tick(0, 'now', true);
  runs.forEach((r) => { if (r.a && r.k) tick(r.a, clock(hours[r.a].hour), true); });
  hours.forEach((h, i) => { if (i && h.hour === 0 && h.midnight) tick(i, h.midnight, false); });
  hours.forEach((h, i) => { if (i && h.hour % 6 === 0) tick(i, clock(h.hour), false); });

  s += `<line class="cursor" y1="${a0 - 8}" y2="${r0 + rh}" visibility="hidden"/></svg>`;
  const keep = el.querySelector('input')?.value;
  el.innerHTML = `${s}<input type="range" min="0" max="${n - 1}" step="1" value="0" aria-label="Choose an hour">`;
  el.style.setProperty('--bw', `${bw}px`);

  const input = el.querySelector('input'), cursor = el.querySelector('.cursor');
  const pick = () => {
    const i = +input.value, px = x(i + 0.5);
    cursor.setAttribute('x1', px); cursor.setAttribute('x2', px); cursor.setAttribute('visibility', 'visible');
    input.setAttribute('aria-valuetext', opts.describe?.(i) ?? '');
    el.dataset.picked = '1';
    opts.onHour?.(i);
  };
  input.addEventListener('input', pick);
  input.addEventListener('pointerup', pick); // tapping the hour already chosen
  input.setAttribute('aria-valuetext', opts.describe?.(0) ?? '');
  if (keep !== undefined && el.dataset.picked && +keep < n) { input.value = keep; pick(); }
}

/** The three rows as grey shapes, while the readings are on their way. */
export const timelineSkeleton = () => `<svg class="skpic" viewBox="0 0 350 330" aria-hidden="true">
  <rect class="sk" x="0" y="14" width="170" height="13" rx="6"/><path class="sk" d="M0 112C40 112 70 108 110 100S150 44 185 44S225 96 260 104S320 112 350 112V116H0Z"/>
  <rect class="sk" x="0" y="142" width="60" height="13" rx="6"/><path class="sk" d="M0 176C40 176 60 236 110 240H170C200 236 205 176 240 172S300 180 350 236V250H0Z"/>
  <rect class="sk" x="0" y="268" width="130" height="13" rx="6"/><rect class="sk" x="0" y="290" width="350" height="36" rx="9"/>
</svg>`;

let timer;
addEventListener('resize', () => { clearTimeout(timer); timer = setTimeout(() => drawn.forEach(([h, o], el) => timeline(el, h, o)), 120); });
