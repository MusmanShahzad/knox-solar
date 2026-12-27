// Putting the inverter's Wi-Fi plug on the house's Wi-Fi. What to ask the plug and how to read its answers is here; carrying
// the messages is the phone's job (native PlugPlugin). The Wi-Fi password goes to the plug and nowhere else.

/** The plug's number, wherever it stands in a label, a QR code or something typed. */
export const plugNumber = (t) => (String(t ?? '').toUpperCase().replace(/[\s-]/g, '').match(/[A-Z]\d{17}|[A-Z]\d{13}/) ?? [''])[0];

const atLeast = (v, min) => { const a = v.split('.').map(Number), b = min.split('.').map(Number); for (let i = 0; i < Math.max(a.length, b.length); i++) { const d = (a[i] || 0) - (b[i] || 0); if (d) return d > 0; } return true; };
const after = (text, mark) => { const i = text.indexOf(mark); return i < 0 ? '' : text.slice(i + mark.length).split(/[\r\n,]/)[0].trim(); };
const status = (text, mark) => (after(text, mark).match(/^W\d{3}/) ?? [''])[0];

/** "[Home,-48],[Office, upstairs,-70]" to a list, strongest first, each name once. */
export function networks(text) {
  const best = new Map();
  for (const [, name, dbm] of String(text ?? '').matchAll(/\[([^\]]*),\s*(-?\d+)\s*\]/g)) { const n = name.trim(); if (n && !(best.get(n) >= +dbm)) best.set(n, +dbm); }
  return [...best].map(([name, dbm]) => ({ name, dbm })).sort((a, b) => b.dbm - a.dbm);
}

/** Why this network cannot be used, or ''. */
export function wifiProblem(name, password, way) {
  if (!name.trim()) return 'Choose or type your Wi-Fi name.';
  if (new TextEncoder().encode(name).length > 32) return 'A Wi-Fi name has at most 32 letters.';
  if (password.length < 8 || password.length > 63) return 'A Wi-Fi password has 8 to 63 letters.';
  if (/[\r\n\0]/.test(name + password)) return 'The name or password has a letter the plug cannot take.';
  // Over Bluetooth name and password travel in one comma-separated line of plain letters.
  if (way === 'bluetooth' && (/,/.test(name) || /[^\x20-\x7e]/.test(name + password))) return "The plug can't take commas or special letters over Bluetooth. Rename the Wi-Fi, or use the plug's hotspot instead.";
  return '';
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
/** Plugs often ignore the first question, so harmless ones are asked again. */
async function query(port, text, expect, ms = 4000) {
  for (let k = 0; k < 3; k++) { const r = (await port.ask({ text, expect, ms })).text; if (r) return r; }
  return '';
}

/** Talks to a plug over Bluetooth. `port` is the native plugin, or a pretend one in the tests. */
export async function byBluetooth(port, id, wait = pause) {
  await port.open({ id });
  const firmware = after(await query(port, 'AT+FWVER?', 'AT+FWVER:'), 'AT+FWVER:');
  return {
    way: 'bluetooth',
    networks: async () => networks(await query(port, 'AT+INTPARA49?', '49', 6000)),
    async join(name, password) {
      const words = after(await query(port, 'AT+ATVER?', 'AT+ATVER:'), 'AT+ATVER:');
      // Newer plugs take one command; older ones take the settings one by one and some then need a restart.
      const modern = words ? atLeast(words, '1.11') || (firmware && atLeast(firmware, '8.0')) : !firmware || atLeast(firmware, '8.0');
      const steps = modern ? [[`AT+WFLKAP=${name},AES,WPA2_PSK,${password}`, 'AT+WFLKAP:']]
        : [[`AT+INTPARA=41,${name}`, 'AT+INTPARA:'], [`AT+INTPARA=43,${password}`, 'AT+INTPARA:', true], ...(!firmware || /^(7|13)\./.test(firmware) ? [['AT+INTPARA=29,1', 'AT+INTPARA:']] : [])];
      // Sent once each: a setting is never repeated because its answer got lost.
      for (const [text, expect, newline] of steps) {
        const s = status((await port.ask({ text, expect, newline: !!newline, fresh: true, ms: 5000 })).text, expect);
        if (s && s !== 'W000') return 'refused';
      }
      let last = 'unsure';
      for (let k = 0; k < 12; k++) {
        await wait(2500);
        let r;
        try { r = (await port.ask({ text: modern ? 'AT+LINK?' : 'AT+INTPARA48?', expect: modern ? 'AT+LINK' : 'AT+INTPARA:48,', fresh: true, ms: 4000 })).text; } catch { return last === 'wrong' ? 'unsure' : last; } // it drops the call when it restarts
        if (!r) continue;
        if (modern) { const s = status(r.replace('AT+LINK?:', 'AT+LINK:'), 'AT+LINK:'); last = s === 'W000' ? 'online' : /^W(05[123]|30[12])$/.test(s) ? 'joined' : s ? 'wrong' : last; }
        else { const [, , wifi, cloud] = r.match(/48,(\d+),(\d),(\d)/) ?? []; last = wifi === undefined ? last : wifi === '0' ? (cloud === '0' ? 'online' : 'joined') : cloud === '0' ? 'unsure' : 'wrong'; }
        if (last === 'online') break;
      }
      return last;
    },
    close: () => port.close(),
  };
}

/** Talks to a plug over its own hotspot. It leaves the hotspot once told, so whether it worked shows in the account. */
export async function byHotspot(port, pn, password) {
  await port.openHotspot({ pn, password });
  return {
    way: 'hotspot',
    networks: async () => { try { return networks((await port.read({ setting: 49, ms: 9000 })).text); } catch { return []; } }, // older ones cannot list
    async join(name, pass) {
      for (const [setting, value] of [[41, name], [43, pass]]) { try { await port.write({ setting, value }); } catch (e) { if (e?.message === 'refused') return 'refused'; throw e; } }
      try { await port.write({ setting: 29, value: '1', ms: 3000 }); } catch { /* it restarts before it can answer */ }
      return 'unsure';
    },
    close: () => port.close(),
  };
}
