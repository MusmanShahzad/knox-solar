// The guided way to add an inverter's Wi-Fi plug, or to look after one: one question on the screen at a time.
import { byBluetooth, byHotspot, plugNumber, wifiProblem } from './plug.js';

const WHY = {
  denied: "The app isn't allowed to look for nearby devices. Allow it in the phone's settings for Knox Solar, then try again.",
  'bluetooth-off': 'Bluetooth is off. Turn it on, then try again.',
  'no-bluetooth': "This phone can't use Bluetooth for this. Use the plug's own hotspot instead.",
  'scan-failed': "The phone couldn't search just now. Turn Bluetooth off and on, then try again.",
  lost: 'The connection to the plug was lost. Stand next to the inverter and try again.',
  'unknown-plug': "This plug doesn't take Wi-Fi settings over Bluetooth. Use its own hotspot instead.",
  'no-hotspot': "The phone couldn't join the plug's hotspot. Check that Wi-Fi is on, stand next to the inverter, and check the hotspot password.",
  'no-answer': "The phone reached the plug's hotspot, but the plug didn't answer. Unplug it for ten seconds, wait a minute, then try again.",
  'old-android': "This needs Android 10 or newer. Use the Knox app to set the plug's Wi-Fi.",
  'bad-password': "The hotspot password has at least 8 letters. It is usually 12345678.",
  'no-scanner': "The phone's scanner isn't available. Type the number instead.",
};
const why = (e) => WHY[e?.message] ?? WHY[e?.code] ?? WHY.lost;

