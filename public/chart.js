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
// A crescent, whatever the date: the simplest sign for night.
const moonDisc = (x, y, k) => `<g class="g-moon" transform="translate(${x} ${y}) scale(${k})"><path d="M2.6-7.6A7.8 7.8 0 1 0 7.6 5.2A6.4 6.4 0 0 1 2.6-7.6Z"/></g>`;
const FALL = { rain: '<path class="g-rain" d="M-4 8.5l-1.6 4M1 8.5l-1.6 4M6 8.5l-1.6 4"/>', storm: '<path class="g-bolt" d="M2 6.5L-2.5 12H1L-.5 16.5L5 10.5H1.5Z"/>', snow: '<g class="g-snow"><circle cx="-4" cy="10" r="1.3"/><circle cx="1.5" cy="12" r="1.3"/><circle cx="6.5" cy="10" r="1.3"/></g>', fog: '<path class="g-fog" d="M-8 9.5H9M-5 13H6"/>' };
/** A small picture of the sky, centred on 0,0 and about 24 wide: the sun or the moon, with whatever the weather adds. */
export function skyGlyph(kind, night, phase = 0.5) {
  const body = (x, y, k) => (night ? moonDisc(x, y, k, phase) : sunDisc(x, y, k));
  if (!kind || kind === 'clear') return body(0, 0, 1);
  if (kind === 'partly') return body(-3.5, -3, 0.8) + cloud(2, 3, 0.85);
  if (kind === 'cloudy') return cloud(0, 0, 1.15);
  if (kind === 'fog') return cloud(0, -3, 1) + FALL.fog;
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
 * One picture of a stretch of hours. The area under the curve is coloured by what runs the house: sun, battery or WAPDA.
 * The sun is the hill, what the house uses is the line, and sunrise, the peak, sunset and the night sit on the curve with
 * their weather. The battery's level runs underneath on the same clock.
 *
 * hours: [{ hour, pvW, loadW, battPct|null (level at the end of the hour), wapda: 0..1, none: no readings, midnight: day name,
 *           alt: sun height in degrees, sky: kind of weather or null, tempC, date: YYYY-MM-DD }]
 * opts: { startPct, floorPct, now: the first hour is the present, onHour(i), describe(i) }
 */
export function timeline(el, hours, opts = {}) {
  drawn.set(el, [hours, opts]);
  const W = Math.round(el.clientWidth), n = hours.length;
  if (!W || !n) return;
  const id = `c${++uid}`, bw = W / n, x = (i) => +(i * bw).toFixed(1), f1 = (v) => +v.toFixed(1);
  const hasSky = hours.every((h) => typeof h.alt === 'number'), hasBatt = hours.some((h) => !h.none && h.battPct != null);
  const p0 = 44, p1 = p0 + 140, r0 = p1 + 8, rh = 26, b0 = r0 + rh + 26, b1 = b0 + 32, foot = hasBatt ? b1 : r0 + rh, H = foot + 28;
  const src = hours.map((h) => (h.none ? null : h.wapda > 0.5 ? 'wapda' : h.pvW >= h.loadW && h.pvW > 15 ? 'sun' : 'batt'));
  const runs = [];
  src.forEach((k, i) => { const last = runs[runs.length - 1]; if (last && last.k === k) last.b = i; else runs.push({ k, a: i, b: i }); });
  const clip = (k) => `<clipPath id="${id}${k[0]}">${runs.filter((r) => r.k === k).map((r) => `<rect x="${x(r.a)}" y="0" width="${f1((r.b - r.a + 1) * bw)}" height="${p1}"/>`).join('')}</clipPath>`;
  let s = `<svg viewBox="0 0 ${W} ${H}" height="${H}" aria-hidden="true"><defs>
    <pattern id="${id}h" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="8" height="8" class="w-a"/><rect width="3.5" height="8" class="w-b"/></pattern>
    <linearGradient id="${id}y" x1="0" x2="0" y1="0" y2="1"><stop offset="0" class="sun-a"/><stop offset="1" class="sun-b"/></linearGradient>
    <linearGradient id="${id}t" x1="0" x2="0" y1="0" y2="1"><stop offset="0" class="batt-a"/><stop offset="1" class="batt-b"/></linearGradient>
    <clipPath id="${id}r"><rect x="0" y="${r0}" width="${W}" height="${rh}" rx="8"/></clipPath>
    ${clip('wapda')}${clip('batt')}</defs>`;

  // A faint line every six hours; a stronger one where a new day begins.
  hours.forEach((h, i) => { if (i && h.hour % 6 === 0) s += `<path class="${h.hour === 0 ? 'day' : 'gridl'}" d="M${x(i)},${p0 - 6}V${foot + 6}"/>`; });

  // Stretches of hours that have readings.
  const spans = [];
  hours.forEach((h, i) => { if (h.none) return; const last = spans[spans.length - 1]; if (last && last[1] === i - 1) last[1] = i; else spans.push([i, i]); });
  const peak = Math.max(800, ...hours.map((h) => Math.max(h.pvW ?? 0, h.loadW ?? 0))) * 1.08;
  const ya = (w) => f1(p1 - (p1 - p0) * (w / peak));

  // Under the house's line: teal where the battery gives, the sun's hill in front of it, red stripes where WAPDA runs the house.
  let hill = '', lines = '', under = '';
  for (const [i0, i1] of spans) {
    const mid = (f) => [[x(i0), f(hours[i0])], ...Array.from({ length: i1 - i0 + 1 }, (_, k) => [x(i0 + k + 0.5), f(hours[i0 + k])]), [x(i1 + 1), f(hours[i1])]];
    const sun = mid((h) => ya(h.pvW)), use = mid((h) => ya(h.loadW));
    const area = (pts) => `M${pts[0]}${curve(pts)}V${p1}H${pts[0][0]}Z`;
    under += `<path class="f-batt" fill="url(#${id}t)" clip-path="url(#${id}b)" d="${area(use)}"/>`;
    hill += `<path class="f-sun" fill="url(#${id}y)" d="${area(sun)}"/>`;
    lines += `<path class="f-wapda" clip-path="url(#${id}w)" d="${area(use)}"/><path class="sunline" d="M${sun[0]}${curve(sun)}"/><path class="use" d="M${use[0]}${curve(use)}"/>`;
  }
  s += `${under}${hill}${lines}<path class="base" d="M0,${p1}H${W}"/>`;

  // Words on the picture. Each asks for room first, so nothing is written over anything else.
  const boxes = [];
  const room = (cx, cy, w, h) => {
    const bx = [cx - w / 2, cy - h / 2, w, h];
    if (bx[0] < -1 || bx[0] + w > W + 1 || bx[1] < 0) return false;
    if (boxes.some((q) => bx[0] < q[0] + q[2] + 4 && q[0] < bx[0] + w + 4 && bx[1] < q[1] + q[3] + 2 && q[1] < bx[1] + h + 2)) return false;
    boxes.push(bx);
    return true;
  };
  const live = hours.map((h, i) => (h.none ? -1 : i)).filter((i) => i >= 0);
  const topY = (i) => Math.min(ya(hours[i].pvW), ya(hours[i].loadW));
  // A point on the curve: a small picture of the sky and how warm it is. The sun's best also says how much it gives.
  const nodes = [];
  const node = (...v) => nodes.push(v);
  const label = (px, py, cls, line1, h, night = false) => {
    const temp = h && h.tempC != null ? `${h.tempC}°` : '', pic = h && h.sky ? `<g transform="scale(.7)">${skyGlyph(h.sky, night)}</g>` : '';
    if (!line1 && !temp && !pic) return;
    const w2 = temp.length * 7 + (pic ? 20 : 0), w = Math.max(line1.length * 7, w2), hgt = (line1 ? 15 : 0) + (w2 ? 17 : 0);
    const cx = Math.min(W - w / 2 - 1, Math.max(w / 2 + 1, px)), cy = py - 19 - hgt / 2;
    if (!room(cx, cy, w, hgt)) return;
    let y = cy - hgt / 2;
    if (line1) { s += `<text class="nl ${cls}" x="${f1(cx)}" y="${f1(y + 11.5)}" text-anchor="middle">${line1}</text>`; y += 15; }
    if (w2) s += `${pic ? `<g transform="translate(${f1(cx - w2 / 2 + 8)} ${f1(y + 8.5)})">${pic}</g>` : ''}<text class="nl2" x="${f1(cx + (pic ? 10 : 0))}" y="${f1(y + 13)}" text-anchor="middle">${temp}</text>`;
  };
  if (live.length) {
    const lit = (i) => (hasSky ? hours[i].alt > 0 : hours[i].pvW > 15);
    // The best of the sun in each stretch of daylight.
    let day = [];
    const best = () => { const v = day.filter((i) => !hours[i].none); if (v.length) { const i = v.reduce((a, k) => (hours[k].pvW > hours[a].pvW ? k : a)); if (hours[i].pvW > 150 && !(opts.now && i < 2)) node(x(i + 0.5), ya(hours[i].pvW), 'n-sun', kw(hours[i].pvW), hasSky ? hours[i] : null); } day = []; }; // the present hour is in the numbers below
    hours.forEach((_, i) => { if (lit(i)) day.push(i); else best(); });
    best();
    if (hasSky) {
      // Sunrise and sunset, where the sun crosses the horizon.
      for (let i = 1; i < n; i++) {
        const a = hours[i - 1].alt + 0.8, b = hours[i].alt + 0.8;
        if ((a < 0) === (b < 0) || hours[i - 1].none || hours[i].none) continue;
        const t = a / (a - b), near = hours[b > 0 ? i : i - 1]; // the daylight side of the crossing
        const yy = Math.min(ya(hours[i - 1].pvW + (hours[i].pvW - hours[i - 1].pvW) * t), ya(hours[i - 1].loadW + (hours[i].loadW - hours[i - 1].loadW) * t));
        node(x(i - 0.5 + t), yy, 'n-edge', '', { ...near, sky: near.sky ?? 'clear' }, false);
      }
    }
    // The night, with its moon, where there is a long enough one.
    if (hasSky) {
      let dark = [];
      const moon = () => { if (dark.length >= 5) { const i = dark[Math.floor(dark.length / 2)]; if (!hours[i].none) node(x(i + 0.5), topY(i), 'n-night', '', { ...hours[i], sky: hours[i].sky ?? 'clear' }, true); } dark = []; };
      hours.forEach((h, i) => { if (h.alt <= -6) dark.push(i); else moon(); });
      moon();
    }
    // The points first, so no word is written over one; then their words, the sun's best before the rest.
    for (const [px, py, cls] of nodes) { s += `<circle class="node ${cls}" cx="${f1(px)}" cy="${f1(py)}" r="4.5"/>`; boxes.push([px - 6, py - 6, 12, 12]); }
    for (const v of nodes) label(...v);
    // What the house draws, said once where there is room.
    const top = live.reduce((a, i) => (hours[i].loadW > hours[a].loadW ? i : a));
    const shade = live.filter((i) => hours[i].pvW < hours[i].loadW), by = (v) => [...v].sort((p, q) => hours[q].loadW - hours[p].loadW);
    place: for (const dy of [-13, -29, 17]) for (const i of [...by(shade), ...by(live)]) {
      const text = `House ${kw(hours[i].loadW)}`, w = text.length * 7.2, cx = Math.min(W - w / 2 - 1, Math.max(w / 2 + 1, x(i + 0.5))), cy = ya(hours[i].loadW) + dy;
      if (cy + 8 < p1 && room(cx, cy, w, 16)) { s += `<text class="tag t-use" x="${f1(cx)}" y="${f1(cy + 4.5)}" text-anchor="middle">${text}</text>`; break place; }
    }
  }

  // The ribbon names the colours: what runs the house, hour by hour.
  s += `<rect class="empty" x="0.75" y="${r0 + 0.75}" width="${W - 1.5}" height="${rh - 1.5}" rx="8"/><g clip-path="url(#${id}r)">`;
  for (const r of runs) {
    if (!r.k) continue;
    const rx = x(r.a), rw = (r.b - r.a + 1) * bw;
    s += `<rect class="r-${r.k}" x="${rx}" y="${r0}" width="${(rw + 0.5).toFixed(1)}" height="${rh}"${r.k === 'wapda' ? ` fill="url(#${id}h)"` : ''}/>`;
    if (r.a) s += `<path class="cut" d="M${rx},${r0}v${rh}"/>`;
    const word = rw >= NAMES[r.k].length * 8.2 + 44, cx = rx + rw / 2;
    if (rw >= 24) s += `<g class="on-${r.k}"><g transform="translate(${(word ? cx - NAMES[r.k].length * 4.1 - 4 : cx).toFixed(1)} ${r0 + rh / 2}) scale(.34)">${ICONS[r.k]}</g>${word ? `<text class="word" x="${(cx + 9).toFixed(1)}" y="${r0 + rh / 2 + 4.5}" text-anchor="middle">${NAMES[r.k]}</text>` : ''}</g>`;
  }
  s += '</g>';

  // The battery underneath, on the same clock, with the level the inverter keeps back.
  if (hasBatt) {
    const yb = (p) => f1(b1 - (b1 - b0) * (Math.max(0, Math.min(100, p)) / 100));
    let prev = opts.startPct ?? null, seg = [], first = null, lastPt = null;
    const marks = [];
    const pour = () => {
      if (seg.length > 1) { const pts = seg.map(([px, v]) => [px, yb(v)]); s += `<path class="level" d="M${pts[0]}${curve(pts)}V${b1}H${pts[0][0]}Z"/><path class="levelline" d="M${pts[0]}${curve(pts)}"/>`; }
      seg = [];
    };
    hours.forEach((h, i) => {
      if (h.none || h.battPct == null) { pour(); prev = null; return; }
      if (!seg.length) { seg.push([x(i), prev ?? h.battPct]); first ??= [x(i), prev ?? h.battPct]; }
      seg.push([x(i + 1), h.battPct]); prev = h.battPct; lastPt = [x(i + 1), h.battPct]; marks.push([x(i + 1), h.battPct]);
    });
    pour();
    s += `<path class="base" d="M0,${b1}H${W}"/>`;
    if (opts.floorPct > 0 && first) s += `<path class="reserve" d="M0,${yb(opts.floorPct)}H${W}"/>`;
    if (first) {
      // Name the start, the lowest and the highest point, as long as they do not sit on each other.
      const lo = marks.reduce((a, m) => (m[1] < a[1] ? m : a), first), hi = marks.reduce((a, m) => (m[1] > a[1] ? m : a), first), placed = [];
      const put = (pt, text) => {
        const half = text.length * 3.7 + 4, px = Math.min(W - half, Math.max(half, pt[0]));
        if (placed.some((q) => Math.abs(q[0] - px) < q[1] + half + 6)) return;
        placed.push([px, half]);
        s += `<circle class="dot" cx="${Math.min(W - 4, Math.max(4, pt[0]))}" cy="${yb(pt[1])}" r="3.5"/><text class="tag t-batt" x="${px}" y="${yb(pt[1]) - 8}" text-anchor="middle">${text}</text>`;
      };
      put(first, `Battery ${Math.round(first[1])}%`);
      if (first[1] - lo[1] >= 6) put(lo, `${Math.round(lo[1])}%`);
      if (hi[1] - Math.min(first[1], lo[1]) >= 6 && hi[1] - first[1] >= 4) put(hi, `${Math.round(hi[1])}%`);
      if (lastPt && Math.abs(lastPt[1] - lo[1]) >= 6 && Math.abs(lastPt[1] - hi[1]) >= 6) put(lastPt, `${Math.round(lastPt[1])}%`);
      if (opts.floorPct > 0) { const text = `reserve ${Math.round(opts.floorPct)}%`, half = text.length * 3.2; if (placed.every((q) => Math.abs(q[0] - (W - half)) > q[1] + half + 6)) s += `<text class="scale" x="${W}" y="${yb(opts.floorPct) - 5}" text-anchor="end">${text}</text>`; }
    }
  }

  // A regular clock, every six hours, under the same lines.
  const taken = [];
  const tick = (i, text, bold) => {
    const half = text.length * 3.5, px = Math.min(W - half, Math.max(half, x(i)));
    if (!taken.every(([q, h]) => Math.abs(q - px) >= h + half + 8)) return;
    taken.push([px, half]);
    s += `<text class="clock${bold ? ' strong' : ''}" x="${px}" y="${H - 8}" text-anchor="middle">${text}</text>`;
  };
  if (opts.now) tick(0, 'now', true);
  hours.forEach((h, i) => { if (i && h.hour === 0) tick(i, h.midnight ?? 'midnight', !!h.midnight); });
  hours.forEach((h, i) => { if (i && h.hour % 6 === 0) tick(i, clock(h.hour), false); });
  if (!opts.now && hours[0].hour === 0) tick(0, '12 am', false);

  // The chosen hour: a line through every row, with a handle on the bar to drag.
  s += `<g class="pickline"><line class="cursor" y1="${p0 - 8}" y2="${foot}"/><rect class="thumb" x="-5" y="${r0 - 5}" width="10" height="${rh + 10}" rx="5"/><path class="grip" d="M0,${r0 + 7}v${rh - 14}"/></g><g class="body" visibility="hidden"></g></svg>`;
  const keep = el.querySelector('input')?.value;
  el.innerHTML = `${s}<input type="range" min="0" max="${n - 1}" step="1" value="0" aria-label="Choose an hour">`;
  el.style.setProperty('--bw', `${bw}px`);

  const input = el.querySelector('input'), line = el.querySelector('.pickline'), body = el.querySelector('.body');
  // The sun or the moon, wearing that hour's weather, rides the curve to the chosen hour.
  const stand = (i) => {
    const h = hours[i];
    if (!hasSky || h.none) { body.setAttribute('visibility', 'hidden'); return; }
    body.setAttribute('visibility', 'visible');
    body.setAttribute('transform', `translate(${f1(Math.min(W - 15, Math.max(15, x(i + 0.5))))} ${f1(Math.max(18, topY(i)))})`);
    body.innerHTML = `<circle class="halo" r="14"/>${skyGlyph(h.sky, h.alt <= 0)}`;
  };
  const show = (i) => {
    stand(i);
    line.setAttribute('transform', `translate(${Math.min(W - 6, Math.max(6, x(i + 0.5)))} 0)`);
    input.setAttribute('aria-valuetext', opts.describe?.(i) ?? '');
    opts.onHour?.(i);
  };
  const pick = () => { el.dataset.picked = '1'; show(+input.value); };
  input.addEventListener('input', pick);
  input.addEventListener('pointerup', pick); // tapping the hour already chosen
  // Something is always chosen, so the numbers are there without being asked for: the present, or the sun's best hour.
  const partial = live.length && live[live.length - 1] < n - 1, sunny = live.length ? live.reduce((a, i) => (hours[i].pvW > hours[a].pvW ? i : a)) : Math.min(n - 1, 12);
  input.value = keep !== undefined && el.dataset.picked && +keep < n ? keep : opts.now ? 0 : partial ? live[live.length - 1] : sunny;
  show(+input.value);
}

/** The three rows as grey shapes, while the readings are on their way. */
export const timelineSkeleton = () => `<svg class="skpic" viewBox="0 0 350 310" aria-hidden="true">
  <path class="sk" d="M0 174C40 174 70 168 110 154S150 52 185 52S225 146 260 162S320 174 350 174V184H0Z"/>
  <rect class="sk" x="0" y="192" width="350" height="30" rx="8"/><rect class="sk" x="0" y="248" width="350" height="32" rx="8"/><rect class="sk" x="0" y="292" width="350" height="10" rx="5"/>
</svg>`;

let timer;
addEventListener('resize', () => { clearTimeout(timer); timer = setTimeout(() => drawn.forEach(([h, o], el) => timeline(el, h, o)), 120); });
