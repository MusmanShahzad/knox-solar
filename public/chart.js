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

// ── The sky ─────────────────────────────────────────────────────────
const mix = (a, b, t) => { const h = (c) => [1, 3, 5].map((k) => parseInt(c.slice(k, k + 2), 16)), x = h(a), y = h(b); return `#${x.map((v, k) => Math.round(v + (y[k] - v) * Math.min(1, Math.max(0, t))).toString(16).padStart(2, '0')).join('')}`; };
const NIGHT = '#131E4A', DUSK = '#4A3F84', GLOW = '#F08A5D', GOLD = '#FAD08A', DAY = '#7EC3F2';
const VEIL = { partly: ['#B9C4CF', 0.22], cloudy: ['#AEB9C6', 0.6], rain: ['#8493A4', 0.75], storm: ['#6B7686', 0.85], snow: ['#D5DCE3', 0.65], fog: ['#C9CED3', 0.65] };
/** The colour of the sky for a sun height and a kind of weather. */
export function skyColor(alt, kind) {
  const base = alt <= -10 ? NIGHT : alt <= -3 ? mix(NIGHT, DUSK, (alt + 10) / 7) : alt <= 1 ? mix(DUSK, GLOW, (alt + 3) / 4) : alt <= 6 ? mix(GLOW, GOLD, (alt - 1) / 5) : alt <= 14 ? mix(GOLD, DAY, (alt - 6) / 8) : DAY;
  const v = VEIL[kind];
  return !v ? base : alt > 1 ? mix(base, v[0], v[1]) : mix(base, '#2C3556', v[1] * 0.6);
}
/** How far the moon is through its month: 0 new, 0.5 full. */
export function moonPhase(date) { const d = (Date.parse(`${date}T12:00:00Z`) / 86400000 - 10961.76) / 29.530588853; return d - Math.floor(d); }
const CLOUD = '<circle cx="-4.5" cy="1.5" r="4.2"/><circle cx="1" cy="-1.6" r="5.4"/><circle cx="6.2" cy="2" r="3.8"/><rect x="-4.5" y="1.6" width="10.7" height="4.2" rx="2.1"/>';
const cloud = (x, y, k, cls = '') => `<g class="g-cloud ${cls}" transform="translate(${x} ${y}) scale(${k})">${CLOUD}</g>`;
const sunDisc = (x, y, k) => `<g class="g-sun" transform="translate(${x} ${y}) scale(${k})"><circle r="5.2"/><path d="M0-9.6V-7.4M0 7.4V9.6M-9.6 0H-7.4M7.4 0H9.6M-6.8-6.8L-5.2-5.2M5.2 5.2L6.8 6.8M-6.8 6.8L-5.2 5.2M5.2-5.2L6.8-6.8"/></g>`;
function moonDisc(x, y, k, phase) {
  const id = `m${++uid}`, dx = phase < 0.5 ? -28 * phase : 28 * (1 - phase); // the dark part slides off as the moon fills
  return `<g class="g-moon" transform="translate(${x} ${y}) scale(${k})"><clipPath id="${id}"><circle r="7"/></clipPath><circle class="lit" r="7"/><circle class="dark" r="7.4" cx="${dx.toFixed(1)}" clip-path="url(#${id})"/><circle class="rim" r="7"/></g>`;
}
const FALL = { rain: '<path class="g-rain" d="M-4 8.5l-1.6 4M1 8.5l-1.6 4M6 8.5l-1.6 4"/>', storm: '<path class="g-bolt" d="M2 6.5L-2.5 12H1L-.5 16.5L5 10.5H1.5Z"/>', snow: '<g class="g-snow"><circle cx="-4" cy="10" r="1.3"/><circle cx="1.5" cy="12" r="1.3"/><circle cx="6.5" cy="10" r="1.3"/></g>', fog: '<path class="g-fog" d="M-8 9.5H9M-5 13H6"/>' };
/** A small picture of the sky, centred on 0,0 and about 24 wide: the sun or the moon, with whatever the weather adds. */
export function skyGlyph(kind, night, phase = 0.5) {
  const body = (x, y, k) => (night ? moonDisc(x, y, k, phase) : sunDisc(x, y, k));
  if (!kind || kind === 'clear') return body(0, 0, 1);
  if (kind === 'partly') return body(-3, -3, 0.85) + cloud(2.5, 3.5, 0.82);
  if (kind === 'cloudy') return body(-4.5, -4.5, 0.62) + cloud(0.5, 1.5, 1.05);
  if (kind === 'fog') return body(0, -3, 0.8) + FALL.fog;
  return cloud(0, -2.5, 1.05, kind === 'storm' ? 'heavy' : 'wet') + FALL[kind];
}
const DAY_WORDS = { clear: 'sunny', partly: 'partly cloudy', cloudy: 'cloudy', rain: 'rain', storm: 'thunderstorm', snow: 'snow', fog: 'fog' };
const NIGHT_WORDS = { clear: 'clear night', partly: 'night, some cloud', cloudy: 'cloudy night', rain: 'rain', storm: 'thunderstorm', snow: 'snow', fog: 'fog' };
/** The same in words: "partly cloudy, 14°". */
export function skyWords(h) {
  if (h.alt == null) return '';
  const night = h.alt <= 0, w = h.sky ? (night ? NIGHT_WORDS : DAY_WORDS)[h.sky] : night ? 'night' : h.alt < 6 ? 'sun low' : 'daytime';
  return `${w}${h.tempC == null ? '' : `, ${h.tempC}°`}`;
}

