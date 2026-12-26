/**
 * The inverter's own settings, through the documented calls queryDeviceCtrlField and ctrlDevice.
 *
 * Everyday choices are which source runs the house, which source charges the battery, and the buzzer and screen.
 * Advanced ones are the inverter's other settings that come with a fixed list of choices, such as the voltages at which
 * it moves between battery and WAPDA: changed only after a plain warning, and only to a value from the inverter's own list.
 * Never written from here: typed-in values (their format is not documented), battery type, output voltage and frequency,
 * feeding the grid, country rules, the clock, and one-button resets. Those stay with the installer and the Knox app.
 */
import { ApiError } from './transport.js';

export type Kind = 'power' | 'charge' | 'comfort';
/** What a choice means, whatever this model calls it. */
export type Mode = 'battery' | 'solar' | 'wapda' | 'feed' | 'solarwapda' | 'solaronly' | null;
export interface Option { value: string; label: string; mode: Mode }
export type Level = 'everyday' | 'advanced' | null;
/** The two voltages that move the house between battery and WAPDA. */
export type Role = 'return' | 'leave';
export interface Control { id: string; name: string; unit: string; kind: Kind | null; level: Level; role?: Role; options: Option[] }

const plain = (s: string) => s.toLowerCase().replace(/[^a-z]+/g, ' ').trim();
export function levelOf(id: string, name: string, choices: number, kind: Kind | null): Level {
  if (choices < 2) return null;
  if (kind) return 'everyday';
  if (/default|reset|regulation|date|rating|frequency|battery type|output voltage|feed|grid tie|sell|export|parallel|output mode|phase/.test(plain(name)) || /^sys_|reset|regulations|date_time/.test(id)) return null;
  return 'advanced';
}
export function roleOf(name: string): Role | undefined {
  const n = plain(name);
  return /back to discharge|redischarge|back to battery|comeback battery/.test(n) ? 'return' : /back to grid|back to utility|recharge voltage|comeback utility/.test(n) ? 'leave' : undefined;
}

export function kindOf(id: string, name: string): Kind | null {
  const n = name.toLowerCase().replace(/[^a-z]+/g, ' ').trim();
  // Some models call the real setting "… rating"; its id still says what it is. A second output is left alone.
  if (/^[a-z]+_output_source_priority$/.test(id) && !/second/.test(n)) return 'power';
  if (/second|time|rating|voltage|current|point/.test(n)) return null;
  if (/^(main )?output (source )?priority( setting)?$/.test(n)) return 'power';
  if (/^(charger|charging|charge|battery charging) (source )?priority( setting)?$/.test(n) || /^([a-z]+_)?charger_source_priority$/.test(id)) return 'charge';
  if (/^(buzzer|beep|backlight|lcd backlight)\b/.test(n)) return 'comfort';
  return null;
}

export function modeOf(kind: Kind | null, label: string): Mode {
  const l = label.toLowerCase().replace(/[^a-z]+/g, ' ').trim();
  if (kind === 'power') {
    if (/\bsbu\b|^solar (first )?bat|^batt|photovoltaic battery|pv battery/.test(l)) return 'battery';
    if (/\bsuf\b|feed/.test(l)) return 'feed';
    if (/^(uti|util|utility|mains|grid|line)\b/.test(l)) return 'wapda';
    if (/^(sub|sol|solar|pv|photovoltaic)\b/.test(l)) return 'solar';
  }
  if (kind === 'charge') {
    if (/\bonly\b|^oso\b/.test(l) && /solar|pv|^oso/.test(l)) return 'solaronly';
    if (/\band\b|^snu\b|same level|together|^solar utility$/.test(l)) return 'solarwapda';
    if (/^(solar|soalr|pv|photovoltaic|cso|sof|sol)\b/.test(l)) return 'solar';
    if (/^(uti|util|utility|mains|grid|cut|cub)\b/.test(l)) return 'wapda';
  }
  return null;
}

export function parseControls(raw: any): Control[] {
  const out: Control[] = [];
  for (const f of Array.isArray(raw?.field) ? raw.field : []) {
    if (typeof f?.id !== 'string' || !f.id || typeof f.name !== 'string') continue;
    const items = (Array.isArray(f.item) ? f.item : []).filter((x: any) => x && x.key !== undefined);
    // Settings without a fixed list of choices are never writable.
    const kind = items.length > 1 ? kindOf(f.id, f.name) : null;
    const level = levelOf(f.id, f.name, items.length, kind), role = level === 'advanced' ? roleOf(f.name) : undefined;
    out.push({ id: f.id, name: f.name.trim(), unit: String(f.unit ?? ''), kind, level, ...(role ? { role } : {}), options: items.map((x: any) => ({ value: String(x.key), label: String(x.val ?? x.key), mode: modeOf(kind, String(x.val ?? '')) })) });
  }
  return out;
}

/** The inverter answers with either the option's key or its label. */
export function matchOption(c: Control, raw: unknown): string | null {
  const v = String(raw ?? '').trim();
  if (!v) return null;
  if (!c.options.length) return v;
  const same = (a: string) => a.trim().toLowerCase() === v.toLowerCase();
  return (c.options.find((o) => same(o.value)) ?? c.options.find((o) => same(o.label)))?.value ?? null;
}

/** A Knox refusal in words a person can use. */
export function explainRefusal(e: unknown): string {
  const m = e instanceof ApiError ? e.message : '';
  if (/OFFLINE/.test(m)) return 'The inverter is offline right now. Check its Wi-Fi and try again.';
  if (/PERMISSION|FORBIDDEN/.test(m)) return 'Knox does not let this account change that setting. Your installer may have locked it.';
  if (/UNSUPPORTED|NO_RECORD|NOT_OPTION|NOT_FOUND_PROTOCOL/.test(m)) return 'This inverter cannot be changed over the internet. Use its own buttons.';
  return '';
}
