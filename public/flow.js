// The house as plumbing: sun and WAPDA come in on the left, the battery is a tank in the middle, the house is on the right.
// Pipes run in the colour of their source, wider for more power. Works for watts now and for kWh over a day.
const PIPES = [
  ['sunToHouse', 'M86 46H292Q314 46 314 68V92', 'sun'],
  ['sunToBattery', 'M50 80V118Q50 132 64 132H148', 'sun'],
  ['batteryToHouse', 'M212 144H276', 'batt'],
  ['wapdaToBattery', 'M50 208V170Q50 156 64 156H148', 'wapda'],
  ['wapdaToHouse', 'M86 242H292Q314 242 314 220V196', 'wapda'],
  ['sunToWapda', 'M24 76V212', 'sun'],
];
export const SUN = '<circle r="13"/><path d="M0-19V-25M0 19V25M19 0H25M-19 0H-25M13.5-13.5l4.2-4.2M-13.5 13.5l-4.2 4.2M13.5 13.5l4.2 4.2M-13.5-13.5l-4.2-4.2" fill="none" stroke-width="4" stroke-linecap="round"/>';
export const TOWER = '<path d="M-13 25L-5-14H5L13 25M-9.5 8L10.5 17M9.5 8L-10.5 17M-7-3L8.5 7M7-3L-8.5 7M-19-6H19M-14-15H14M-5-14L0-24L5-14" fill="none" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>';

export const BATT = '<rect x="-7" y="-25" width="14" height="6" rx="2"/><rect x="-16" y="-20" width="32" height="44" rx="6"/>';

/** Small stand-alone pictures for lists. */
export const icon = (k) => `<svg class="ico ico-${k}" viewBox="-28 -28 56 56" width="30" height="30" aria-hidden="true">${k === 'sun' ? SUN : k === 'wapda' ? TOWER : BATT}</svg>`;

/** `noBattery`: a system without one is drawn without one. */
export function flowPicture(el, f, { battPct, format, live, label, idle = live ? 'not used' : 'none', noBattery = false, houseLabel = 'House', measured = {} }) {
  const min = live ? 15 : 0.05, max = Math.max(...PIPES.map(([k]) => f[k] ?? 0), min);
  const on = (k) => (f[k] ?? 0) >= min;
  const sold = f.sunToWapda ?? 0;
  const sun = f.sunToHouse + f.sunToBattery + f.unused + sold, wapda = f.wapdaToHouse + f.wapdaToBattery;
  const house = f.sunToHouse + f.batteryToHouse + f.wapdaToHouse, into = f.sunToBattery + f.wapdaToBattery, out = f.batteryToHouse;
  const pipes = [...PIPES].filter(([k]) => !(noBattery && /Battery|battery/.test(k)) && (k !== 'sunToWapda' || on(k))).sort((a, b) => on(a[0]) - on(b[0])).map(([k, d, src]) => {
    if (!on(k)) return `<path class="pipe" d="${d}"/>`;
    const w = 6 + 9 * Math.sqrt(f[k] / max);
    return `<path class="pipe on p-${src}" d="${d}" stroke-width="${w.toFixed(1)}"/><path class="run" d="${d}" stroke-width="${(w * 0.42).toFixed(1)}"/>`;
  }).join('');
  const pct = battPct == null ? null : Math.max(0, Math.min(100, battPct)), h = pct == null ? 0 : (84 * pct) / 100;
  const batt = live
    ? into >= min ? `Filling, ${format(measured.into >= min ? measured.into : into)}` : out >= min ? `Giving ${format(measured.out >= min ? measured.out : out)}` : 'Resting' // the inverter's own figure where it gives one, so picture and table agree
    : `In ${format(into)}, out ${format(out)}`;
  el.innerHTML = `<svg viewBox="0 0 360 290" role="img" aria-label="${label}">
    ${pipes}
    <g class="n-sun${sun >= min ? '' : ' off'}" transform="translate(50 46)">${SUN}</g>
    <text x="90" y="30"><tspan class="who">Sun</tspan> <tspan class="num">${format(sun)}</tspan></text>
    <g class="n-wapda${wapda >= min || sold >= min ? '' : ' off'}" transform="translate(50 244)">${TOWER}</g>
    <text x="90" y="270"><tspan class="who">WAPDA</tspan> <tspan class="num">${wapda >= min ? format(wapda) : sold >= min ? `gets ${format(measured.sold >= min ? measured.sold : sold)}` : idle}</tspan></text>
    ${noBattery ? '' : `<g class="n-batt"><rect x="166" y="92" width="28" height="9" rx="3"/><rect class="shell" x="148" y="100" width="64" height="88" rx="9"/>
      ${pct == null ? '<rect class="juice faint" x="150" y="102" width="60" height="84" rx="7"/>' : `<svg x="150" y="102" width="60" height="84"><rect class="juice" y="${84 - h}" width="60" height="${h}"/></svg><text class="pct${pct < 45 ? ' low' : ''}" x="180" y="152" text-anchor="middle">${Math.round(pct)}%</text>`}</g>
    <text x="180" y="210" text-anchor="middle" class="who">${pct == null ? 'Battery' : ''}</text>
    <text x="180" y="${pct == null ? 226 : 211}" text-anchor="middle" class="small">${batt}</text>`}
    <g class="n-house"><path d="M314 86L356 120Q358 124 353 124H350V190Q350 196 344 196H284Q278 196 278 190V124H275Q270 124 272 120Z"/><text x="314" y="146" text-anchor="middle" class="who">${houseLabel}</text><text x="314" y="169" text-anchor="middle" class="num">${format(house)}</text></g>
  </svg>`;
}

