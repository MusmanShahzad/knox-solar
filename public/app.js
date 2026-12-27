// Knox Solar. The same page runs in a browser and inside the Android app. All outside text goes through esc().
import { clock, moonPhase, skyColor, skyGlyph, skyWords, timeline, timelineSkeleton, watts } from './chart.js';
import { createSetup } from './setup.js';
import { flowPicture, flowSkeleton, flowWords, icon } from './flow.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const rs = (v) => `Rs ${Math.round(v).toLocaleString('en-PK')}`;
// Keep a number and its unit on one line.
const nb = (s) => String(s).replace(/(\d) (kWh|kW|W|am|pm|min)\b/g, '$1\u00a0$2').replace(/Rs (\d)/g, 'Rs\u00a0$1');
const hm = (s) => { const [h, m] = s.split(':').map(Number); return clock(h % 24, m); };
const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* storage full or blocked */ } },
};

// Opening: the full animation the first time, a brief one afterwards. Nothing else opens over it.
const splashDone = new Promise((done) => {
  const el = document.getElementById('splash');
  if (!el) return done();
  const full = !store.get('toured') && !matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!full) el.classList.add('quick');
  setTimeout(() => { el.classList.add('gone'); setTimeout(() => { el.remove(); done(); }, 400); }, full ? 2300 : 650);
});
const cap = window.Capacitor;
const isApp = !!cap?.isNativePlatform?.();
const Push = isApp ? cap.Plugins?.Push : null;
// Hands the address and key to the home-screen widget, and makes it redraw.
const feedWidget = () => { if (isApp && session) cap.Plugins?.Widget?.connect({ url: BASE, token: session })?.catch?.(() => {}); };

// The public server. People who run their own copy can choose it on the sign-in screen.
const HOME = 'https://knox-solar.vercel.app';
let BASE = isApp ? (store.get('server') || HOME) : '';
let session = store.get('session') || '';
for (const old of ['dashboardKey', 'serverUrl', 'lastPlan', 'plan2']) store.set(old, null); // from earlier versions
let plan = null, health = {}, alerts = [], push = { server: null, phone: null, error: '' };
let tab = 'now', dayIndex = null, trouble = null, loading = false, started = false, chat = [];
// Sub-sections inside Days, Inverter and Settings.
const SUBS = { now: ['live', 'ahead'], days: ['week', 'day', 'usage', 'records'], inverter: ['power', 'battery', 'other', 'devices', 'health'], settings: ['system', 'tuning', 'account'] };
const subs = Object.fromEntries(Object.entries(SUBS).map(([g, names]) => [g, names.includes(store.get(`sub-${g}`)) && g !== 'settings' ? store.get(`sub-${g}`) : names[0]]));
function setSub(group, name, draw = true) {
  subs[group] = name;
  if (group !== 'settings') store.set(`sub-${group}`, name);
  document.querySelectorAll(`.sub[data-group=${group}]`).forEach((el) => { el.hidden = el.dataset.sub !== name; });
  document.querySelectorAll(`.seg[data-group=${group}] button`).forEach((b) => b.setAttribute('aria-selected', String(b.dataset.sub === name)));
  if (group === 'settings') { $('settings-save').hidden = name === 'account'; $('settings').scrollTop = 0; } else if (draw) { scrollTo(0, 0); render(); if (group === 'inverter') renderInverter(); if (group === 'days' && name === 'records') loadRecords(); }
  document.querySelector(`.seg[data-group=${group}] [aria-selected=true]`)?.scrollIntoView({ block: 'nearest', inline: 'center' });
}
let otherWeek = null; // an earlier week, when one is open: { from, to, days }
let inv = null, invError = '', otherDay = null, devices = null, devError = '', alertsLoaded = false;

// Grey shapes where the content will be, while the inverter is being asked.
const sk = (w, h = 16) => `<span class="skel" aria-hidden="true" style="width:${w};height:${h}px"></span>`;
// Shapes that stand in for what is coming, so the page does not jump when it arrives.
const skChoice = () => `<div class="skcard" aria-hidden="true">${sk('64px', 26)}<div>${sk('52%', 18)}${sk('92%')}${sk('70%')}</div></div>`;
const skField = () => `<div class="skfield" aria-hidden="true">${sk('46%')}${sk('100%', 48)}</div>`;
// New content fades in once, right after its grey shapes; routine refreshes do not flicker.
function arrive() { document.body.classList.add('fresh'); setTimeout(() => document.body.classList.remove('fresh'), 520); }
const readoutSkeleton = () => `<div class="rd-top">${sk('34px', 34)}<b>${sk('7em', 18)}</b></div><dl class="rd-nums">${[0, 1, 2].map(() => `<div>${sk('60%', 12)}${sk('80%', 20)}</div>`).join('')}</dl>`;
const skRows = (n) => Array.from({ length: n }, () => `<li aria-hidden="true">${sk('64px')}<div>${sk('70%', 18)}${sk('94%')}</div></li>`).join('');
const FILLED = ['today-chart', 'today-readout', 'week-title', 'week-body', 'usage-day', 'review', 'day-outages', 'use', 'use-title', 'use-words', 'use-details', 'todo', 'sun', 'week', 'day-title', 'day-facts', 'day-flow', 'day-wapda', 'day-loads', 'alerts', 'power', 'faults', 'device', 'readings', 'devices', 'set-power', 'set-battery', 'set-other', 'look-power', 'look-battery', 'look-other'];
function skeletonDay() {
  $('day-title').innerHTML = sk('56%', 26); $('day-facts').innerHTML = sk('100%') + sk('78%');
  $('day-flow').hidden = false; $('day-flow').innerHTML = flowSkeleton();
  $('day-head').hidden = $('day-chart').hidden = false; $('day-chart').innerHTML = timelineSkeleton(); $('day-readout').hidden = false; $('day-readout').innerHTML = readoutSkeleton();
  $('day-wapda').innerHTML = skRows(2); $('day-loads').innerHTML = skRows(2); $('day-outages').innerHTML = skRows(1);
}
function skeletons() {
  $('today-block').hidden = false; $('today-chart').innerHTML = timelineSkeleton(); $('today-readout').innerHTML = readoutSkeleton();
  $('use-block').hidden = $('sun-block').hidden = $('forecast-block').hidden = false;
  $('use-title').innerHTML = sk('62%', 26); $('use').innerHTML = flowSkeleton(); $('use-words').innerHTML = sk('72%'); $('use-details').innerHTML = '';
  $('forecast').innerHTML = timelineSkeleton(); $('forecast-readout').innerHTML = readoutSkeleton();
  $('week-title').innerHTML = sk('70%', 24); $('week-body').innerHTML = sk('90%'); $('week-name').innerHTML = sk('7em', 22);
  $('todo').innerHTML = skRows(2); $('sun').innerHTML = sk('100%', 38) + sk('100%', 38) + sk('100%', 38);
  $('week').innerHTML = [70, 110, 85, 140, 60, 120, 95].map((h) => sk('auto', h)).join('');
  $('review').innerHTML = `<ul class="review">${skRows(3)}</ul>`;
  skeletonDay();
}

// Talking to the server
class SignedOut extends Error {}
class Unreachable extends Error {}
/** The answer to a question asked of another account or another inverter: nobody is waiting for it any more. */
class Stale extends Error {}
// Raised at each sign-out and each change of inverter.
let epoch = 0;
const within = (ms) => { if (AbortSignal.timeout) return AbortSignal.timeout(ms); const c = new AbortController(); setTimeout(() => c.abort(), ms); return c.signal; }; // older phones
async function api(path, { method = 'GET', body, timeout = 25000 } = {}) {
  let res;
  const asked = epoch;
  try {
    res = await fetch(BASE + path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: session ? { Authorization: `Bearer ${session}` } : {}, signal: within(timeout) });
  } catch { if (asked !== epoch) throw new Stale(); throw new Unreachable("Can't reach the planner."); }
  const out = await res.json().catch(() => ({}));
  if (asked !== epoch) throw new Stale();
  if (res.status === 401) throw new SignedOut(out.error);
  if (!res.ok) throw new Error(out.error || `The planner answered with error ${res.status}.`);
  return out;
}

// Dates, relative to the planner's clock rather than the phone's
const noon = (d) => new Date(`${d.slice(0, 10)}T12:00:00Z`);
const daysFrom = (d) => Math.round((noon(d) - noon(plan.generatedAt)) / 864e5);
const dateFmt = (d, o) => noon(d).toLocaleDateString('en-GB', { timeZone: 'UTC', ...o });
function dayName(d) {
  const n = daysFrom(d);
  return n === 0 ? 'Today' : n === 1 ? 'Tomorrow' : n === -1 ? 'Yesterday' : dateFmt(d, { weekday: 'long' });
}

// Header: one sentence that answers the question for the section you are in
function header() {
  let placeAction = false;
  let h, action = null, state = plan?.hero.state ?? 'waiting';
  if (tab === 'days' && plan) h = daysHeadline();
  else if (tab === 'alerts') h = alertsHeadline();
  else if (tab === 'inverter') h = inverterHeadline();
  else if (tab === 'ask') h = { title: 'Ask about your solar', body: 'Claude answers from your own readings and forecast.' };
  else if (plan) h = plan.hero;
  else h = { title: 'Reading your inverter', body: 'This takes a few seconds.' };

  if (trouble) {
    state = 'stale';
    h = trouble;
  } else if (tab === 'now' && plan?.needsSetup.length) {
    h = { title: plan.hero.title, body: 'Add your panel and battery size to see how long the battery will last.' };
    action = ['Add your system', openSettings];
  } else if (tab === 'now' && plan?.weatherError) {
    const lost = /where your house is/.test(plan.weatherError);
    h = { title: plan.hero.title, body: lost ? `${plan.hero.body} For a weather forecast, the app needs to know where the house is.` : `${plan.hero.body} There is no forecast: ${plan.weatherError}` };
    if (lost) placeAction = true;
    action = placeAction ? ["Use this phone's location", locateAndSave] : ['Open settings', openSettings];
  }
  document.body.dataset.state = state;
  document.body.dataset.tab = tab;
  // Only Now opens with the big answer; the other pages show it when something is wrong.
  document.body.toggleAttribute('data-hero', tab === 'now' || !!trouble || (tab === 'inverter' && !!invError && !inv));
  document.querySelector('meta[name=theme-color]').content = { wapda: '#AF3A1C', stale: '#4A5876', waiting: '#4A5876' }[state] ?? '#1B3A8C';
  document.body.toggleAttribute('data-loading', tab === 'inverter' ? !inv && !invError : tab === 'now' || tab === 'days' ? !plan && !trouble : false);
  for (const [id, text] of [['title', nb(h.title)], ['lede', nb(h.body)]]) if ($(id).textContent !== text) $(id).textContent = text;
  $('hero-action').hidden = !action;
  if (action) { $('hero-action').textContent = action[0]; $('hero-action').onclick = action[1]; }

  const l = plan?.latest;
  $('plant').textContent = plan?.plantName || 'Knox Solar';
  const ah = alertsHeadline(); $('alerts-about').textContent = ah.body ? `${ah.title}. ${ah.body}` : `${ah.title}.`;
  $('age').textContent = !l ? 'Refresh' : l.ageMin <= 1 ? 'Just now' : l.ageMin < 90 ? `${l.ageMin} min ago` : `${Math.round(l.ageMin / 60)} h ago`;
}

