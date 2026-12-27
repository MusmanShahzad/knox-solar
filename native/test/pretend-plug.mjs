// A plug that isn't there, for the tests: it answers as the real ones do.
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
/** A pretend plug, for the tests. The password "wrongpass" is wrong. */
export function pretendPlug({ old = false, silent = 0 } = {}) {
  let pass = '', left = silent;
  const says = (t) => ({ text: t }), list = '[Home WiFi,-48],[Home WiFi,-70],[Office, upstairs,-66],[Neighbour,-81]';
  return {
    log: [],
    async scan() { await pause(700); return { plugs: [{ id: '00:11:22:33:44:55', pn: 'W0012345678901', rssi: -52 }] }; },
    async scanLabel() { return says('W0012345678901'); },
    async open() { await pause(300); }, async openHotspot() { await pause(500); }, async close() {},
    async ask({ text }) {
      this.log.push(text);
      if (left-- > 0) return says('');
      if (text === 'AT+FWVER?') return says(`AT+FWVER:${old ? '7.5.1.1' : '8.50.12.3'}\r\n`);
      if (text === 'AT+ATVER?') return says(`AT+ATVER:${old ? '1.10' : '1.13'}\r\n`);
      if (text === 'AT+INTPARA49?') return says(`AT+INTPARA:49,${list}`);
      const m = /^AT\+(?:WFLKAP=.*,WPA2_PSK,|INTPARA=43,)(.*)$/.exec(text);
      if (m) pass = m[1];
      if (text === 'AT+LINK?') return says(`AT+LINK:${pass === 'wrongpass' ? 'W008' : 'W000'}`);
      if (text === 'AT+INTPARA48?') return says(`AT+INTPARA:48,1,${pass === 'wrongpass' ? '1,1' : '0,0'}`);
      return says(`${text.split('=')[0]}:W000`);
    },
    async read() { return says(list); }, async write(o) { this.log.push(`${o.setting}=${o.value}`); },
  };
}
