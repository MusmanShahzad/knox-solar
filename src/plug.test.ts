import assert from 'node:assert/strict';
import { test } from 'node:test';

const load = (p: string): Promise<any> => import(new URL(p, import.meta.url).href);
const { plugNumber, networks, wifiProblem, byBluetooth, byHotspot } = await load('../public/plug.js');
const { pretendPlug } = await load('../native/test/pretend-plug.mjs');
const now = async () => {};

test('plug: its number is found in labels, links and typing', () => {
  for (const t of ['W0012345678901', 'w00 1234-5678901', 'https://x.example/?pn=W0012345678901&a=1', 'PN:W0012345678901;SN:5']) assert.equal(plugNumber(t), 'W0012345678901');
  assert.equal(plugNumber('E50000123456789012'), 'E50000123456789012');
  for (const t of ['', null, 'hello', '12345678901234']) assert.equal(plugNumber(t), '');
});

test('plug: networks are read, commas and repeats included, strongest first', () => {
  assert.deepEqual(networks('AT+INTPARA:49,[Far,-81],[Office, upstairs,-66],[Home,-70],[Home,-48],[,-40]'), [{ name: 'Home', dbm: -48 }, { name: 'Office, upstairs', dbm: -66 }, { name: 'Far', dbm: -81 }]);
  assert.deepEqual(networks(undefined), []);
});

test('plug: Wi-Fi details the plug cannot take are caught first', () => {
  assert.equal(wifiProblem('Home', 'longenough', 'bluetooth'), '');
  assert.match(wifiProblem('', 'longenough'), /name/); assert.match(wifiProblem('Home', 'short'), /8 to 63/);
  assert.match(wifiProblem('Home,2', 'longenough', 'bluetooth'), /commas/); assert.equal(wifiProblem('Home,2', 'longenough', 'hotspot'), '');
  assert.match(wifiProblem('Ghar گھر', 'longenough', 'bluetooth'), /special/); assert.match(wifiProblem('Home', 'long\r\nAT+X', 'hotspot'), /cannot take/);
});

for (const old of [false, true]) test(`plug: ${old ? 'an older' : 'a newer'} plug is put on Wi-Fi over Bluetooth`, async () => {
  const p = pretendPlug({ old, silent: 1 }), c = await byBluetooth(p, 'x', now);
  assert.equal((await c.networks())[0].name, 'Home WiFi');
  assert.equal(await c.join('Home WiFi', 'wrongpass', now), 'wrong');
  p.log.length = 0;
  assert.equal(await c.join('Home WiFi', 'right,pass'), 'online');
  const set = p.log.filter((x: string) => x.includes('='));
  assert.deepEqual(set, old ? ['AT+INTPARA=41,Home WiFi', 'AT+INTPARA=43,right,pass', 'AT+INTPARA=29,1'] : ['AT+WFLKAP=Home WiFi,AES,WPA2_PSK,right,pass'], 'each setting is sent once');
});

test('plug: silence and a dropped call are never reported as success', async () => {
  const quiet = { open: now, close: now, ask: async () => ({ text: '' }) };
  assert.equal(await (await byBluetooth(quiet, 'x', now)).join('Home', 'longenough'), 'unsure');
  const p = pretendPlug(), ask = p.ask.bind(p);
  p.ask = async (o: any) => { if (o.text === 'AT+LINK?') throw new Error('lost'); return ask(o); };
  assert.equal(await (await byBluetooth(p, 'x', now)).join('Home', 'longenough'), 'unsure');
  const no = { ...quiet, ask: async (o: any) => ({ text: o.text.startsWith('AT+WFLKAP') ? 'AT+WFLKAP:W001' : '' }) };
  assert.equal(await (await byBluetooth(no, 'x', now)).join('Home', 'longenough'), 'refused');
});

test('plug: over the hotspot, name and password come before the restart', async () => {
  const p = pretendPlug(), c = await byHotspot(p, 'W0012345678901', '12345678');
  assert.equal(await c.join('Ghar گھر', 'long,enough'), 'unsure');
  assert.deepEqual(p.log, ['41=Ghar گھر', '43=long,enough', '29=1']);
});