// Now
// One day hour by hour: the chart, and the card for the hour that is chosen on it.
function drawDay(d, chart, card) {
  const bare = !!plan.system && !plan.system.battery;
  const say = (i) => { const h = d.hours[i]; return h.samples ? `${clock(h.hour)}: battery ${h.battPct == null ? 'unknown' : `${Math.round(h.battPct)}%`}, sun ${watts(h.pvW)}, house ${watts(h.loadW)}${h.wapdaMin >= 1 ? `, WAPDA for ${Math.round(h.wapdaMin)} min` : ''}` : `${clock(h.hour)}: no readings`; };
  const pts = d.hours.map((h) => ({ hour: h.hour, pvW: h.pvW, loadW: h.loadW, battPct: h.battPct, wapda: h.wapdaMin / 60, none: !h.samples, alt: h.alt, sky: h.sky, tempC: h.tempC, date: d.date, wapdaMin: h.wapdaMin, ...(bare ? { loadW: 0, battPct: null, bare: true } : {}) }));
  timeline(chart, pts, { bare, floorPct: plan.settings.batteryFloorPct, describe: (i) => `${say(i)}${skyWords(pts[i]) ? `, ${skyWords(pts[i])}` : ''}`, onHour: (i) => readout(card, pts[i], clock(pts[i].hour)) });
}
function renderNow() {
  const hrs = plan.forecast.hours.slice(0, 24), l = plan.latest; // the chart shows a full day ahead; the advice looks further
  const say = (i) => {
    const h = hrs[i], d = dayName(h.time);
    return `${d === 'Today' ? '' : `${d} `}${clock(h.hour)}: battery ${Math.round(h.socPct)}%, sun ${watts(h.pvW)}, house ${watts(h.loadW)}${h.gridW >= 50 ? `, WAPDA ${watts(h.gridW)}` : ''}`;
  };
  const bareSys = !!plan.system && !plan.system.battery;
  $('forecast-block').hidden = !hrs.length;
  $('ahead-about').textContent = bareSys ? 'What the panels should make from now on, hour by hour.' : 'What to expect from now on: the sun, the battery and WAPDA, hour by hour.';
  $('ahead-none').hidden = !!hrs.length;
  $('ahead-none').textContent = hrs.length ? '' : plan.needsSetup.length ? 'The hours ahead need the size of your panels' + (bareSys ? '.' : ' and battery.') + ' Add them in settings and the chart appears here.' : plan.weatherError ? (/where your house is/.test(plan.weatherError) ? 'The hours ahead need the weather, and the app does not know where the house is yet. Use the button at the top, or add your city in settings.' : `The weather could not be fetched, so there is no chart of the hours ahead. ${plan.weatherError}`) : l?.battPct == null && !bareSys ? 'This inverter does not report how full the battery is, so the app cannot say how long it will last.' : 'There is no forecast right now.';
  const at = plan.location?.label;
  const sky = plan.weatherNow ? ` Right now: ${plan.weatherNow.sky.toLowerCase()}, ${plan.weatherNow.tempC}°C.` : '';
  const how = plan.learnedFrom ? ` The sun forecast is learned from ${plan.learnedFrom} hours of what your own panels gave.` : plan.forecast.outlook.length ? ' The sun forecast uses a formula until a few sunny days are on record.' : '';
  $('where').textContent = `${!at ? '' : ` The weather is for ${at === 'plant location' ? "your plant's place on the Knox map" : /^-?\d/.test(at) ? 'the location you set' : at}.`}${sky}${how}`;
  if (tab === 'now' && subs.now === 'ahead' && hrs.length) {
    const pts = hrs.map((h) => ({ hour: h.hour, pvW: h.pvW, loadW: h.loadW, battPct: h.socPct, wapda: h.gridW >= 50 ? 1 : 0, midnight: dateFmt(h.time, { weekday: 'short' }), alt: h.alt, sky: h.sky, tempC: h.tempC, date: h.time.slice(0, 10), gridW: h.gridW, ...(bareSys ? { loadW: 0, battPct: null, bare: true } : {}) }));
    timeline($('forecast'), pts, {
      startPct: bareSys ? null : l?.battPct ?? hrs[0].socPct, floorPct: plan.settings.batteryFloorPct, now: true, bare: bareSys, describe: (i) => `${say(i)}${skyWords(pts[i]) ? `, ${skyWords(pts[i])}` : ''}`, onHour: (i) => readout($('forecast-readout'), pts[i], say(i).split(': ')[0]),
    });
  }

  $('use-block').hidden = !l?.flow;
  if (l?.flow) {
    const solo = l.pvOnly, parts = (list, word) => (list?.length > 1 ? ` (${list.map((w, k) => `${word} ${k + 1}: ${watts(w)}`).join(', ')})` : '');
    $('use-title').textContent = nb(solo ? (l.pvW >= 30 ? `The panels are giving ${watts(l.pvW)}` : 'The panels are resting') : `The house is using ${watts(l.loadW)}`);
    const words = solo ? 'The sun feeds the house. What the house does not use goes to WAPDA.' : flowWords(l.flow, true);
    flowPicture($('use'), l.flow, { battPct: l.battPct, format: watts, live: true, label: words, idle: l.gridUp === false ? 'off' : solo ? 'takes the rest' : 'not used', noBattery: plan.system ? !plan.system.battery : solo, measured: { sold: l.exportW, into: l.chargeW, out: l.dischargeW } });
    $('use-words').textContent = words;
    const volts = (v, d = 1) => (v == null ? '' : `, ${v.toFixed(d)} V`);
    const batt = l.chargeW >= 15 ? `, filling at ${watts(l.chargeW)}` : l.dischargeW >= 15 ? `, giving ${watts(l.dischargeW)}` : l.chargeW == null ? '' : ', resting';
    // Only the rows this kind of system has.
    $('use-details').innerHTML = [
      ['Sun', `${watts(l.pvW)}${parts(l.strings, 'string')}`],
      ...(solo ? [] : [
        ['House', `${watts(l.loadW)}${l.loadPct == null ? '' : `, ${Math.round(l.loadPct)}% of the inverter`}${parts(l.phases, 'phase')}`],
        ['Battery', l.battPct == null ? `No level from the inverter${volts(l.battV)}` : `${l.battEst ? 'about ' : ''}${Math.round(l.battPct)}%${volts(l.battV)}${batt}${l.battEst ? ' (level judged from its voltage)' : ''}`],
        ['WAPDA', l.gridUp === false ? 'Off (load-shedding)' : l.gridW >= 15 ? `${watts(l.gridW)}${volts(l.gridV, 0)}` : l.exportW >= 15 ? `Getting ${watts(l.exportW)} from you${volts(l.gridV, 0)}` : l.gridUp ? `Available, not in use${volts(l.gridV, 0)}` : 'Not in use'],
      ]),
      ...(plan.made?.todayKwh != null ? [['Made today', `${plan.made.todayKwh.toFixed(1)} kWh, by the inverter's own count`]] : []),
      ['Reading taken', `${hm(l.ts.slice(11, 16))}${l.ts.slice(0, 10) === plan.generatedAt.slice(0, 10) ? '' : `, ${dayName(l.ts)}`}`],
    ].map(([k, v]) => row(k, nb(v))).join('');
  }

  // Today so far, under the live numbers.
  const day = plan.days?.at(-1), today = day?.date === plan.generatedAt.slice(0, 10) && day.samples ? day : null;
  $('today-block').hidden = !today;
  if (today && tab === 'now' && subs.now === 'live') drawDay(today, $('today-chart'), $('today-readout'));

  $('todo').innerHTML = plan.actions.length ? plan.actions.map((a) => {
    const [day, ...rest] = a.when.split(', ');
    const mark = a.tone === 'sun' ? '<i></i>' : a.tone === 'wapda' ? '<i class="k-wapda"></i>' : '';
    return `<li class="${esc(a.tone)}"><time><b>${esc(day)}</b>${esc(rest.join(', '))}</time><div><h3>${mark}${esc(nb(a.title))}</h3><p>${esc(nb(a.body))}</p></div></li>`;
  }).join('') : '<li class="none" style="display:block">Nothing needs changing.</li>';

  const out = plan.forecast.outlook;
  $('sun-block').hidden = !out.length;
  if (out.length) {
    const use = out[0].expectedLoadKwh, max = Math.max(use, ...out.map((d) => d.expectedSolarKwh)) * 1.02;
    $('sun').innerHTML = out.map((d) => `<div class="sunrow"><span><b>${esc(dayName(d.date))}</b>, ${esc(weatherLine(d.weather) || d.label)}</span><b>${d.expectedSolarKwh.toFixed(d.expectedSolarKwh < 10 ? 1 : 0)} kWh</b><div class="meter" aria-hidden="true"><i style="width:${(d.expectedSolarKwh / max) * 100}%"></i><u style="left:${(use / max) * 100}%"></u></div>${d.like ? `<small>Much like ${esc(dayName(d.like.date).replace(/^(Yesterday|Today)$/, (w) => w.toLowerCase()))}, when the panels made ${d.like.solarKwh.toFixed(1)} kWh.</small>` : ''}</div>`).join('')
      + `<p class="none">The dark line marks the ${use.toFixed(0)} kWh your house uses in a normal day.</p>`;
  }
}

// All time: what the panels made over the months, and their best day.
let records = null, recordsFor = '', recordsBusy = false;
const recordsKey = () => `${session}|${plan?.settings?.device ?? ''}|${plan?.plantName ?? ''}`;
function clearRecords() { $('system-sum').textContent = ''; records = null; recordsFor = ''; recordsBusy = false; for (const id of ['rec-title', 'rec-body', 'rec-months', 'rec-month', 'rec-table']) $(id).textContent = ''; $('rec-verdict').hidden = true; }
async function loadRecords() {
  const who = recordsKey();
  if (plan && records && recordsFor === who) return drawRecords();
  if (recordsBusy) return;
  recordsBusy = !!plan;
  $('rec-title').innerHTML = sk('64%', 26); $('rec-body').innerHTML = sk('80%'); $('rec-table').innerHTML = [7, 5, 8, 6].map((w) => `<div><dt>${sk('6em')}</dt><dd>${sk(`${w}em`)}</dd></div>`).join(''); $('rec-month').textContent = '';
  $('rec-months').innerHTML = [50, 70, 95, 120, 130, 125, 110, 90, 70, 50, 40, 45].map((h) => sk('auto', h)).join('');
  if (!plan) return; // asked again as soon as the readings are in
  try { records = await api('/api/records'); recordsFor = who; recordsBusy = false; drawRecords(); }
  catch (e) { recordsBusy = false; if (e instanceof Stale) return; if (e instanceof SignedOut) return signedOut(e.message); $('rec-title').textContent = 'No long-term history'; $('rec-body').textContent = e.message; $('rec-months').innerHTML = $('rec-table').innerHTML = ''; }
}
function drawRecords() {
  const r = records, kwh = (v) => `${v.toFixed(v < 100 ? 1 : 0)} kWh`, long = (d) => dateFmt(d, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }), mon = (ym, o = { month: 'long', year: 'numeric' }) => dateFmt(`${ym}-01`, o);
  if (!r.bestDay) { $('rec-title').textContent = r.filling ? 'Collecting your history' : 'No long-term history yet'; $('rec-body').textContent = r.filling ? 'The app is adding up your past days from the inverter, a few at a time. Look again in an hour.' : 'The inverter has not reported daily totals.'; $('rec-months').innerHTML = $('rec-table').innerHTML = ''; $('rec-verdict').hidden = true; return; }
  $('rec-title').textContent = nb(`Best day: ${kwh(r.bestDay[1])}`);
  $('rec-body').textContent = nb(`That was ${long(r.bestDay[0])}. The best month was ${mon(r.bestMonth[0])}, with ${kwh(r.bestMonth[1])}.${r.filling ? ` Still collecting older days: so far back to ${dateFmt(r.since, { day: 'numeric', month: 'long', year: 'numeric' })}.` : ''}`);
  panelVerdict(r);
  const max = Math.max(...r.months.map((m) => m[1])), pick = (ym) => {
    const days = r.days.filter((d) => d[0].startsWith(ym)), top = days.reduce((a, b) => (b[1] > a[1] ? b : a)), sum = days.reduce((a, d) => a + d[1], 0);
    $('rec-month').textContent = nb(`${mon(ym)}: ${kwh(sum)} over ${days.length} days, about ${kwh(sum / days.length)} a day. Best day ${dateFmt(top[0], { day: 'numeric', month: 'long' })}, ${kwh(top[1])}.`);
    document.querySelectorAll('#rec-months button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.ym === ym)));
    const row = $('rec-months'), b = row.querySelector(`button[data-ym="${ym}"]`);
    if (b) row.scrollLeft = b.offsetLeft - row.offsetLeft - (row.clientWidth - b.offsetWidth) / 2;
  };
  $('rec-months').innerHTML = r.months.map(([ym, v]) => `<button type="button" data-ym="${ym}" aria-pressed="false" aria-label="${esc(mon(ym))}, ${esc(kwh(v))}"><b>${v.toFixed(0)}</b><i style="height:${Math.max(4, (v / max) * 120)}px"></i><span>${esc(mon(ym, { month: 'short' }))}</span></button>`).join('');
  document.querySelectorAll('#rec-months button').forEach((b) => b.addEventListener('click', () => pick(b.dataset.ym)));
  pick(r.bestMonth[0]);
  const last30 = r.days.slice(-30), avg = last30.reduce((a, d) => a + d[1], 0) / last30.length, low = r.days.reduce((a, b) => (b[1] < a[1] ? b : a));
  const tariff = plan?.money?.tariffPerKwh, all = r.totalKwh ?? r.days.reduce((a, d) => a + d[1], 0);
  $('rec-table').innerHTML = [
    ['Best day', `${kwh(r.bestDay[1])}, ${dateFmt(r.bestDay[0], { day: 'numeric', month: 'long', year: 'numeric' })}`],
    ['Best month', `${kwh(r.bestMonth[1])}, ${mon(r.bestMonth[0])}`],
    ...(r.peak ? [['Most power at once', `${watts(r.peak[1])}, ${dateFmt(r.peak[0], { day: 'numeric', month: 'long', year: 'numeric' })} at ${hm(r.peak[2])}`]] : []),
    ['Lowest day', `${kwh(low[1])}, ${dateFmt(low[0], { day: 'numeric', month: 'long', year: 'numeric' })}`],
    ['Last 30 days', `about ${kwh(avg)} a day`],
    [r.totalKwh ? 'Made since it was installed' : 'Made in these months', `${kwh(all)}${tariff ? `, worth about ${rs(all * tariff)}` : ''}`],
    ...(r.made?.monthKwh != null ? [['This month, by the inverter', kwh(r.made.monthKwh)]] : []),
    ...(r.made?.yearKwh != null ? [['This year, by the inverter', `${kwh(r.made.yearKwh)}${tariff ? `, worth about ${rs(r.made.yearKwh * tariff)}` : ''}`]] : []),
    ['History starts', dateFmt(r.since, { day: 'numeric', month: 'long', year: 'numeric' })],
  ].map(([k, v]) => row(k, nb(v))).join('');
}