const drawn = new Map();
let uid = 0;
const NAMES = { sun: 'Sun', batt: 'Battery', wapda: 'WAPDA' };
const ICONS = { sun: SUN, batt: BATT, wapda: TOWER };
const kw = (w) => (w >= 1000 ? `${(w / 1000).toFixed(1)} kW` : `${Math.round(w / 10) * 10} W`);

/**
 * hours: [{ hour, pvW, loadW, battPct|null (level at the end of the hour), wapda: 0..1, none: no readings, midnight: day name,
 *           alt: sun height in degrees, sky: kind of weather or null, tempC, date: YYYY-MM-DD }]
 * opts: { startPct, floorPct, now: the first hour is the present, onHour(i), describe(i) }
 */
export function timeline(el, hours, opts = {}) {
  drawn.set(el, [hours, opts]);
  const W = Math.round(el.clientWidth), n = hours.length;
  if (!W || !n) return;
  const id = `c${++uid}`, bw = W / n, x = (i) => +(i * bw).toFixed(1);
  // Rows, top to bottom.
  const hasSky = hours.every((h) => typeof h.alt === 'number'), s0 = 30, s1 = 88, top = hasSky ? s0 : 32;
  const a0 = hasSky ? s1 + 44 : 40, a1 = a0 + 76, b0 = a1 + 50, b1 = b0 + 84, r0 = b1 + 36, rh = 36, H = r0 + rh + 26;
  const src = hours.map((h) => (h.none ? null : h.wapda > 0.5 ? 'wapda' : h.pvW >= h.loadW && h.pvW > 15 ? 'sun' : 'batt'));
  let s = `<svg viewBox="0 0 ${W} ${H}" height="${H}" aria-hidden="true"><defs>
    <pattern id="${id}h" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="8" height="8" class="w-a"/><rect width="3.5" height="8" class="w-b"/></pattern>
    <clipPath id="${id}r"><rect x="0" y="${r0}" width="${W}" height="${rh}" rx="9"/></clipPath>
    ${hasSky ? `<clipPath id="${id}s"><rect x="0" y="${s0}" width="${W}" height="${s1 - s0}" rx="10"/></clipPath><linearGradient id="${id}g" x1="0" x2="1" y1="0" y2="0">${hours.map((h, i) => `<stop offset="${(((i + 0.5) / n) * 100).toFixed(2)}%" stop-color="${skyColor(h.alt, h.sky)}"/>`).join('')}</linearGradient>` : ''}</defs>`;

  // Row 0: the sky. Its colour follows the sun; the sun rides its real height, the moon keeps the night.
  const up = Math.max(25, ...hours.map((h) => h.alt ?? 0));
  const bodyY = (h) => (h.alt > 0 ? s1 - 9 - (h.alt / up) * (s1 - s0 - 24) : s1 - 12 - (Math.min(-h.alt, 45) / 45) * (s1 - s0 - 30));
  if (hasSky) {
    const known = hours.some((h) => h.sky);
    s += `<text class="cap" x="0" y="${s0 - 10}">${known ? 'Sun, moon and weather' : 'Sun and moon'}</text><g clip-path="url(#${id}s)"><rect x="0" y="${s0}" width="${W}" height="${s1 - s0}" fill="url(#${id}g)"/>`;
    // Stars where the night is clear.
    hours.forEach((h, i) => { if (h.alt > -8 || (h.sky && h.sky !== 'clear' && h.sky !== 'partly')) return; const rnd = (v) => { const t = Math.sin(v * 127.1 + 311.7) * 43758.5453; return t - Math.floor(t); }; for (let k = 0; k < 2; k++) { const u = rnd(i * 2 + k), v = rnd(i * 2 + k + 0.37); s += `<circle class="star" cx="${(x(i) + u * bw).toFixed(1)}" cy="${(s0 + 5 + v * (s1 - s0 - 24)).toFixed(1)}" r="${u > 0.7 ? 1.2 : 0.8}"/>`; } });
    // The sun's path for each day in view.
    let arc = [];
    const flush = () => { if (arc.length > 1) s += `<path class="arc" d="M${arc[0]}${curve(arc)}"/>`; arc = []; };
    hours.forEach((h, i) => { if (h.alt > 0) arc.push([x(i + 0.5), +bodyY(h).toFixed(1)]); else flush(); });
    flush();
    // Cloud and rain along the top, once for each stretch of it.
    let lastX = -99, lastK = null;
    hours.forEach((h, i) => {
      const k = h.sky && h.sky !== 'clear' ? h.sky : null, px = x(i + 0.5);
      if (k && (k !== lastK || px - lastX >= 46) && px - lastX >= 26 && px > 12 && px < W - 12) { s += `<g class="mini${h.alt <= 0 ? ' at-night' : ''}" transform="translate(${px.toFixed(1)} ${s0 + 12}) scale(.62)">${k === 'partly' || k === 'cloudy' || k === 'fog' ? cloud(0, 0, k === 'partly' ? 0.8 : 1) + (k === 'fog' ? FALL.fog : '') : cloud(0, -2.5, 1, 'wet') + FALL[k]}</g>`; lastX = px; }
      lastK = k;
    });
    // Sunrise and sunset, where the sun crosses the horizon.
    const edge = [];
    for (let i = 1; i < n; i++) {
      const a = hours[i - 1].alt + 0.8, b = hours[i].alt + 0.8;
      if ((a < 0) === (b < 0)) continue;
      const t = a / (a - b), mins = Math.round(((hours[i - 1].hour + 0.5 + t) * 60) / 5) * 5, px = x(i - 0.5 + t), text = `${b > 0 ? 'rise' : 'set'} ${clock(Math.floor(mins / 60) % 24, mins % 60)}`;
      if (px > 38 && px < W - 38 && edge.every((q) => Math.abs(q - px) > 78)) { edge.push(px); s += `<text class="edge" x="${px.toFixed(1)}" y="${s1 - 5}" text-anchor="middle">${text}</text>`; }
    }
    s += `</g><g class="body"></g>`;
  }

  // Days begin at a dashed line that runs through every row.
  hours.forEach((h, i) => { if (i && h.hour === 0) s += `<path class="day" d="M${x(i)},${hasSky ? s1 + 6 : a0 - 8}V${r0 + rh + 8}"/>`; });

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

  s += `<line class="cursor" y1="${hasSky ? s0 : a0 - 8}" y2="${r0 + rh}" visibility="hidden"/></svg>`;
  const keep = el.querySelector('input')?.value;
  el.innerHTML = `${s}<input type="range" min="0" max="${n - 1}" step="1" value="0" aria-label="Choose an hour">`;
  el.style.setProperty('--bw', `${bw}px`);

  const input = el.querySelector('input'), cursor = el.querySelector('.cursor'), body = el.querySelector('.body');
  // The sun or the moon, wearing that hour's weather, stands where the chosen hour is.
  const stand = (i) => {
    if (!body) return;
    const h = hours[i], px = Math.min(W - 15, Math.max(15, x(i + 0.5)));
    body.setAttribute('transform', `translate(${px.toFixed(1)} ${Math.min(s1 - 13, Math.max(s0 + 13, bodyY(h))).toFixed(1)})`);
    body.innerHTML = `<circle class="halo" r="15"/>${skyGlyph(h.sky, h.alt <= 0, h.date ? moonPhase(h.date) : 0.5)}`;
  };
  const liveIdx = hours.map((h, i) => (h.none ? -1 : i)).filter((i) => i >= 0), partial = liveIdx.length && liveIdx[liveIdx.length - 1] < n - 1;
  if (hasSky) stand(opts.now ? 0 : partial ? liveIdx[liveIdx.length - 1] : hours.reduce((a, h, i) => (h.alt > hours[a].alt ? i : a), 0));
  const pick = () => {
    const i = +input.value, px = x(i + 0.5);
    stand(i);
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
export const timelineSkeleton = () => `<svg class="skpic" viewBox="0 -92 350 422" aria-hidden="true">
  <rect class="sk" x="0" y="-86" width="150" height="13" rx="6"/><rect class="sk" x="0" y="-62" width="350" height="58" rx="10"/>
  <rect class="sk" x="0" y="14" width="170" height="13" rx="6"/><path class="sk" d="M0 112C40 112 70 108 110 100S150 44 185 44S225 96 260 104S320 112 350 112V116H0Z"/>
  <rect class="sk" x="0" y="142" width="60" height="13" rx="6"/><path class="sk" d="M0 176C40 176 60 236 110 240H170C200 236 205 176 240 172S300 180 350 236V250H0Z"/>
  <rect class="sk" x="0" y="268" width="130" height="13" rx="6"/><rect class="sk" x="0" y="290" width="350" height="36" rx="9"/>
</svg>`;

let timer;
addEventListener('resize', () => { clearTimeout(timer); timer = setTimeout(() => drawn.forEach(([h, o], el) => timeline(el, h, o)), 120); });
