// The tank chart: expected or recorded sun above, battery level below, hatching where WAPDA carries the house.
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

/**
 * hours: [{ hour, pvW, battPct|null (level at the end of the hour), wapda: 0..1, src: 'sun'|'batt'|null (what runs the house when WAPDA does not), midnight: label|undefined }]
 * opts: { startPct, floorPct, onHour(i), describe(i), fill }
 */
export function tank(el, hours, opts = {}) {
  drawn.set(el, [hours, opts]);
  const W = Math.round(el.clientWidth);
  if (!W || !hours.length) return;
  // Top to bottom: the sun, the battery as a tank, a strip saying what runs the house, the clock.
  const H = W > 800 ? 362 : 310, axis = 26, strip = 14, sunTop = 24, sunBase = Math.round((H - 26) * 0.33), top = sunBase + 30, floor = H - axis - strip - 10; // the gap above the tank holds the % label
  const bw = W / hours.length, id = `h${++uid}`;
  const x = (i) => +(i * bw).toFixed(1), y = (p) => +(floor - (floor - top) * (p / 100)).toFixed(1);
  const peak = Math.max(1000, ...hours.map((h) => h.pvW));
  const ys = (w) => +(sunBase - (sunBase - sunTop) * (w / peak)).toFixed(1);
  let s = `<svg viewBox="0 0 ${W} ${H}" height="${H}" aria-hidden="true"><defs><pattern id="${id}" width="9" height="9" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="9" height="9" style="fill:var(--dry-a)"/><rect width="4" height="9" style="fill:var(--dry-b)"/></pattern></defs>`;

  // Sun: one smooth shape per day, its peak labelled directly.
  let run = [];
  const flush = () => {
    if (run.length > 1) {
      const last = run[run.length - 1], left = x(run[0]), cut = run[0] === 0; // already daylight at the left edge
      const pts = [[left, cut ? ys(hours[0].pvW) : sunBase], ...run.map((i) => [x(i + 0.5), ys(hours[i].pvW)]), [x(last + 1), last === hours.length - 1 ? ys(hours[last].pvW) : sunBase]];
      s += `<path d="M${pts[0]}${curve(pts)}V${sunBase}H${left}Z" style="fill:var(--sun)"/>`;
      const best = run.reduce((a, i) => (hours[i].pvW > hours[a].pvW ? i : a));
      const lx = Math.min(W - 30, Math.max(30, x(best + 0.5)));
      if (hours[best].pvW > 200) s += `<text class="sunlabel" x="${Math.min(W - 52, Math.max(52, lx))}" y="${ys(hours[best].pvW) - 6}" text-anchor="middle">Sun ${watts(hours[best].pvW)}</text>`;
    }
    run = [];
  };
  hours.forEach((h, i) => { if (h.pvW > 15) run.push(i); else flush(); });
  flush();

  // Tank walls. The line at the top is a full battery.
  s += `<path d="M0,${top}H${W}" style="stroke:var(--grid)" stroke-width="1.5"/>`;
  if (hours.some((h) => h.battPct != null)) s += `<text class="edge" x="${W - 8}" y="${top - 6}" text-anchor="end">full</text>`;

  // Water: battery level, broken where there are no readings.
  s += '<g class="water">';
  let prev = opts.startPct ?? null, first = null, seg = [];
  const pour = () => {
    if (seg.length > 1) {
      const pts = seg.map(([px, p]) => [px, y(p)]);
      s += `<path d="M${pts[0]}${curve(pts)}V${floor}H${pts[0][0]}Z" style="fill:var(--tank)"/>`;
      if (opts.floorPct > 0) s += `<rect x="${seg[0][0]}" y="${y(opts.floorPct)}" width="${seg[seg.length - 1][0] - seg[0][0]}" height="${floor - y(opts.floorPct)}" style="fill:var(--reserve)"/>`;
    }
    seg = [];
  };
  hours.forEach((h, i) => {
    if (h.battPct == null) { pour(); prev = null; return; }
    if (!seg.length) { seg.push([x(i), prev ?? h.battPct]); first ??= [x(i), prev ?? h.battPct]; }
    seg.push([x(i + 1), h.battPct]); prev = h.battPct;
  });
  pour();
  s += '</g>';
  if (first) {
    // Keep the label wholly under water, or wholly above it.
    const from = Math.round(first[0] / bw), near = hours.slice(from, from + Math.ceil(130 / bw)).map((h) => h.battPct ?? 0);
    const low = Math.min(first[1], ...near), high = Math.max(first[1], ...near);
    const under = y(low) + 30 < y(opts.floorPct ?? 0) - 2;
    s += `<text class="pct${under ? '' : ' above'}" x="${first[0] + 14}" y="${under ? y(low) + 30 : y(high) - 9}"><tspan class="word">Battery </tspan>${Math.round(first[1])}%</text>`;
    const last = hours[hours.length - 1];
    if (opts.floorPct >= 10 && last.battPct != null && floor - y(opts.floorPct) >= 22) s += `<text class="reslabel" x="${W - 8}" y="${y(opts.floorPct) + 17}" text-anchor="end">kept in reserve, below ${Math.round(opts.floorPct)}%</text>`;
  }

  // What runs the house, hour by hour.
  const sy = floor + 6;
  hours.forEach((h, i) => {
    if (h.src) s += `<rect x="${x(i)}" y="${sy}" width="${(bw + 0.4).toFixed(1)}" height="${strip}" style="fill:var(--${h.src === 'sun' ? 'sun' : 'tank'})"/>`;
    if (h.wapda > 0.15) s += `<rect x="${x(i)}" y="${sy}" width="${(Math.min(1, h.wapda) * bw + 0.4).toFixed(1)}" height="${strip}" fill="url(#${id})"/>`;
  });

  hours.forEach((h, i) => {
    if (h.hour % 6 || x(i) < 18 || x(i) > W - 22) return;
    s += `<text x="${x(i)}" y="${H - 8}" text-anchor="middle"${h.hour === 0 ? ' font-weight="700"' : ''}>${h.hour === 0 && h.midnight ? h.midnight : clock(h.hour)}</text>`;
  });
  s += `<line class="cursor" y1="${sunTop - 6}" y2="${sy + strip}" visibility="hidden"/></svg>`;
  const keep = el.querySelector('input')?.value;
  el.innerHTML = `${s}<input type="range" min="0" max="${hours.length - 1}" step="1" value="0" aria-label="Choose an hour">`;
  el.style.setProperty('--bw', `${bw}px`);
  el.style.setProperty('--floor', `${floor}px`);
  el.classList.toggle('fill', !!opts.fill);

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
  if (keep !== undefined && el.dataset.picked && +keep < hours.length) { input.value = keep; pick(); }
}

let timer;
addEventListener('resize', () => { clearTimeout(timer); timer = setTimeout(() => drawn.forEach(([h, o], el) => tank(el, h, { ...o, fill: false })), 120); });