// Are the panels doing what panels of their size should? Judged on the best power they ever gave, against their size.
function panelVerdict(r) {
  const el = $('rec-verdict'), kw = plan?.settings?.panelKw, guessed = (plan?.assumed ?? []).includes('panelKw');
  el.hidden = !r.peak;
  if (!r.peak) return;
  const summer = (r.peaks ?? []).some(([ym]) => ['05', '06', '07', '08'].includes(ym.slice(5))), share = kw ? r.peak[1] / (kw * 1000) : 0;
  let title, body, good = null;
  if (!kw || guessed) { title = 'Add your panel size to judge the panels'; body = `The most they have given at once is ${watts(r.peak[1])}. Put the size of your panels in Settings, Your system (number of panels × watts on each), and this page will say whether that is good.`; }
  else if (!summer) { title = 'Too early to judge the panels'; body = `Their best so far is ${watts(r.peak[1])}, ${Math.round(share * 100)}% of the ${kw} kW installed, but the record has no summer month yet. Winter sun is weak, so this says little.`; }
  else if (share >= 0.7) { good = true; title = 'The panels are doing well'; body = `At their best they gave ${watts(r.peak[1])}, ${Math.round(share * 100)}% of the ${kw} kW installed. Healthy panels reach 70 to 90% on a clear summer day.`; }
  else if (share >= 0.55) { title = 'The panels are a little under what they should give'; body = `Their best was ${watts(r.peak[1])}, ${Math.round(share * 100)}% of the ${kw} kW installed. That can be dust, heat or some shade. Wash them and compare a clear day.`; }
  else { title = 'The panels have never been asked for their full power'; body = `Their best ever was ${watts(r.peak[1])}, ${Math.round(share * 100)}% of the ${kw} kW installed. Most often that is the inverter holding them back: with a full battery and a small load the sun has nowhere to go. It can also be a string not connected, shade, or a fault. To tell which: on a clear noon, with the battery below 80%, run heavy appliances and watch the Sun number. If it stays low, have the installer check both strings.`; }
  el.className = `verdict${good === true ? ' good' : good === false ? ' bad' : ''}`;
  el.innerHTML = `<h2>${esc(title)}</h2><p>${esc(nb(body))}</p>`;
}

// What the chosen hour says: a small picture of its sky, the hour and weather, then the numbers.
function readout(el, h, when) {
  const sky = skyWords(h), src = h.wapda > 0.5 ? 'wapda' : h.pvW >= h.loadW && h.pvW > 15 ? 'sun' : 'batt';
  const runs = h.none || h.bare ? '' : h.gridW >= 50 ? `On WAPDA, ${watts(h.gridW)}` : h.wapdaMin >= 1 && src !== 'wapda' ? `WAPDA for ${Math.round(h.wapdaMin)} min` : { sun: 'On sun', batt: 'On battery', wapda: 'On WAPDA' }[src];
  const cell = (k, name, v) => `<div class="${k}"><dt><i></i>${name}</dt><dd>${esc(nb(v))}</dd></div>`;
  el.innerHTML = `<div class="rd-top">${h.alt == null ? '' : `<svg viewBox="-19 -19 38 38" aria-hidden="true"><rect x="-19" y="-19" width="38" height="38" fill="${skyColor(h.alt, h.sky)}"/>${skyGlyph(h.sky, h.alt <= 0)}</svg>`}<b>${esc(nb(when))}${sky ? `<small>${esc(nb(sky.charAt(0).toUpperCase() + sky.slice(1)))}</small>` : ''}</b>${runs ? `<span class="runs ${h.gridW >= 50 || h.wapdaMin >= 1 ? 'wapda' : src}"><i></i>${esc(nb(runs))}</span>` : ''}</div>
    ${h.none ? '<p class="none">No readings this hour.</p>' : `<dl class="rd-nums">${cell('k-sun', 'Sun', watts(h.pvW))}${h.bare ? '' : cell('k-use', 'House', watts(h.loadW))}${h.battPct == null ? '' : cell('k-batt', 'Battery', `${Math.round(h.battPct)}%`)}</dl>`}`;
}
// The weather of a whole day as one small picture.
const dayKind = (w) => (!w ? null : /thunder/i.test(w.sky) ? 'storm' : /snow/i.test(w.sky) ? 'snow' : /rain/i.test(w.sky) ? 'rain' : /^fog/i.test(w.sky) ? 'fog' : /^cloudy/i.test(w.sky) ? 'cloudy' : /partly/i.test(w.sky) ? 'partly' : 'clear');
const dayIcon = (w) => `<svg class="wxi${w ? '' : ' none'}" viewBox="-14 -14 28 28" aria-hidden="true">${w ? skyGlyph(dayKind(w), false).replace('class="g-sun"', 'class="g-sun plain"') : ''}</svg>`;

// A day's weather on one line.
const weatherLine = (w) => (w ? `${w.sky.toLowerCase()}, ${w.tMax}° / ${w.tMin}°${w.rainPct >= 20 ? `, rain ${w.rainPct}%` : ''}` : '');

// Days
function daysHeadline() {
  if (otherWeek) {
    const w = otherWeek.days, grid = w.reduce((a, d) => a + d.gridKwh, 0), sun = w.reduce((a, d) => a + d.solarKwh, 0), used = w.reduce((a, d) => a + d.loadKwh, 0), price = plan.settings.tariffPerKwh;
    if (!w.some((d) => d.samples)) return { title: 'No readings that week', body: 'The inverter kept nothing from these days.' };
    const body = `The panels made ${sun.toFixed(0)} kWh and the house used ${used.toFixed(0)} kWh.`;
    if (plan.system && !plan.system.battery) return { title: `${sun.toFixed(0)} kWh from the sun that week`, body: '' };
    return { title: grid < 0.05 ? 'No WAPDA that week' : price > 0 ? `WAPDA cost ${rs(grid * price)} that week` : `${grid.toFixed(0)} units from WAPDA that week`, body };
  }
  const m = plan.money, kwh = plan.days.reduce((a, d) => a + d.gridKwh, 0);
  if (!plan.days.some((d) => d.samples)) return { title: 'No history yet', body: 'Days appear here once the inverter has reported for a while.' };
  if (plan.system && !plan.system.battery) return { title: `${plan.days.reduce((a, d) => a + d.solarKwh, 0).toFixed(0)} kWh from the sun in 7 days`, body: m ? `Worth about ${rs(plan.days.reduce((a, d) => a + d.solarKwh, 0) * m.tariffPerKwh)} at your WAPDA price.` : '' };
  if (kwh < 0.05) return { title: 'No WAPDA for 7 days', body: m ? `Solar saved you ${rs(m.weekSavedRs)}.` : 'Sun and battery carried the house the whole week.' };
  if (!m) return { title: `${kwh.toFixed(0)} units from WAPDA in 7 days`, body: 'Add your price per unit in settings to see this in rupees.' };
  return { title: `WAPDA cost ${rs(m.weekGridRs)} in 7 days`, body: `Solar saved you ${rs(m.weekSavedRs)}.${m.monthGridRs ? ` At this rate WAPDA is about ${rs(m.monthGridRs)} a month.` : ''}` };
}
function guessName(g) { const p = g.split(' / '); return p.length > 1 ? `${p.slice(0, -1).join(', ')} or ${p[p.length - 1]}` : g; }
function renderDays() {
  if (!plan.days?.length) return;
  const days = plan.days, shown = otherWeek?.days ?? days, max = Math.max(1, ...shown.map((d) => d.loadKwh));
  if (dayIndex === null || dayIndex >= days.length) dayIndex = days.length - 1;
  const short = (d, o) => dateFmt(d, o);
  $('week-name').textContent = otherWeek ? `${short(otherWeek.from, { day: 'numeric', month: 'short' })} to ${short(otherWeek.to, { day: 'numeric', month: 'short' })}` : 'Last 7 days';
  $('week-next').disabled = !otherWeek;
  $('week').innerHTML = shown.map((d, i) => {
    const grid = Math.min(d.gridKwh, d.loadKwh), own = d.loadKwh - grid;
    return `<button aria-pressed="${otherWeek ? otherDay?.date === d.date : !otherDay && i === dayIndex}" data-i="${i}" data-date="${d.date}" aria-label="${esc(otherWeek ? dateFmt(d.date, { weekday: 'long', day: 'numeric', month: 'long' }) : dayName(d.date))}${d.weather ? `, ${esc(d.weather.sky.toLowerCase())}` : ''}: used ${d.loadKwh.toFixed(1)} kilowatt hours, ${d.gridKwh.toFixed(1)} from WAPDA">
      ${dayIcon(d.weather)}<span class="bar">${grid > 0.05 ? `<i class="grid k-wapda" style="height:${(grid / max) * 100}%"></i>` : ''}<i class="own" style="height:${(own / max) * 100}%"></i></span><span class="day">${dateFmt(d.date, { weekday: 'short' })}</span></button>`;
  }).join('');
  if (tab === 'days' && subs.days === 'records' && !(records && recordsFor === recordsKey())) loadRecords(); // reopened on this page, or another inverter since
  $('week').querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
    if (otherWeek) { setSub('days', 'day'); return openDay(b.dataset.date); }
    dayIndex = +b.dataset.i; otherDay = null; $('day-pick').value = ''; delete $('day-chart').dataset.picked; setSub('days', 'day');
  }));

  const wk = daysHeadline(); $('week-title').textContent = nb(wk.title); $('week-body').textContent = nb(wk.body);
  const group = (name, cls, list) => (list.length ? `<h3>${name}</h3><ul class="review ${cls}">${list.map((r) => `<li><i></i><div><b>${esc(nb(r.title))}</b><p>${esc(nb(r.body))}</p></div></li>`).join('')}</ul>` : '');
  const rev = plan.review ?? [];
  $('review-block').hidden = !rev.length || !!otherWeek;
  $('review').innerHTML = group('Needs attention', 'bad', rev.filter((r) => !r.good)) + group('Going well', 'good', rev.filter((r) => r.good));

  $('day-pick').max = plan.generatedAt.slice(0, 10);
  const d = otherDay ?? days[dayIndex], price = plan.settings.tariffPerKwh;
  const cost = (kwh) => (price > 0 ? `, ${rs(kwh * price)}` : '');
  const otherYear = d.date.slice(0, 4) !== plan.generatedAt.slice(0, 4);
  $('day-title').textContent = otherYear ? dateFmt(d.date, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }) : daysFrom(d.date) > -2 ? `${dayName(d.date)}, ${dateFmt(d.date, { day: 'numeric', month: 'long' })}` : dateFmt(d.date, { weekday: 'long', day: 'numeric', month: 'long' });
  const has = d.samples > 0;
  const bare = plan.system && !plan.system.battery, sent = d.flow?.sunToWapda ?? 0, sky = d.weather ? `<span class="wx">Weather: ${esc(weatherLine(d.weather))}.</span>` : '';
  $('day-facts').innerHTML = !has ? 'The inverter sent no readings this day.' : nb(`${bare ? `The panels made <b>${d.solarKwh.toFixed(1)} kWh</b>.` : `The house used <b>${d.loadKwh.toFixed(1)} kWh</b>. The panels made ${d.solarKwh.toFixed(1)} kWh and WAPDA supplied <b>${d.gridKwh < 0.05 ? 'nothing' : `${d.gridKwh.toFixed(1)} kWh${cost(d.gridKwh)}`}</b>.`}${sent >= 0.05 ? ` ${sent.toFixed(1)} kWh went back to WAPDA.` : ''} ${sky}`);
  $('day-flow').hidden = !has || !d.flow;
  if (has && d.flow) flowPicture($('day-flow'), d.flow, { battPct: null, format: (v) => `${v.toFixed(1)} kWh`, live: false, label: flowWords(d.flow, false), noBattery: bare });
  $('week-about').textContent = bare ? 'Each bar is what the panels made that day. Tap a day to open it.' : 'Each bar is what the house used. Red stripes are the part that came from WAPDA. Tap a day to open it.';
  $('day-chart').hidden = $('day-readout').hidden = $('day-head').hidden = !has;
  $('usage-day').textContent = `${$('day-title').textContent}: when WAPDA ran and what used the most.`;
  $('day-prev').disabled = false; $('day-next').disabled = d.date >= plan.generatedAt.slice(0, 10);
  if (has && tab === 'days' && subs.days === 'day') drawDay(d, $('day-chart'), $('day-readout'));
  $('day-wapda').innerHTML = d.wapda.length ? d.wapda.map((w) => `<li><time><b>${hm(w.start)}</b>to ${hm(w.end)}</time><div><h3>${w.kwh.toFixed(1)} kWh${cost(w.kwh)}</h3><p>${esc(w.why)}.</p></div></li>`).join('') : `<li class="none" style="display:block">${!has ? 'No readings.' : bare ? 'This inverter does not measure WAPDA or the house.' : 'It did not run at all.'}</li>`;
  const lasted = (m) => (m >= 90 ? `${Math.round(m / 6) / 10} hours` : `${Math.round(m)} min`);
  $('outage-block').hidden = d.outages == null;
  $('day-outages').innerHTML = (d.outages ?? []).length ? d.outages.map((c) => `<li><time><b>${hm(c.start)}</b>${c.ongoing && !otherDay && d === days[days.length - 1] ? 'still off' : `to ${hm(c.end)}`}</time><div><h3>${lasted(c.minutes)} without WAPDA</h3><p>${nb(`${c.battStart != null && c.battEnd != null ? `The battery went from ${Math.round(c.battStart)}% to ${Math.round(c.battEnd)}%` : 'The battery carried the house'}${c.kwh >= 0.05 ? `, giving ${c.kwh.toFixed(1)} kWh` : ''}.`)}</p></div></li>`).join('') : `<li class="none" style="display:block">${has ? 'WAPDA did not go off.' : 'No readings.'}</li>`;
  $('day-loads').innerHTML = d.loads.length ? d.loads.map((e) => `<li><h3>${esc(guessName(e.guess))}</h3><span class="kwh">${e.kwh.toFixed(1)} kWh</span><p>${nb(`${watts(e.watts)} from ${hm(e.start)} ${e.ongoing ? 'and still running' : `to ${hm(e.end)}`}`)}. ${e.onGridPct >= 95 ? 'All on WAPDA.' : e.onGridPct >= 5 ? `${e.onGridPct}% on WAPDA.` : 'No WAPDA.'}</p></li>`).join('') + '<li class="none" style="display:block">Names are guesses from the size and length of each load.</li>' : `<li class="none" style="display:block">${has ? 'No big loads.' : 'No readings.'}</li>`;
}