/** The same picture as grey shapes, while the readings are on their way. */
export const flowSkeleton = () => `<svg class="skpic" viewBox="0 0 360 290" aria-hidden="true">
  ${PIPES.map(([, d]) => `<path class="pipe" d="${d}"/>`).join('')}
  <circle class="sk" cx="50" cy="46" r="17"/><rect class="sk" x="92" y="20" width="76" height="14" rx="7"/>
  <rect class="sk" x="148" y="96" width="64" height="92" rx="9"/><rect class="sk" x="142" y="202" width="76" height="12" rx="6"/>
  <path class="sk" d="M314 86L356 120Q358 124 353 124H350V190Q350 196 344 196H284Q278 196 278 190V124H275Q270 124 272 120Z"/>
  <rect class="sk" x="32" y="222" width="36" height="46" rx="6"/><rect class="sk" x="92" y="258" width="90" height="14" rx="7"/>
</svg>`;

/** The same picture in words. */
export function flowWords(f, live) {
  const min = live ? 15 : 0.05, on = (k) => f[k] >= min;
  const feeds = [on('sunToHouse') && 'the sun', on('batteryToHouse') && 'the battery', on('wapdaToHouse') && 'WAPDA'].filter(Boolean);
  const fills = [on('sunToBattery') && 'the sun', on('wapdaToBattery') && 'WAPDA'].filter(Boolean);
  const list = (a) => (a.length > 2 ? `${a.slice(0, -1).join(', ')} and ${a.at(-1)}` : a.join(' and '));
  const cap = (s) => s[0].toUpperCase() + s.slice(1);
  if (!feeds.length) return 'Nothing is flowing right now.';
  const run = `${cap(list(feeds))} ${feeds.length > 1 ? (live ? 'are running' : 'ran') : live ? 'is running' : 'ran'} the house`;
  const same = fills.length && list(fills) === list(feeds);
  const fill = !fills.length ? '' : same ? ` and ${live ? 'filling' : 'filled'} the battery` : `. ${cap(list(fills))} ${fills.length > 1 ? (live ? 'are filling' : 'filled') : live ? 'is filling' : 'filled'} the battery`;
  const sold = (f.sunToWapda ?? 0) >= min ? (live ? ' Spare sun is going to WAPDA.' : ' Spare sun went to WAPDA.') : '';
  return `${run}${fill}.${sold}${live && f.unused >= 50 ? ' The battery is full, so some sun is going unused.' : ''}`;
}