/** `o`: { $, esc, api, port, signedOut, added, changed, confirmFirst, join }. `port` is null on the website. */
export function createSetup({ $, esc, api, port, signedOut, kind, changed, confirmFirst, join }) {
  const box = $('setup'), body = $('setup-body');
  let run = 0; // goes up when the sheet closes or moves on, so late answers are dropped
  let s = {}; // { pn, own, name, online, found, link, joining }

  const note = (text, good = false) => { const m = $('setup-msg'); if (m) { m.className = `formerror${good ? ' good' : ''}`; m.textContent = text; if (text) m.scrollIntoView({ block: 'nearest' }); } };
  const page = (title, html) => {
    run++;
    body.innerHTML = `<h2 tabindex="-1">${esc(title)}</h2>${html}<p class="formerror" id="setup-msg" role="status"></p>`;
    box.scrollTop = 0;
    body.querySelector('h2').focus({ preventScroll: true });
    return run;
  };
  const row = (go, title, text, extra = '') => `<button type="button" data-go="${go}"${extra}><b>${esc(title)}</b><span>${esc(text)}</span></button>`;
  const waiting = (title, text) => page(title, `<div class="working" aria-hidden="true"><i></i><i></i><i></i></div><p>${esc(text)}</p>`);
  const hangUp = async () => { const l = s.link; s.link = null; await l?.close().catch(() => {}); };
  const failed = (e) => { if (kind(e) === 'out') { box.close(); signedOut(e.message); return true; } return false; };

  function which() {
    s.link = null;
    page('Which plug?', `<p>Every inverter has a small Wi-Fi plug that sends its readings. ${port ? 'Stand next to it.' : 'Its number is printed on its label, under the QR code.'}</p>
      ${port ? `<div class="choices steps">${row('scan', 'Find it for me', 'Looks for plugs nearby over Bluetooth')}${row('label', 'Scan its QR code', 'The square code on the label')}</div>` : ''}
      <form data-form="number"><label>${port ? 'Or type its number' : 'Number on the plug'}<input name="plug" type="text" autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false" maxlength="30" value="${esc(s.pn ?? '')}"><small>14 letters and numbers, often starting with W or E</small></label>
      <div class="buttons"><button type="submit" class="solid">Continue</button></div></form>`);
  }
  async function scan(then) {
    const r = waiting('Looking for plugs', 'This takes a few seconds. Stay close to the inverter.');
    try {
      const { plugs } = await port.scan({ ms: 7000 });
      if (r !== run) return;
      plugs.sort((a, b) => b.rssi - a.rssi);
      s.found = plugs;
      if (then) return then(plugs.find((p) => p.pn === s.pn));
      if (!plugs.length) return none('No plug answered over Bluetooth', "Older plugs don't have Bluetooth. Scan or type the number on the label instead, and the app will use the plug's own hotspot.");
      page(plugs.length === 1 ? 'Is this your plug?' : 'Which one is yours?', `<p>Check the number on the plug's label.</p><div class="choices steps">${plugs.map((p) => row('found', p.pn, p.rssi > -65 ? 'Very close' : p.rssi > -80 ? 'Nearby' : 'Further away', ` data-pn="${esc(p.pn)}"`)).join('')}</div><div class="buttons"><button type="button" class="text" data-go="which">None of these</button></div>`);
    } catch (e) { if (r === run) { if (then) then(null, e); else none("The search didn't work", why(e)); } }
  }
  const none = (title, text) => page(title, `<p>${esc(text)}</p><div class="buttons"><button type="button" class="solid" data-go="which">Go back</button></div>`);
  async function label() {
    const r = run;
    try {
      const pn = plugNumber((await port.scanLabel()).text);
      if (r !== run) return;
      if (!pn) return note("That code doesn't hold a plug number. Try the code on the Wi-Fi plug itself, or type the number.");
      s.pn = pn; onWifi();
    } catch (e) { if (r === run && e?.message !== 'cancelled') note(why(e)); }
  }

  /** New plug: is Wi-Fi still to be done? */
  function onWifi() {
    if (!port) return add();
    page('Is it on your Wi-Fi yet?', `<p>Plug ${esc(s.pn)}</p><div class="choices steps">${row('wifi', 'No, connect it now', 'You need your Wi-Fi password')}${row('add', 'Yes, it is already connected', 'It already worked in the Knox app, for example')}</div>`);
  }

  async function wifi() {
    await hangUp();
    const near = s.found?.find((p) => p.pn === s.pn);
    if (near) return bluetooth(near);
    scan((p, e) => (p ? bluetooth(p) : hotspot(e ? why(e) : "The plug didn't answer over Bluetooth, so the phone will use the plug's own hotspot.")));
  }
  async function bluetooth(p) {
    const r = waiting('Connecting to the plug', 'Stay next to the inverter.');
    try {
      const link = await byBluetooth(port, p.id);
      if (r !== run) return link.close().catch(() => {});
      s.link = link; await networksPage();
    } catch (e) { if (r !== run) return; await port.close().catch(() => {}); s.found = null; hotspot(why(e)); }
  }
  function hotspot(reason) {
    page("Use the plug's hotspot", `<p>${esc(reason ?? '')}</p><p>Your phone will ask to join a network named ${esc(s.pn)}. Say yes. Your own Wi-Fi comes back afterwards.</p>
      <form data-form="hotspot"><label>Hotspot password<input name="key" type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" maxlength="63" value="12345678"><small>Leave it as it is unless the label shows another one</small></label>
      <div class="buttons"><button type="submit" class="solid">Join the plug's hotspot</button><button type="button" class="text" data-go="wifi">Try Bluetooth again</button></div></form>`);
  }
  async function joinHotspot(key) {
    const r = waiting("Joining the plug's hotspot", 'Your phone will ask for permission. This can take a minute.');
    try {
      const link = await byHotspot(port, s.pn, key);
      if (r !== run) return link.close().catch(() => {});
      s.link = link; await networksPage();
    } catch (e) { if (r !== run) return; await port.close().catch(() => {}); hotspot(why(e)); }
  }

  async function networksPage() {
    const r = waiting('Asking which Wi-Fi it can see', 'The plug lists the networks around it.');
    let list = [];
    try { list = await s.link.networks(); } catch { /* the name can be typed */ }
    if (r !== run) return;
    s.networks = list;
    choose('');
  }
  function choose(problem, name = '') {
    const list = s.networks ?? [], known = list.some((n) => n.name === name);
    page('Your Wi-Fi', `<form data-form="wifi">
      ${list.length ? `<fieldset class="nets"><legend>Networks the plug can see</legend>${list.slice(0, 12).map((n) => `<label><input type="radio" name="net" value="${esc(n.name)}"${n.name === name ? ' checked' : ''}><span>${esc(n.name)}</span><small>${n.dbm > -65 ? 'Strong' : n.dbm > -78 ? 'Fair' : 'Weak'}</small></label>`).join('')}<label><input type="radio" name="net" value=""${name && !known ? ' checked' : ''}><span>Another network</span></label></fieldset>` : ''}
      <label id="setup-ssid"${list.length && !(name && !known) ? ' hidden' : ''}>Wi-Fi name<input name="ssid" type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" maxlength="32" value="${esc(known ? '' : name)}"></label>
      <label>Wi-Fi password<input name="pass" type="password" autocomplete="off" maxlength="63"></label>
      <label class="tick"><input type="checkbox" name="show"><span>Show the password</span></label>
      <p class="none">Plugs only use 2.4 GHz Wi-Fi. If your router also has a 5 GHz name, choose the other one. The password goes straight to the plug: this app doesn't keep it or send it to its server.</p>
      <div class="buttons"><button type="submit" class="solid">Connect the plug</button></div></form>`);
    if (problem) note(problem);
  }
  async function send(name, pass) {
    const link = s.link;
    if (!link) return hotspot(WHY.lost);
    const r = waiting(`Connecting to ${name}`, 'This can take up to a minute. Keep the phone next to the plug.');
    let how;
    try { how = await link.join(name, pass); } catch (e) { how = e; }
    if (r !== run) return;
    if (how === 'wrong') return choose("The plug couldn't join. The password is probably wrong. Type it again.", name);
    if (how === 'refused') return choose("The plug didn't accept that name or password. Check both and try again.", name);
    await hangUp(); // the phone needs its own internet back
    if (r !== run) return;
    if (how instanceof Error) return page('The connection was lost', `<p>${esc(why(how))}</p><div class="buttons"><button type="button" class="solid" data-go="wifi">Try again</button></div>`);
    s.joined = how;
    if (s.own) return watch();
    if (s.join) { box.close(); return join(s.pn); }
    add(how === 'online' ? 'The plug is on your Wi-Fi.' : 'The plug has your Wi-Fi details.');
  }

  function add(good) {
    page('Give it a name', `<p>${good ? `${esc(good)} ` : ''}Adding plug ${esc(s.pn)} to your Knox account. It shows in the Knox app too.</p>
      <form data-form="add"><label>Name<input name="name" type="text" autocomplete="off" maxlength="40" placeholder="Roof inverter"><small>Optional</small></label>
      <div class="buttons"><button type="submit" class="solid">Add to my account</button></div></form>`);
  }
  async function sendAdd(name, button) {
    const r = run; button.disabled = true; note('Asking Knox…');
    try {
      await api('/api/plug', { method: 'POST', body: { plug: s.pn, name }, timeout: 60000 });
      changed(); if (r === run) { s.own = true; s.fresh = true; watch(); }
    } catch (e) { if (r !== run || kind(e) === 'stale' || failed(e)) return; button.disabled = false; note(kind(e) === 'away' ? 'No answer. The plug may still have been added: look at the list in a minute.' : e.message); }
  }

  /** Waits for the plug to report in to Knox. */
  async function watch() {
    const r = waiting('Waiting for the plug', 'It is starting up and calling Knox. This usually takes a minute or two.');
    for (let k = 0; k < 18; k++) {
      await new Promise((d) => setTimeout(d, k ? 10000 : 1500));
      if (r !== run) return;
      try {
        const { online } = await api(`/api/plug?plug=${encodeURIComponent(s.pn)}`, { timeout: 30000 });
        if (r !== run) return;
        // After a change of Wi-Fi, Knox can go on showing the old connection for a little while.
        if (online && (s.fresh || s.joined === 'online' || k >= 6)) { changed(); return page('The plug is online', `<p>${s.fresh ? 'All done. A new inverter can take 15 minutes to show its first readings.' : 'All done. Readings start again within a few minutes.'}</p><div class="buttons"><button type="button" class="solid" data-go="close">Done</button></div>`); }
      } catch (e) { if (r !== run || kind(e) === 'stale' || failed(e)) return; }
    }
    changed();
    page("It isn't online yet", `<p>Knox hasn't heard from the plug. The usual reasons are a wrong Wi-Fi password, a 5 GHz network, or a router that is too far away.</p>
      <div class="buttons">${port ? '<button type="button" class="solid" data-go="wifi">Set the Wi-Fi again</button>' : ''}<button type="button" class="text" data-go="watch">Keep waiting</button></div>`);
  }

  function manage() {
    page(s.name || 'Wi-Fi plug', `<p>Plug ${esc(s.pn)}${s.online === null ? '' : s.online ? ', online' : ', offline'}</p>
      ${s.online === false ? "<p>Knox can't hear from this plug, so readings and alerts have stopped. Check that the inverter and your internet are on. If you changed your router or its password, connect the plug again below.</p>" : ''}
      <div class="choices steps">${port ? row('wifi', s.online === false ? 'Connect it to Wi-Fi' : 'Change its Wi-Fi', 'New router, or a new password. Stand next to the inverter') : ''}
      ${row('name', 'Rename it', 'The name shows in the Knox app too')}${s.online === false ? '' : row('restart', 'Restart the plug', 'Helps when readings are stuck. The house stays on')}</div>
      ${port ? '' : '<p class="none">To change its Wi-Fi, use the Knox Solar app for Android next to the inverter.</p>'}`);
  }
  function rename() {
    page('Rename it', `<form data-form="rename"><label>Name<input name="name" type="text" autocomplete="off" maxlength="40" value="${esc(s.name)}"></label><div class="buttons"><button type="submit" class="solid">Save the name</button></div></form>`);
  }
  async function sendRename(name, button) {
    const r = run; button.disabled = true; note('Saving…');
    try { await api('/api/plug', { method: 'PUT', body: { plug: s.pn, name }, timeout: 60000 }); s.name = name; changed(); if (r === run) { manage(); note('Name saved.', true); } } catch (e) { if (r !== run || kind(e) === 'stale' || failed(e)) return; button.disabled = false; note(kind(e) === 'away' ? "No answer. Try again." : e.message); }
  }
  async function restart() {
    const r = run;
    if (!(await confirmFirst('Restart the plug?', 'Only the Wi-Fi plug restarts. The inverter keeps running and the house stays on. Readings pause for a few minutes.', 'Restart the plug')) || r !== run) return;
    note('Asking the plug…');
    try { await api('/api/plug/restart', { method: 'POST', body: { plug: s.pn }, timeout: 60000 }); if (r === run) note('The plug is restarting. Readings come back in a few minutes.', true); } catch (e) { if (r !== run || kind(e) === 'stale' || failed(e)) return; note(kind(e) === 'away' ? 'No answer. The plug may still be restarting.' : e.message); }
  }

  const GO = { which, scan: () => scan(), label, wifi, add: () => add(), name: rename, restart, watch, close: () => box.close() };
  body.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-go]');
    if (!b) return;
    if (b.dataset.go === 'found') { s.pn = b.dataset.pn; return onWifi(); }
    GO[b.dataset.go]();
  });
  body.addEventListener('input', () => note(''));
  body.addEventListener('change', (e) => {
    const f = e.target.form;
    if (e.target.name === 'show') f.elements.pass.type = e.target.checked ? 'text' : 'password';
    if (e.target.name === 'net') { $('setup-ssid').hidden = e.target.value !== ''; if (e.target.value === '') f.elements.ssid.focus(); else f.elements.pass.focus(); }
  });
  body.addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target.elements, b = e.target.querySelector('[type=submit]');
    switch (e.target.dataset.form) {
      case 'number': {
        const pn = plugNumber(f.plug.value) || f.plug.value.toUpperCase().replace(/[\s-]/g, '');
        if (!/^[A-Z0-9]{10,24}$/.test(pn)) return note('Enter the number printed on the Wi-Fi plug. It usually has 14 letters and numbers.');
        s.pn = pn; return onWifi();
      }
      case 'hotspot': return void joinHotspot(f.key.value.trim());
      case 'wifi': {
        const picked = e.target.querySelector('[name=net]:checked'), name = picked?.value || f.ssid.value, pass = f.pass.value, bad = wifiProblem(name, pass, s.link?.way);
        return bad ? note(bad) : void send(name, pass);
      }
      case 'add': return void sendAdd(f.name.value.trim(), b);
      case 'rename': return void sendRename(f.name.value.trim(), b);
    }
  });
  $('setup-close').addEventListener('click', () => box.close());
  box.addEventListener('close', () => { run++; hangUp(); if (port) port.close().catch(() => {}); s = {}; body.textContent = ''; }); // the typed password goes with it

  return {
    /** A plug that isn't on the account yet. */
    add() { s = {}; which(); box.showModal(); },
    /** Before there is an account: only the Wi-Fi part, then back to the form. */
    beforeAccount(pn) { s = { join: true, pn: plugNumber(pn) }; if (s.pn) { box.showModal(); wifi(); } else { which(); box.showModal(); } },
    /** A plug already on the account. */
    manage(plug) { s = { own: true, pn: plug.plug, name: plug.name === plug.plug ? '' : plug.name, online: plug.online }; manage(); box.showModal(); },
    close() { if (box.open) box.close(); },
  };
}