// Earlier weeks, a week at a time.
async function stepWeek(by) {
  if (!plan) return;
  const today = plan.generatedAt.slice(0, 10), end = new Date(noon(otherWeek?.to ?? today)); end.setUTCDate(end.getUTCDate() + by * 7);
  const to = end.toISOString().slice(0, 10);
  if (to >= today) { otherWeek = null; return renderDays(); }
  $('week-title').innerHTML = sk('70%', 24); $('week-body').innerHTML = sk('90%'); $('week').innerHTML = [70, 110, 85, 140, 60, 120, 95].map((h) => sk('auto', h)).join('');
  $('week-prev').disabled = $('week-next').disabled = true;
  try { otherWeek = await api(`/api/week?end=${to}`, { timeout: 90000 }); arrive(); } catch (err) { $('week-prev').disabled = false; if (err instanceof Stale) return; if (err instanceof SignedOut) return signedOut(err.message); renderDays(); $('week-body').textContent = err.message; return; }
  $('week-prev').disabled = false;
  renderDays();
}
$('week-prev').addEventListener('click', () => stepWeek(-1));
$('week-next').addEventListener('click', () => stepWeek(1));

let pendingDay = null, dayAsk = 0;
async function openDay(date) {
  skeletonDay();
  $('day-pick').value = date;
  pendingDay = date;
  const mine = ++dayAsk;
  try { const got = await api(`/api/day?date=${encodeURIComponent(date)}`, { timeout: 60000 }); if (mine !== dayAsk) return; otherDay = got; pendingDay = null; delete $('day-chart').dataset.picked; arrive(); renderDays(); } catch (err) {
    if (mine !== dayAsk) return;
    pendingDay = null;
    if (err instanceof SignedOut) signedOut(err.message); else { otherDay = null; renderDays(); $('day-facts').textContent = err.message; }
  }
}
// The arrows walk through any day, not only the last seven.
function stepDay(by) {
  if (!plan) return;
  const cur = pendingDay ?? (otherDay ?? plan.days[dayIndex ?? plan.days.length - 1]).date, d = noon(cur);
  d.setUTCDate(d.getUTCDate() + by);
  const date = d.toISOString().slice(0, 10), i = plan.days.findIndex((x) => x.date === date);
  if (date > plan.generatedAt.slice(0, 10) || date < '2015-01-01') return;
  delete $('day-chart').dataset.picked;
  if (i >= 0) { dayAsk++; pendingDay = null; dayIndex = i; otherDay = null; $('day-pick').value = ''; renderDays(); } else openDay(date);
}
$('day-prev').addEventListener('click', () => stepDay(-1));
$('day-next').addEventListener('click', () => stepDay(1));
$('day-pick').addEventListener('change', (e) => { if (!e.target.value || !plan) return; if (e.target.value > plan.generatedAt.slice(0, 10)) { e.target.value = ''; $('day-facts').textContent = 'Choose a day in the past.'; return; } openDay(e.target.value); });

// Inverter: its own settings, faults and readings
const MODES = {
  battery: { name: 'Battery first', order: ['sun', 'batt', 'wapda'], what: 'Sun, then battery. WAPDA comes on only when the battery is low.', title: 'Battery before WAPDA', ask: 'The house will run on sun and battery. WAPDA comes on only when the battery is low.' },
  solar: { name: 'Solar first', order: ['sun', 'wapda', 'batt'], what: 'Sun, then WAPDA. On most models the battery waits for load-shedding.', title: 'Sun first, then WAPDA', ask: 'On most models WAPDA comes on whenever the sun is not enough, so expect to use more of it than with Battery first.' },
  feed: { name: 'Solar first, sell the spare', order: ['sun', 'wapda'], what: 'Sun, then WAPDA. Sun the house has no use for is sent to WAPDA.', title: 'Sun first, spare goes to WAPDA', ask: 'Spare sun will be sent to WAPDA. Use this only if your connection is approved for it (net metering).' },
  wapda: { name: 'WAPDA first', order: ['wapda', 'batt'], what: 'WAPDA runs the house. The battery is kept for load-shedding.', title: 'WAPDA before battery', ask: 'The house will run on WAPDA even when the battery is full, and your bill will go up. If WAPDA goes off, the battery takes over.' },
};
const CHARGE = { solaronly: 'Only the sun charges the battery', solar: 'The sun charges the battery first, then WAPDA', solarwapda: 'The sun and WAPDA charge the battery together', wapda: 'WAPDA charges the battery first' };
const power = () => inv?.controls?.find((c) => c.kind === 'power' && c.options.some((o) => MODES[o.mode]));
const chosen = (c) => c?.options.find((o) => o.value === c.value);
// Inverter settings are sorted by what they are about, one page each.
const GROUPS = ['power', 'battery', 'other'];
const groupOf = (c) => (c.kind === 'power' || c.kind === 'charge' || /priority/i.test(c.name) ? 'power' : c.role || /batt|charg|bulk|float|cut.?off|recharge/i.test(c.name) ? 'battery' : 'other');
const inGroup = (g) => (inv?.controls ?? []).filter((c) => groupOf(c) === g);
const ROLE = { return: 'Go back to the battery at', leave: 'Leave the battery for WAPDA at' };
// The inverter's own names are technical. Known settings get plain words, a line of help, and a place in the order: most useful first.
const PLAIN = [
  [/back to discharge|redischarge/, ROLE.return, 'After a spell on WAPDA, the battery takes over again once it has charged up to this.', 1],
  [/back to grid|recharge voltage|back to utility/, ROLE.leave, 'When the battery drops to this, WAPDA takes over.', 2],
  [/solar (supply|power) priority/, "Where the sun's power goes first", 'Whether the sun fills the battery before or after it runs the house.', 3],
  [/max(imum)? ac charging current|utility charging current/, 'Fastest charging from WAPDA', 'The most current WAPDA may push into the battery.', 5],
  [/max(imum)? charging current/, 'Fastest charging in total', 'The most current the sun and WAPDA together may push into the battery.', 4],
  [/buzzer|beep/, 'Beep sound', 'The beeps the inverter makes for warnings and button presses.', 1],
  [/backlight/, 'Screen light', "Keeps the inverter's screen lit.", 2],
  [/overload bypass/, 'Use WAPDA when the house asks for too much', 'Instead of shutting down, the inverter passes WAPDA straight through.', 3],
  [/overload restart/, 'Start again by itself after an overload', '', 4],
  [/temperature restart/, 'Start again by itself after overheating', '', 5],
  [/alarm on when primary source/, 'Beep when the main power source is lost', '', 6],
  [/escape to default|return to default display/, 'Screen goes back to its first page after a minute', '', 7],
  [/fault code record/, 'Keep a record of faults', '', 8],
  [/input voltage range/, 'How steady WAPDA must be', 'Wide accepts a rough supply and suits most homes. Narrow protects computers but leaves WAPDA more often.', 9],
];
const OPTION = { enable: 'On', disable: 'Off', enabled: 'On', disabled: 'Off', prohibited: 'Off', prohibit: 'Off', 'beeps off': 'Off', 'beeps on': 'On', 'timed off': 'Turns off after a while', 'always on': 'Always on', 'backlight on': 'Always on', 'backlight timing off': 'Turns off after a while', apl: 'Wide (home appliances)', ups: 'Narrow (computers)', 'battery-load-utility': 'Fill the battery first, then run the house', 'load-battery-utility': 'Run the house first, then fill the battery' };
const plain = (c) => {
  if (c.kind === 'charge') return { title: 'What charges the battery', help: 'Charging from WAPDA adds to your bill.', rank: 0 };
  const hit = PLAIN.find(([re]) => re.test(c.name.toLowerCase()));
  return hit ? { title: hit[1], help: hit[2], rank: hit[3] } : { title: c.name, help: '', rank: 50 };
};
const title = (c) => plain(c).title;
const pickList = (x) => (x.value === undefined ? skField() : `<label class="pickone">${esc(title(x))}<select data-id="${esc(x.id)}">${chosen(x) ? '' : '<option value="">The inverter did not say</option>'}${x.options.map((o) => `<option value="${esc(o.value)}"${o.value === x.value ? ' selected' : ''}>${esc(optionName(x, o))}</option>`).join('')}</select>${plain(x).help ? `<small>${esc(plain(x).help)}</small>` : ''}</label>`);
const optionName = (c, o) => (c.kind === 'power' && MODES[o.mode]?.name) || (c.kind === 'charge' && CHARGE[o.mode]) || (c.role && /^\d+(\.\d+)?$/.test(o.label) ? `${o.label} V` : OPTION[o.label.trim().toLowerCase()] ?? o.label);
function inverterHeadline() {
  const c = power(), m = MODES[chosen(c)?.mode];
  if (invError && !inv) return { title: "Can't reach the inverter", body: invError };
  if (!inv || (c && c.value === undefined)) return { title: 'Asking your inverter', body: 'This takes a few seconds.' };
  if (m) return { title: m.title, body: 'You can change what runs the house below.' };
  return { title: inv.device.online === false ? 'The inverter is offline' : 'Your inverter', body: c ? 'It did not say which power source comes first.' : '' };
}
// Faults: what each one means, how serious it is, and which settings have to do with it.
const FAULTS = [
  [/short circuit|over ?temperature|overheat/, 'bad', 'The inverter protected itself from too much current or heat.', 'Check what was switched on at that moment, and that air can move around the inverter. If it repeats with nothing heavy on, call your installer.', 'other'],
  [/overload/, 'bad', 'The house asked for more than the inverter can give.', 'Do not run two heavy appliances together.', 'other'],
  [/fan|bus|inverter fault|eeprom|relay/, 'bad', 'A part inside the inverter reported a problem.', 'Call your installer and show them this.', 'other'],
  [/voltage is too high|over ?volt|high voltage/, 'warn', 'The battery voltage went above what the inverter allows.', 'Usually a charging voltage that does not suit the battery, or a battery that cut itself off for a moment.', 'battery'],
  [/battery under|under ?volt|battery low|low battery/, 'warn', 'The battery ran very low.', 'A long time without sun or WAPDA, or a heavy load on a small battery.', 'battery'],
  [/grid|utility|mains|frequency/, 'info', 'WAPDA was outside what the inverter accepts.', 'Nothing to do unless it happens all day.', 'power'],
];
const LEVEL = { bad: 'Serious', warn: 'Worth checking', info: 'For your information' };
const FICON = { bad: '<path d="M12 3.5 21.5 20h-19z"/><path d="M12 10v4.5M12 17.3v.2"/>', warn: '<circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5M12 16.3v.2"/>', info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5.5M12 7.6v.2"/>' };
const faultKind = (text) => { const hit = FAULTS.find(([re]) => re.test(text.toLowerCase())); return hit ? { level: hit[1], means: hit[2], todo: hit[3], group: hit[4] } : { level: 'warn', means: 'The inverter reported this itself.', todo: 'If it repeats, show it to your installer.', group: 'other' }; };
const faultGroups = () => { const m = new Map(); for (const f of inv?.faults ?? []) m.set(f.text, [...(m.get(f.text) ?? []), f]); return [...m].map(([text, list]) => ({ text, list, ...faultKind(text) })).sort((a, b) => ['bad', 'warn', 'info'].indexOf(a.level) - ['bad', 'warn', 'info'].indexOf(b.level) || (b.list[0].at > a.list[0].at ? 1 : -1)); };
const whenText = (at) => (at.length > 15 ? `${plan ? dayName(at) : at.slice(0, 10)}${plan && Math.abs(daysFrom(at)) > 6 ? `, ${dateFmt(at, { day: 'numeric', month: 'long' })}` : ''} at ${hm(at.slice(11, 16))}` : at);
function faultCards() {
  if (inv.faults === null) return '<li class="none" style="display:block">Knox did not answer.</li>';
  const groups = faultGroups();
  if (!groups.length) return '<li class="none" style="display:block">The inverter has not reported any. That is how it should be.</li>';
  return groups.map((g, i) => `<li class="fault ${g.level}${g.list.some((f) => f.open) ? ' open' : ''}">
    <svg class="ficon" viewBox="0 0 24 24" aria-hidden="true">${FICON[g.level]}</svg>
    <div><p class="level">${LEVEL[g.level]}${g.list.some((f) => f.open) ? ', still active' : ''}</p><h3>${esc(g.text)}</h3>
    <p>${esc(g.means)} ${esc(g.todo)}</p>
    <p class="times"><b>${g.list.length === 1 ? 'Once' : `${g.list.length} times`}</b>${g.list.length > 1 ? ` since ${esc(dateFmt(g.list[g.list.length - 1].at, { day: 'numeric', month: 'long' }))}` : ''}. Last: ${esc(whenText(g.list[0].at))}.</p>
    <button type="button" class="text copy" data-fault="${i}">Copy the details for an expert</button></div></li>`).join('');
}
// Everything an installer or an AI assistant needs to judge the fault, as one message. No serial numbers or names.
function faultPrompt(g) {
  const val = (c) => (c.value == null ? null : `${chosen(c)?.label ?? c.value}${c.unit ? ` ${c.unit}` : ''}`);
  const related = (inv.controls ?? []).filter((c) => c.options.length !== 1 && val(c) !== null && (groupOf(c) === g.group || groupOf(c) === 'power')).map((c) => `- ${c.name}: ${val(c)}`);
  const wanted = /volt|current|capacity|power|percent|frequency|generation|temperature/i, skip = /^(id|sn|timestamp|date time)$/i;
  const readings = inv.readings.filter((r) => wanted.test(r.name) && !skip.test(r.name) && r.value !== '').map((r) => `- ${r.name}: ${r.value}${r.unit ? ` ${r.unit}` : ''}`);
  const l = plan?.latest, s = plan?.settings;
  return [
    `My solar inverter reported this fault: "${g.text}".`,
    '',
    `How often: ${g.list.length === 1 ? 'once' : `${g.list.length} times in its fault log`}${g.list.some((f) => f.open) ? ', and it is still active' : ''}.`,
    'When (inverter\'s local time):', ...g.list.slice(0, 12).map((f) => `- ${f.at}${f.until ? ` until ${f.until}` : f.open ? ' (still active)' : ''}`),
    '',
    'My system:',
    `- Hybrid solar inverter${s?.inverterKw ? `, ${s.inverterKw} kW` : ''}, monitored through a Knox / ShineMonitor Wi-Fi plug`,
    ...(s?.panelKw ? [`- Solar panels: about ${s.panelKw} kW`] : []), ...(s?.batteryKwh ? [`- Battery: about ${s.batteryKwh} kWh`] : []),
    ...(l ? ['', `Right now (reading taken ${l.ts}):`, `- House is using ${l.loadW} W${l.loadPct == null ? '' : ` (${Math.round(l.loadPct)}% of the inverter)`}`, `- Sun is giving ${l.pvW} W`, `- Battery: ${l.battPct == null ? 'unknown' : `${Math.round(l.battPct)}%`}${l.battV == null ? '' : `, ${l.battV} V`}`, `- WAPDA (grid): ${l.gridUp === false ? 'off' : `${l.gridW} W in use`}${l.gridV == null ? '' : `, ${Math.round(l.gridV)} V`}`] : []),
    ...(related.length ? ['', 'Inverter settings that have to do with it:', ...related] : []),
    ...(readings.length ? ['', 'What the inverter is measuring and how it is set:', ...readings] : []),
    '',
    'Please explain in simple words what this fault means for my setup, the most likely causes given these numbers, what I should check myself, and which settings (if any) should be changed and to what. Say clearly when I should call the installer.',
  ].join('\n');
}
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* older phones */ }
  const t = document.createElement('textarea'); t.value = text; t.style.cssText = 'position:fixed;opacity:0'; document.body.append(t); t.select();
  let ok = false; try { ok = document.execCommand('copy'); } catch { ok = false; } t.remove(); return ok;
}
$('faults').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-fault]'), g = b && faultGroups()[+b.dataset.fault];
  if (!g) return;
  b.textContent = (await copyText(faultPrompt(g))) ? 'Copied. Paste it in a chat with your installer or an AI assistant' : 'Could not copy on this phone';
  setTimeout(() => { if (b.isConnected) b.textContent = 'Copy the details for an expert'; }, 5000);
});
const row = (k, v) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`;
let invDirty = false;
function renderInverter() { invDirty = false; drawInverter(); lockControls(); }
// Redraw now, or as soon as the person has finished choosing.
const drawSoon = () => { if (busyChoosing()) invDirty = true; else renderInverter(); };
function drawInverter() {
  header();
  renderDevices();
  if (!inv) {
    const busy = !invError;
    $('readings').innerHTML = '';
    $('power').innerHTML = busy ? skChoice() + skChoice() + skChoice() : '';
    for (const g of GROUPS) { $(`set-${g}`).innerHTML = busy ? skField() + skField() : ''; $(`look-${g}`).innerHTML = ''; }
    $('faults').innerHTML = busy ? skRows(1) : ''; $('device').innerHTML = busy ? sk('100%', 30) + sk('100%', 30) + sk('100%', 30) : '';
    $('ctl-msg').textContent = '';
    $('power-block').hidden = !busy; $('readings-block').hidden = true;
    return;
  }
  $('power-block').hidden = $('readings-block').hidden = false;
  const c = power();
  const rank = ['battery', 'solar', 'feed', 'wapda'], at = (o) => (rank.includes(o.mode) ? rank.indexOf(o.mode) : 9);
  $('power').innerHTML = c && c.value === undefined ? c.options.map(skChoice).join('') : c ? [...c.options].sort((a, b) => at(a) - at(b)).map((o) => {
    const m = MODES[o.mode];
    return `<button data-id="${esc(c.id)}" data-value="${esc(o.value)}" aria-pressed="${o.value === c.value}"${c.value === undefined ? ' disabled' : ''}><span class="order" aria-hidden="true">${(m?.order ?? []).map(icon).join('')}</span><b>${esc(optionName(c, o))}${c.options.filter((x) => x.mode === o.mode).length > 1 ? ` <small>${esc(o.label)}</small>` : ''}</b><span>${esc(m?.what ?? 'A mode of this model. See its manual.')}</span></button>`;
  }).join('') : `<p class="none">${inv.controls === null ? 'Knox did not answer. Try again in a minute.' : 'This inverter or account does not allow changes over the internet. Use the buttons on the inverter.'}</p>`;
  // Every other setting, sorted onto the page it belongs to. The demo can look but not change.
  for (const g of GROUPS) {
    const all = inGroup(g).filter((x) => x !== c), edit = session === 'demo' ? all.filter((x) => x.kind) : all.filter((x) => x.level), look = all.filter((x) => !edit.includes(x) && x.options.length !== 1);
    edit.sort((x, y) => plain(x).rank - plain(y).rank);
    $(`set-${g}`).innerHTML = edit.map(pickList).join('');
    $(`look-${g}`).innerHTML = look.length ? `<h3>Shown only</h3><p class="none">These stay with your installer and the Knox app.</p><dl class="table">${look.map((x) => (x.value === undefined ? `<div><dt>${esc(x.name)}</dt><dd>${sk('56px', 14)}</dd></div>` : row(x.name, x.value === null ? 'No answer' : `${chosen(x)?.label ?? x.value}${x.unit ? ` ${x.unit}` : ''}`))).join('')}</dl>` : '';
    const empty = !edit.length && !look.length;
    document.querySelector(`.setgroup[data-set=${g}]`).hidden = empty && g === 'power';
    if (empty && g !== 'power') $(`set-${g}`).innerHTML = `<p class="none">${inv.controls === null ? 'Knox did not answer. Try again in a minute.' : 'This inverter has no settings of this kind that can be reached over the internet.'}</p>`;
  }
  $('faults').innerHTML = faultCards();
  $('system-sum').textContent = plan?.system?.summary ?? '';
  $('device').innerHTML = [['Status', inv.device.online === null ? 'Unknown' : inv.device.online ? 'Online' : 'Offline'], ['Serial number', inv.device.serial], ['Wi-Fi plug', inv.device.plug], ['Plug firmware', inv.device.firmware]].filter(([, v]) => v).map(([k, v]) => row(k, v)).join('');
  $('readings').innerHTML = inv.readings.map((x) => row(x.name, `${x.value}${x.unit ? ` ${x.unit}` : ''}`)).join('');
}
// The inverter answers one question at a time, so values fill in as they arrive.
// A change in progress, or a list being chosen from, must not be redrawn under the finger.
const busyChoosing = () => $('confirm').open || document.activeElement?.matches?.('.setlist select');
const remember = () => { if (inv && session !== 'demo') store.set('inv', JSON.stringify(inv)); };
// The inverter answers one question at a time. Values already known stay on screen while they are checked again.
async function readValues(list, mine, again = false) {
  for (const c of list) {
    if (c.asking || (!again && c.value !== undefined)) continue;
    c.asking = true;
    let v;
    try { v = (await api(`/api/control?id=${encodeURIComponent(c.id)}`, { timeout: 60000 })).value; } catch (e) { c.asking = false; if (e instanceof Stale) return; if (e instanceof SignedOut) return signedOut(e.message); v = c.value ?? null; }
    c.asking = false;
    if (inv !== mine) return;
    if (v !== c.value && !(v === null && c.value != null)) { c.value = v; drawSoon(); }
  }
  if (inv === mine) remember();
}
// Everything about the inverter, fetched ahead of time so its pages open at once.
async function loadInverter(force = false) {
  if (inv && Date.now() - inv.at < 240_000 && !force) return;
  if (inv?.loading) return;
  if (inv) inv.loading = true;
  invError = '';
  let got;
  try { got = await api('/api/inverter', { timeout: 60000 }); } catch (e) {
    if (inv) inv.loading = false;
    if (e instanceof Stale) return; if (e instanceof SignedOut) return signedOut(e.message);
    if (!inv) { invError = e.message; renderInverter(); }
    return;
  }
  got.at = Date.now();
  // Keep the values already known: they are shown until the inverter confirms or corrects them.
  for (const c of got.controls ?? []) { const was = inv?.controls?.find((x) => x.id === c.id); if (was && was.value != null) c.value = was.value; }
  if (!inv) arrive();
  inv = got;
  drawSoon();
  const mine = inv, c = power(), open = GROUPS.includes(subs.inverter) ? inGroup(subs.inverter) : [], rest = (inv.controls ?? []).filter((x) => x.options.length !== 1);
  // The header's answer first, then the page that is open, then what can be changed, then the rest.
  await readValues([...new Set([...(c ? [c] : []), ...open, ...rest.filter((x) => x.level), ...rest])], mine, true);
}


// One line about an inverter, for telling several apart.
const glance = (d, g) => (d.now ? `${d.now.battPct == null ? '' : `Battery ${Math.round(d.now.battPct)}%, `}house ${watts(d.now.loadW)}, ${d.now.source === 'wapda' ? 'on WAPDA' : d.now.source === 'solar' ? 'on the sun' : 'on battery'}${d.now.ageMin > 45 ? ', old reading' : ''}` : g.online === false ? 'Offline' : 'No reading yet');
const allInverters = () => (devices ?? []).flatMap((p) => p.plugs.flatMap((g) => g.inverters.map((d) => ({ d, g, p }))));
// The quick chooser behind the house name.
function renderSwitcher() {
  const all = allInverters(), live = all.filter((x) => x.d.now);
  $('devs-list').innerHTML = !devices ? (devError ? `<li><span>${esc(devError)}</span></li>` : `<li aria-hidden="true">${sk('60%', 18)}${sk('90%')}</li>`) : all.length ? all.map(({ d, g, p }) => `<li class="${d.current ? 'here' : ''}"><button type="button" class="row" data-key="${esc(d.key)}"${d.current ? ' disabled' : ''}><span><b>${esc(g.name && g.name !== g.plug ? g.name : p.name || 'Inverter')}</b><span class="state">${esc(nb(glance(d, g)))}</span><span class="state">Inverter ${esc(d.serial)}</span></span>${d.current ? '<em>Showing</em>' : '<span class="text">Show</span>'}</button></li>`).join('') : '<li><span>No inverter on this account yet.</span></li>';
  const sum = (k) => live.reduce((a, x) => a + x.d.now[k], 0);
  $('devs-all').textContent = live.length > 1 ? nb(`All ${live.length} together: sun ${watts(sum('pvW'))}, house ${watts(sum('loadW'))}, WAPDA ${watts(sum('gridW'))}.`) : all.length === 1 ? 'This account has one inverter. More appear here when you add a Wi-Fi plug.' : '';
  $('devs-add').hidden = session === 'demo';
}
async function switchTo(key) {
  try { await api('/api/device', { method: 'PUT', body: { key }, timeout: 60000 }); } catch (err) {
    if (err instanceof Stale) return; if (err instanceof SignedOut) return signedOut(err.message);
    devError = err.message; devices = null; renderDevices(); return renderSwitcher();
  }
  // Everything on screen belongs to the other inverter: start again.
  epoch++; loading = false; loadAgain = false; changing = false;
  plan = null; inv = null; devices = null; otherDay = null; otherWeek = null; dayIndex = null; pendingDay = null; store.set('plan', null); store.set('inv', null);
  clearRecords();
  if ($('devs').open) $('devs').close();
  render(); renderInverter(); feedWidget();
  await Promise.all([load(true), loadInverter(), loadDevices()]);
}
document.addEventListener('focusout', (e) => { if (invDirty && e.target.matches?.('.setlist select')) setTimeout(() => { if (invDirty && !busyChoosing()) renderInverter(); }, 0); });
$('confirm').addEventListener('close', () => setTimeout(() => { if (invDirty && !busyChoosing()) renderInverter(); }, 0));
$('plant-btn').addEventListener('click', () => { renderSwitcher(); $('devs').showModal(); loadDevices(true).then(renderSwitcher); });
$('devs-close').addEventListener('click', () => $('devs').close());
$('devs-add').addEventListener('click', () => { $('devs').close(); setSub('inverter', 'devices', false); show('inverter'); setup.add(); });
$('devs-list').addEventListener('click', (e) => { const b = e.target.closest('button[data-key]'); if (b) { b.disabled = true; switchTo(b.dataset.key); } });

// Every plug and inverter on the Knox account
function renderDevices() {
  const el = $('devices');
  $('add-plug').hidden = session === 'demo';
  if (!devices) { el.innerHTML = devError ? `<p class="none">${esc(devError)}</p>` : sk('100%', 86); return; }
  const many = devices.length > 1;
  el.innerHTML = devices.map((p) => `${many ? `<h3>${esc(p.name || 'Plant')}</h3>` : ''}<ul class="devices">${p.plugs.length ? p.plugs.map((g) => `<li class="${g.inverters.some((d) => d.current) ? 'here' : ''}">
    <div><b>${esc(g.name && g.name !== g.plug ? g.name : 'Wi-Fi plug')}</b><span>${esc(g.plug)}${g.online === null ? '' : g.online ? ', online' : ', offline'}</span>${session === 'demo' ? '' : `<button type="button" class="text inline" data-plug="${esc(g.plug)}">${g.online === false ? 'Get it back online' : 'Wi-Fi and name'}</button>`}</div>
    ${g.inverters.length ? g.inverters.map((d) => `<div class="inv"><span>Inverter ${esc(d.serial)}</span>${d.current ? '<em>Showing now</em>' : `<button class="text inline" data-key="${esc(d.key)}">Show this one</button>`}<span class="glance">${esc(nb(glance(d, g)))}</span></div>`).join('') : '<div class="inv"><span>No inverter seen behind this plug yet. A new plug can take 15 minutes.</span></div>'}</li>`).join('') : '<li><span>No Wi-Fi plug on this plant yet.</span></li>'}</ul>`).join('') || '<p class="none">Knox lists no plant on this account.</p>';
}
async function loadDevices(force = false) {
  if (devices && !force) return;
  try { devices = (await api('/api/devices', { timeout: 60000 })).plants; devError = ''; } catch (e) { if (e instanceof Stale) return; if (e instanceof SignedOut) return signedOut(e.message); devError = e.message; }
  renderDevices();
}
$('devices').addEventListener('click', (e) => { const b = e.target.closest('button[data-key]'); if (b) { b.disabled = true; switchTo(b.dataset.key); } });
const setup = createSetup({
  $, esc, api, port: isApp ? cap.Plugins?.Plug ?? null : null, signedOut, confirmFirst,
  kind: (e) => (e instanceof SignedOut ? 'out' : e instanceof Unreachable ? 'away' : e instanceof Stale ? 'stale' : ''),
  changed: () => { devices = null; loadDevices(true).then(renderSwitcher); },
  join: (pn) => { $('join-form').elements.plug.value = pn; $('join-msg').textContent = 'The plug has your Wi-Fi details. Now make the account.'; $('join-form').elements.user.focus(); },
});
$('add-plug').addEventListener('click', () => setup.add());
$('devices').addEventListener('click', (e) => { const b = e.target.closest('button[data-plug]'), g = b && devices?.flatMap((p) => p.plugs).find((x) => x.plug === b.dataset.plug); if (g) setup.manage(g); });
function confirmFirst(title, body, yes) {
  $('confirm-title').textContent = title; $('confirm-body').textContent = body; $('confirm-yes').textContent = yes;
  $('confirm').returnValue = '';
  // The sheet rises under the finger that asked for it: its "yes" wakes a moment later, and the safe answer has the focus.
  const from = document.activeElement, id = from?.dataset?.id, value = from?.dataset?.value;
  $('confirm-yes').disabled = true;
  $('confirm').showModal();
  $('confirm-no').focus();
  setTimeout(() => { $('confirm-yes').disabled = false; }, 800);
  return new Promise((done) => $('confirm').addEventListener('close', () => {
    // Back to where the person was, also when the list was redrawn meanwhile.
    setTimeout(() => (from?.isConnected ? from : id ? [...document.querySelectorAll('[data-id]')].find((b) => b.dataset.id === id && (value === undefined || b.dataset.value === value)) : null)?.focus?.({ preventScroll: true }), 0);
    done($('confirm').returnValue === 'yes');
  }, { once: true }));
}
$('confirm-yes').addEventListener('click', () => { if (!$('confirm-yes').disabled) $('confirm').close('yes'); });
$('confirm-no').addEventListener('click', () => $('confirm').close(''));
let changing = false;
const lockControls = () => { if (changing) document.querySelectorAll('#power button,.setlist select').forEach((b) => { b.disabled = true; }); };
async function change(id, value) {
  const c = inv?.controls?.find((x) => x.id === id), o = c?.options.find((x) => x.value === value), msg = $('ctl-msg');
  if (!o || o.value === c.value || changing) return;
  const name = optionName(c, o), m = c.kind === 'power' ? MODES[o.mode] : null;
  const was = chosen(c) ? optionName(c, chosen(c)) : 'unknown';
  const risk = c.role === 'return' ? 'A lower value lets the battery take over sooner after a spell on WAPDA. If the inverter starts switching back and forth, set it higher again.'
    : c.role === 'leave' ? 'A lower value uses more of the battery before WAPDA comes on, and drains it deeper. Check what your battery allows.'
    : /current/i.test(c.name) ? 'More current than your battery or wiring is made for can damage them.'
    : 'This changes the setting on the inverter itself.';
  const ask = c.level === 'advanced'
    ? [`Change “${title(c)}”?`, `From ${was} to ${name}. ${risk}`, `Set to ${name}`]
    : [c.kind === 'power' && c === power() ? `Switch to ${name}?` : `Change to “${name}”?`, `${m ? m.ask : c.kind === 'charge' && o.mode && o.mode !== 'solaronly' ? 'Charging from WAPDA adds to your bill.' : 'This changes the setting on the inverter itself.'}${c.kind === 'power' ? ' Lights may flicker for a moment.' : ''}`, c.kind === 'power' ? `Switch to ${name}` : 'Change it'];
  if (!(await confirmFirst(...ask))) return renderInverter();
  changing = true; lockControls();
  // The list may be replaced by a fresh one while the inverter is being told: the answer goes on the control as it is then.
  const now = () => inv?.controls?.find((x) => x.id === id);
  msg.className = 'note'; msg.textContent = 'Telling the inverter. This can take up to a minute.';
  try {
    const r = await api('/api/control', { method: 'PUT', body: { id, value }, timeout: 115000 });
    const cur = now(); if (cur) cur.value = r.confirmed ? r.value : null; remember();
    msg.textContent = r.confirmed ? (c.kind === 'power' && c === power() ? `Done. The inverter is now set to ${name}.` : `Done. “${title(c)}” is now ${name}.`) : 'The inverter has not answered yet, so the change may or may not have worked. Look again in a minute.';
    if (!r.confirmed && inv) inv.at = 0;
  } catch (e) {
    changing = false;
    if (e instanceof Stale) return; if (e instanceof SignedOut) return signedOut(e.message);
    msg.className = 'formerror';
    msg.textContent = e instanceof Unreachable ? 'No answer. The change may still have worked: look again in a minute.' : e.message;
    if (e instanceof Unreachable && inv) inv.at = 0;
  }
  changing = false;
  renderInverter();
}
$('power').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) change(b.dataset.id, b.dataset.value); });
document.querySelectorAll('.setlist').forEach((el) => el.addEventListener('change', (e) => { if (e.target.value) change(e.target.dataset.id, e.target.value); }));
$('go-switch').addEventListener('click', () => { setSub('inverter', 'power', false); show('inverter'); });

// Alerts and phone push
function alertsHeadline() {
  const day = plan?.generatedAt.slice(0, 10), today = alerts.filter((a) => a.key !== 'test' && a.at.slice(0, 10) === day).length;
  if (!alertsLoaded) return trouble?.offline ? { title: 'Alerts are not available', body: 'They will show when the phone is online again.' } : { title: 'Checking for alerts', body: '' };
  return today ? { title: `${today} alert${today > 1 ? 's' : ''} today`, body: '' } : { title: 'No alerts today', body: 'You will hear when WAPDA takes over, the battery runs low or the inverter is overloaded.' };
}
function renderAlerts() {
  if (!alertsLoaded) { $('alerts').innerHTML = `<section>${sk('40%', 26)}<ol class="timetable">${skRows(3)}</ol></section>`; return; }
  const list = alerts.filter((a) => a.key !== 'test');
  const groups = new Map();
  for (const a of list) { const d = a.at.slice(0, 10); groups.set(d, [...(groups.get(d) ?? []), a]); }
  $('alerts').innerHTML = [...groups].map(([d, as]) => `<section><h2>${esc(plan ? dayName(d) : d)}</h2><ol class="timetable">${as.map((a) => `<li class="${esc(a.level)}"><time><b>${hm(a.at.slice(11, 16))}</b></time><div><h3>${esc(a.title)}</h3><p>${esc(nb(a.text))}</p></div></li>`).join('')}</ol></section>`).join('');
}
function renderPush() {
  const { server, phone, error } = push;
  let h = 'Phone alerts', body = '', buttons = '';
  if (session === 'demo') body = 'Sign in with your Knox account to get alerts for your own house.';
  else if (!isApp) body = 'Install the Android app to get alerts on your phone, even when it is closed.';
  else if (!Push) body = 'Alerts while the app is closed are not available on iPhone yet. The list here still shows everything the inverter reported.';
  else if (!server) body = 'Waiting for the planner.';
  else if (!server.ready) { h = 'Phone alerts are off'; body = server.problem || "This server does not send phone alerts yet."; }
  else if (!phone?.enabled) { h = 'Phone alerts are off'; body = 'Turn them on to hear from your inverter even when this app is closed.'; buttons = '<button class="solid" data-do="on">Turn on phone alerts</button>'; }
  else if (!phone.allowed) { h = 'Phone alerts are blocked'; body = 'Open your phone settings, then Apps, Knox Solar, Notifications, and allow them.'; buttons = '<button class="solid" data-do="on">Check again</button>'; }
  else { h = 'Phone alerts are on'; body = 'They arrive even when this app is closed.'; buttons = '<button class="solid" data-do="test">Send a test alert</button><button class="text" data-do="off">Turn off</button>'; }
  $('push').innerHTML = `<h2>${h}</h2><p>${esc(body)}</p>${error ? `<p class="formerror" role="alert">${esc(error)}</p>` : ''}${buttons ? `<div class="buttons">${buttons}</div>` : ''}`;
  $('push').querySelectorAll('[data-do]').forEach((b) => b.addEventListener('click', () => pushAction(b.dataset.do, b)));
}
async function registerPhone() {
  const { token } = await Push.enable(push.server.config);
  store.set('pushToken', token);
  await api('/api/push/register', { method: 'POST', body: { token, name: push.phone?.device ?? 'Phone' } });
}
async function pushAction(what, button) {
  button.disabled = true;
  push.error = '';
  try {
    if (what === 'on') await registerPhone();
    if (what === 'test') { await api('/api/push/test', { method: 'POST', body: { token: store.get('pushToken') } }); button.textContent = 'Sent. Check your notifications'; return; }
    if (what === 'off') {
      const token = store.get('pushToken');
      await Push.disable();
      store.set('pushToken', null);
      if (token) await api('/api/push/unregister', { method: 'POST', body: { token } });
    }
  } catch (e) { push.error = e.code === 'BLOCKED' ? 'Notifications are blocked. Allow them in your phone settings under Apps, Knox Solar.' : e.message; }
  try { push.phone = await Push.status(); } catch { /* keep the last known state */ }
  renderPush();
}
async function loadPush() {
  if (isApp && Push) {
    try {
      [push.server, push.phone] = await Promise.all([api('/api/push'), Push.status()]);
      // Tokens change now and then, and the server may have a fresh device list: check in once per start.
      if (session !== 'demo' && push.server.ready && push.phone.enabled && push.phone.allowed && !push.checked) { push.checked = true; await registerPhone(); }
    } catch (e) { if (!(e instanceof Unreachable || e instanceof SignedOut)) push.error = e.message; }
  }
  renderPush();
}
function markSeen() { store.set('lastAlertId', String(alerts.reduce((m, a) => Math.max(m, a.id), Number(store.get('lastAlertId')) || 0))); $('alert-dot').hidden = true; }
async function loadAlerts() {
  try { ({ alerts } = await api('/api/alerts')); } catch { return; } finally { alertsLoaded = true; }
  renderAlerts();
  if (tab === 'alerts') { markSeen(); header(); } else $('alert-dot').hidden = !alerts.some((a) => a.id > (Number(store.get('lastAlertId')) || 0) && a.key !== 'test');
}

// Ask
const SUGGEST = ['Can I run the AC this afternoon?', 'Why did WAPDA come on last night?', 'What should I switch off right now?', 'Kal solar kaisa rahega?'];
$('suggest').innerHTML = SUGGEST.map((q) => `<button type="button">${esc(q)}</button>`).join('');
$('suggest').querySelectorAll('button').forEach((b) => b.addEventListener('click', () => ask(b.textContent)));
$('ask-form').addEventListener('submit', (e) => { e.preventDefault(); ask($('ask-input').value); });
async function ask(text) {
  const q = text.trim();
  if (!q || $('ask-send').disabled) return;
  $('ask-input').value = ''; $('suggest').hidden = true; $('ask-send').disabled = true;
  const add = (cls, t) => { const el = document.createElement('p'); el.className = cls; el.dir = 'auto'; el.textContent = t; $('msgs').append(el); el.scrollIntoView({ block: 'nearest' }); return el; };
  add('q', q);
  const a = add('a', 'Reading your numbers…');
  try {
    const r = await api('/api/ask', { method: 'POST', body: { question: q, history: chat }, timeout: 120000 });
    a.innerHTML = esc(r.answer).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
    chat = [...chat, { role: 'user', content: q }, { role: 'assistant', content: r.answer }].slice(-6);
  } catch (e) { if (!(e instanceof Stale)) { a.classList.add('err'); a.textContent = e.message || 'Sign in again to do that.'; } }
  $('ask-send').disabled = false;
}

// Sections
// The bottom bar lifts the current section into a bubble over a cut-out; this tells the bar where.
function placeBubble() {
  const shown = [...document.querySelectorAll('#tabs button')].filter((b) => !b.hidden);
  $('tabs').style.setProperty('--n', shown.length);
  $('tabs').style.setProperty('--i', Math.max(0, shown.findIndex((b) => b.hasAttribute('aria-current'))));
}
function render() {
  header();
  if (tab === 'alerts') renderAlerts();
  if (!plan) { if (trouble) { for (const id of FILLED) if (!['alerts', 'power', 'faults', 'device', 'readings', 'devices'].includes(id) && !/^(set|look)-/.test(id)) $(id).textContent = ''; } else skeletons(); return; }
  if (tab === 'now') renderNow();
  if (tab === 'days') renderDays();
}
function show(name) {
  tab = name;
  store.set('tab', name);
  document.querySelectorAll('main .tab').forEach((t) => { t.hidden = t.id !== `tab-${name}`; });
  document.querySelectorAll('#tabs button').forEach((b) => (b.dataset.tab === name ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current')));
  placeBubble();
  if (name === 'alerts') { markSeen(); renderPush(); }
  scrollTo(0, 0);
  render();
  if (name === 'inverter') { $('ctl-msg').textContent = ''; renderInverter(); loadInverter(); loadDevices(); }
}
document.querySelectorAll('#tabs button').forEach((b) => b.addEventListener('click', () => show(b.dataset.tab)));

// Loading. The last good answer is kept, so the app still opens without internet.
let loadAgain = false;
async function load(force = false) {
  if (loading) { if (force) loadAgain = true; return; }
  loading = true;
  $('refresh').setAttribute('aria-busy', 'true');
  try {
    const p = await api(`/api/plan${force ? '?refresh=1' : ''}`);
    if (!p.hero) trouble = { title: 'Update the planner', body: 'The planner is older than this app and needs updating.' };
    else { if (!plan) arrive(); const first = !plan; plan = p; trouble = null; store.set('plan', JSON.stringify(p)); if (first && tab === 'inverter' && inv) drawSoon(); if (!store.get('toured') && tab === 'now') splashDone.then(() => setTimeout(() => tour(0), 500)); }
  } catch (e) {
    if (e instanceof Stale) { /* another account or inverter by now */ }
    else if (e instanceof SignedOut) signedOut(e.message);
    else {
      if (!plan) { try { plan = JSON.parse(store.get('plan') || 'null'); } catch { plan = null; } }
      const seen = plan ? ` This is what it last sent, at ${hm(plan.generatedAt.slice(11, 16))} on ${dateFmt(plan.generatedAt, { day: 'numeric', month: 'long' })}.` : '';
      trouble = e instanceof Unreachable
        ? { offline: true, title: "Can't reach the planner", body: `Check your internet connection.${seen}` }
        : { title: "Can't read the inverter", body: `${e.message}.${seen}`.replace(/\.\.+/g, '.') };
    }
  } finally { loading = false; $('refresh').removeAttribute('aria-busy'); }
  if (loadAgain) { loadAgain = false; return load(true); } // asked for while this one was on its way: its answer was already old
  render();
}
// Readings every time; the inverter's settings and faults when asked for, and every ten minutes besides.
const refresh = (force) => Promise.all([load(force), loadAlerts(), ...(force || !inv || Date.now() - inv.at > 600_000 ? [loadInverter(true)] : []), ...(force && tab === 'inverter' ? [loadDevices(true)] : [])]);
$('refresh').addEventListener('click', () => refresh(true));

// Settings
async function openSettings() {
  const f = $('settings-form');
  $('settings-msg').textContent = ''; $('guess-note').hidden = true; $('loc-note').textContent = ''; setSub('settings', 'system');
  // Open at once with grey fields; the values arrive a moment later. Nothing can be saved until they have.
  f.reset(); $('settings-save').querySelector('button').disabled = true;
  const bare = !!plan?.system && !plan.system.battery;
  f.elements.batteryKwh.closest('label').hidden = bare;
  f.classList.add('loading');
  if (!$('settings').open) $('settings').showModal();
  $('settings').scrollTop = 0;
  try {
    const s = await api('/api/settings');
    for (const el of f.elements) if (el.name) el.value = el.name === 'performanceRatioPct' ? Math.round(s.performanceRatio * 100) : (s[el.name] ?? '');
    // Empty fields are filled in from what the inverter reports; the person checks and saves.
    const g = s.suggested ?? {}, names = { inverterKw: 'inverter size', panelKw: 'panel size', batteryKwh: 'battery size', city: 'city' }, exact = [], rough = [];
    for (const k of Object.keys(names)) {
      if (g[k] === undefined || (k === 'city' ? s.city || s.latitude !== null : s[k] > 0)) continue;
      f.elements[k].value = g[k];
      (g.estimated?.includes(k) ? rough : exact).push(names[k]);
    }
    const list = (a) => (a.length > 1 ? `${a.slice(0, -1).join(', ')} and ${a.at(-1)}` : a[0]);
    $('guess-note').hidden = !exact.length && !rough.length;
    $('settings-save').querySelector('button').disabled = false;
    $('guess-note').textContent = `${exact.length ? `Filled in from your inverter: ${list(exact)}. ` : ''}${rough.length ? `Estimated from your last few days of readings: ${list(rough)}. Correct ${rough.length > 1 ? 'them' : 'it'} if you know the real size. ` : ''}Save to use ${exact.length + rough.length > 1 ? 'them' : 'it'}.`;
  } catch (e) { if (e instanceof Stale) return; if (e instanceof SignedOut) return signedOut(e.message); $('settings-msg').textContent = e.message; }
  f.classList.remove('loading');
}
// One tap from the headline: find the phone, store the rough area, fetch the forecast.
function locateAndSave() {
  const say = (t) => { $('lede').textContent = t; };
  if (!navigator.geolocation) { say('This phone does not share its location with the app. Type your city in settings instead.'); return openSettings(); }
  say('Finding where you are…');
  navigator.geolocation.getCurrentPosition(async (p) => {
    try {
      const { suggested: _s, ...mine } = await api('/api/settings');
      await api('/api/settings', { method: 'PUT', body: { ...mine, latitude: +p.coords.latitude.toFixed(2), longitude: +p.coords.longitude.toFixed(2) } });
      await load(true);
    } catch (e) { if (e instanceof Stale) return; if (e instanceof SignedOut) return signedOut(e.message); say(e.message); }
  }, (e) => { say(e.code === 1 ? 'Location is blocked. Allow it for Knox Solar in your phone settings, or type your city in settings.' : 'Could not find your location. Type your city in settings instead.'); }, { enableHighAccuracy: false, timeout: 15000, maximumAge: 600000 });
}
// The phone's own position gives a better weather forecast than a city name. Only the rough area is kept.
$('use-location').addEventListener('click', () => {
  const f = $('settings-form').elements, note = $('loc-note');
  if (!navigator.geolocation) { note.textContent = 'This phone does not share its location with the app. Type your city instead.'; return; }
  note.textContent = 'Finding where you are…';
  navigator.geolocation.getCurrentPosition((p) => {
    f.latitude.value = p.coords.latitude.toFixed(2); f.longitude.value = p.coords.longitude.toFixed(2);
    note.textContent = 'Found. Save to use it for the forecast. Only the rough area, about 1 km, is kept.';
  }, (e) => {
    note.textContent = e.code === 1 ? 'Location is blocked. Allow it for Knox Solar in your phone settings, or type your city.' : 'Could not find your location. Type your city instead.';
  }, { enableHighAccuracy: false, timeout: 15000, maximumAge: 600000 });
});

// A first walk through the app, one tap at a time.
const TOUR = [
  ['#hero', 'The answer comes first', 'This line always says what is running the house: the sun, the battery or WAPDA.'],
  ['#use-block', 'The picture', 'Moving dots show where the power is going. A thicker pipe carries more.'],
  ['.seg[data-group=now]', 'Two short pages', 'Right now shows this moment. Ahead shows the next 24 hours, so you can plan heavy appliances.'],
  ['#tabs', 'The sections', 'Days is your history. Inverter holds its settings. Alerts lists what happened while you were away.'],
  ['#plant-btn', 'Your inverter', 'Tap the name to see every inverter on your account and switch between them.'],
  ['#open-settings', 'Your details', 'Add your panel size, battery size and location here. The forecast gets better with them.'],
];
let tourAt = -1;
function tour(i) {
  if (i === 0 && (document.querySelector('dialog[open]') || !plan || tourAt >= 0)) return;
  if (i >= TOUR.length) return endTour();
  tourAt = i;
  if (i === 0) { setSub('now', 'live', false); show('now'); }
  const [sel, head, text] = TOUR[i], el = document.querySelector(sel);
  if (!el || !el.getBoundingClientRect().width) return tour(i + 1);
  $('tour').hidden = false; document.body.classList.add('touring');
  for (const el of document.querySelectorAll('.appbar, #hero, main, #tabs')) el.inert = true;
  $('tour-step').textContent = `${i + 1} of ${TOUR.length}`; $('tour-title').textContent = head; $('tour-text').textContent = text;
  $('tour-next').textContent = i === TOUR.length - 1 ? 'Done' : 'Next';
  const pinned = getComputedStyle(el).position === 'fixed' || !!el.closest('.appbar, .tabs');
  if (!pinned) scrollTo(0, Math.max(0, el.getBoundingClientRect().top + scrollY - (el.closest('.sub') ? 138 : 76))); // clear of the pinned header and page buttons
  requestAnimationFrame(() => {
    const r = el.getBoundingClientRect(), pad = 6, ring = $('tour-ring').style, card = $('tour-card'), h = card.offsetHeight;
    const top = Math.max(4, r.top - pad);
    let bottom = Math.min(innerHeight - 4, r.bottom + pad);
    const above = top - 14 - h >= 8;
    // Something taller than the screen is lit only as far as leaves room for the words.
    if (!above && bottom + 14 + h > innerHeight - 8) bottom = Math.max(top + 90, innerHeight - h - 30);
    Object.assign(ring, { top: `${top}px`, left: `${Math.max(4, r.left - pad)}px`, width: `${Math.min(innerWidth - 8, r.width + 2 * pad)}px`, height: `${bottom - top}px` });
    card.style.top = `${bottom + 14 + h <= innerHeight - 8 ? bottom + 14 : above ? top - 14 - h : innerHeight - h - 8}px`;
    $('tour-next').focus({ preventScroll: true });
  });
}
function endTour() { tourAt = -1; store.set('toured', '1'); $('tour').hidden = true; document.body.classList.remove('touring'); for (const el of document.querySelectorAll('.appbar, #hero, main, #tabs')) el.inert = false; scrollTo(0, 0); }
$('tour-next').addEventListener('click', () => tour(tourAt + 1));
$('tour-skip').addEventListener('click', endTour);
$('tour').addEventListener('keydown', (e) => { if (e.key === 'Escape') endTour(); });
$('tour-again').addEventListener('click', () => { $('settings').close(); tourAt = -1; tour(0); });
addEventListener('resize', () => { if (tourAt >= 0) tour(tourAt); });

$('settings-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const v = Object.fromEntries(new FormData(ev.target)), num = (x) => (x === '' || x == null ? null : Number(x));
  if (!(num(v.panelKw) > 0)) { $('settings-msg').textContent = 'Enter the size of your panels in kW.'; return; }
  const bare = !!plan?.system && !plan.system.battery, say = (t, name) => { $('settings-msg').textContent = t; if (name) { setSub('settings', ['latitude', 'longitude', 'batteryFloorPct', 'overloadPct', 'performanceRatioPct'].includes(name) ? 'tuning' : 'system'); ev.target.elements[name]?.focus(); } };
  if (!bare && !(num(v.batteryKwh) > 0)) return say('Enter the size of your battery in kWh.', 'batteryKwh');
  const limits = [['batteryFloorPct', 0, 90, 'The level where WAPDA takes over'], ['overloadPct', 30, 100, 'The overload warning'], ['performanceRatioPct', 30, 100, 'What your panels really give'], ['tariffPerKwh', 0, 1000, 'The price per unit'], ['panelKw', 0, 1000, 'The panel size'], ['inverterKw', 0, 1000, 'The inverter size'], ['batteryKwh', 0, 10000, 'The battery size'], ['latitude', -90, 90, 'Latitude'], ['longitude', -180, 180, 'Longitude']];
  for (const [name, lo, hi, what] of limits) { const x = num(v[name]); if (x !== null && !(x >= lo && x <= hi)) return say(`${what} must be between ${lo} and ${hi}.`, name); }
  if ((num(v.latitude) === null) !== (num(v.longitude) === null)) return say('Give both latitude and longitude, or neither.', num(v.latitude) === null ? 'latitude' : 'longitude');
  const save = $('settings-save').querySelector('button');
  if (save.disabled) return;
  save.disabled = true;
  const body = { city: v.city, performanceRatio: (num(v.performanceRatioPct) ?? 75) / 100 };
  for (const k of ['panelKw', 'batteryKwh', 'inverterKw', 'batteryFloorPct', 'overloadPct', 'tariffPerKwh', 'latitude', 'longitude']) body[k] = num(v[k]);
  try { await api('/api/settings', { method: 'PUT', body }); $('settings').close(); save.disabled = false; await load(true); } catch (e) { save.disabled = false; if (e instanceof Stale) return; $('settings-msg').textContent = e.message || 'Sign in again to do that.'; }
});
$('open-settings').addEventListener('click', openSettings);
document.querySelectorAll('.seg').forEach((seg) => seg.addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setSub(seg.dataset.group, b.dataset.sub); }));
for (const g of Object.keys(SUBS)) setSub(g, subs[g], false);
$('leave-demo').addEventListener('click', () => signedOut());
$('settings-cancel').addEventListener('click', () => $('settings').close());
$('sign-out').addEventListener('click', async () => {
  await forgetPhone();
  try { await api('/api/logout', { method: 'POST' }); } catch { /* signed out on this phone either way */ }
  signedOut();
});
$('delete-account').addEventListener('click', async () => {
  const b = $('delete-account');
  if (!b.dataset.sure) { b.dataset.sure = '1'; b.textContent = 'Tap again to delete everything'; setTimeout(() => { delete b.dataset.sure; b.textContent = 'Delete my data'; }, 5000); return; }
  try { await forgetPhone(); await api('/api/account', { method: 'DELETE' }); signedOut('Your data has been deleted from the server.'); } catch (e) { $('settings-msg').textContent = e.message || 'That did not work. Try again.'; }
});
async function forgetPhone() {
  const token = store.get('pushToken');
  store.set('pushToken', null);
  try { if (token) await api('/api/push/unregister', { method: 'POST', body: { token } }); } catch { /* the server drops it when delivery fails */ }
  try { await Push?.disable(); } catch { /* nothing to turn off */ }
}

// Signing in
function signedOut(message = '') {
  epoch++; loading = false; loadAgain = false; changing = false; pendingDay = null;
  clearRecords(); $('settings-form').reset(); $('week-prev').disabled = false;
  session = ''; plan = null; alerts = []; chat = []; trouble = null; dayIndex = null; inv = null; invError = ''; otherDay = null; otherWeek = null; devices = null; devError = ''; alertsLoaded = false;
  Object.assign(push, { server: null, phone: null, error: '', checked: false });
  for (const k of ['session', 'plan', 'inv', 'lastAlertId', 'tab']) store.set(k, null);
  $('msgs').textContent = ''; $('suggest').hidden = false;
  for (const id of FILLED) $(id).textContent = '';
  setup.close();
  if (isApp) cap.Plugins?.Widget?.disconnect?.()?.catch?.(() => {});
  if ($('settings').open) $('settings').close();
  const f = $('login-form').elements;
  f.password.value = ''; f.server.value = BASE === HOME ? '' : BASE;
  $('login-msg').textContent = message;
  joining(false);
  $('own-server').hidden = !isApp;
  splashDone.then(() => { if (!session && !$('login').open) $('login').showModal(); });
}
function address(input) {
  let v = String(input ?? '').trim();
  if (!v) return HOME;
  if (/\s/.test(v)) return null;
  if (!/^https?:\/\//i.test(v)) v = `${/\.[a-z]{2,}(:\d+)?$/i.test(v) ? 'https' : 'http'}://${v}`;
  try { const u = new URL(v); return `${u.protocol}//${u.host}`; } catch { return null; }
}
async function enter(token) {
  session = token;
  store.set('session', token);
  if (isApp) store.set('server', BASE === HOME ? null : BASE);
  $('login-form').elements.password.value = '';
  $('login').close();
  await start();
}
function joining(yes) { $('login-form').hidden = yes; $('join-form').hidden = !yes; $('login').scrollTop = 0; }
$('join-setup').addEventListener('click', () => setup.beforeAccount($('join-form').elements.plug.value));
$('to-join').addEventListener('click', () => { joining(true); $('join-wifi').hidden = !(isApp && cap.Plugins?.Plug); $('join-form').elements.plug.focus(); });
$('to-login').addEventListener('click', () => joining(false));
$('join-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const f = ev.target.elements, msg = $('join-msg');
  if (f.password.value !== f.again.value) { msg.textContent = 'The two passwords are not the same.'; return; }
  if (isApp) BASE = address($('login-form').elements.server.value) ?? HOME;
  $('join-go').disabled = true; msg.textContent = 'Asking Knox to make your account…';
  try {
    const { token } = await api('/api/signup', { method: 'POST', body: { plug: f.plug.value, user: f.user.value, password: f.password.value, email: f.email.value, zone: Intl.DateTimeFormat().resolvedOptions().timeZone }, timeout: 60000 });
    ev.target.reset(); msg.textContent = '';
    await enter(token);
  } catch (e) { msg.textContent = e instanceof Unreachable ? "Can't reach the server. The account may still have been made: try signing in." : e.message; }
  $('join-go').disabled = false;
});
$('login').addEventListener('cancel', (e) => e.preventDefault());
$('login-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const f = ev.target.elements, msg = $('login-msg');
  if (!f.user.value.trim() || !f.password.value) { msg.textContent = 'Enter your Knox username and password.'; return; }
  if (isApp) { const to = address(f.server.value); if (!to) { msg.textContent = 'That server address is not right.'; return; } BASE = to; }
  $('login-go').disabled = true; msg.textContent = 'Checking with Knox…';
  try {
    const { token } = await api('/api/login', { method: 'POST', body: { user: f.user.value, password: f.password.value, zone: Intl.DateTimeFormat().resolvedOptions().timeZone }, timeout: 60000 });
    await enter(token);
  } catch (e) { msg.textContent = e instanceof Unreachable ? "Can't reach the server. Check your internet connection." : e.message; }
  $('login-go').disabled = false;
});
$('try-demo').addEventListener('click', () => { if (isApp) BASE = HOME; enter('demo'); });

async function start() {
  if (!started) {
    started = true;
    setInterval(() => { if (!document.hidden && session) refresh(); }, 60_000);
    document.addEventListener('visibilitychange', () => { if (!session) return; if (document.hidden) feedWidget(); else { refresh(); loadPush(); } });
  }
  feedWidget();
  $('account-row').hidden = session === 'demo'; $('demo-row').hidden = session !== 'demo';
  // What this phone last knew about the inverter is shown at once, and checked in the background.
  if (!inv && session !== 'demo') { try { const kept = JSON.parse(store.get('inv') || 'null'); if (kept?.device) { kept.at = 0; kept.loading = false; for (const c of kept.controls ?? []) c.asking = false; inv = kept; } } catch { /* start without it */ } }
  // The page is drawn at once, with grey shapes where the numbers will be; what the server offers is asked meanwhile.
  const last = store.get('tab'), opened = ['days', 'alerts', 'inverter'].includes(last) ? last : 'now';
  show(opened);
  const asked = session;
  api('/api/health').then((h) => h, () => ({})).then((h) => {
    if (session !== asked) return;
    health = h;
    $('ask-tab').hidden = !health.ai || session === 'demo';
    placeBubble();
    if (last === 'ask' && health.ai && session !== 'demo' && tab === opened) show('ask');
  });
  await Promise.all([refresh(), loadPush()]);
}
if (session) start(); else signedOut();
