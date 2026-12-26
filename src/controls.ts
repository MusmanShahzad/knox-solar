/**
 * The inverter's own settings, through the documented calls queryDeviceCtrlField and ctrlDevice.
 *
 * Only choices that cannot hurt the battery or the house can be changed here: which source runs the house, which source
 * charges the battery, and the buzzer and screen. Voltages, currents and battery type are shown but never written: a wrong
 * value there can ruin a battery, so they stay with the installer and the inverter's own panel.
 */
import { ApiError } from './transport.js';

export type Kind = 'power' | 'charge' | 'comfort';
/** What a choice means, whatever this model calls it. */
export type Mode = 'battery' | 'solar' | 'wapda' | 'solarwapda' | 'solaronly' | null;
export interface Option { value: string; label: string; mode: Mode }
export interface Control { id: string; name: string; unit: string; kind: Kind | null; options: Option[] }

export function kindOf(id: string, name: string): Kind | null {
  const n = name.toLowerCase().replace(/[^a-z]+/g, ' ').trim();
  if (/second|main output|time|rating|voltage|current|point/.test(n)) return null;
  if (/^output (source )?priority( setting)?$/.test(n) || /^[a-z]+_output_source_priority$/.test(id)) return 'power';
  if (/^(charger|charging|charge|battery charging) (source )?priority( setting)?$/.test(n) || /^([a-z]+_)?charger_source_priority$/.test(id)) return 'charge';
  if (/^(buzzer|beep|backlight|lcd backlight)\b/.test(n)) return 'comfort';
  return null;
}

export function modeOf(kind: Kind | null, label: string): Mode {
  const l = label.toLowerCase().replace(/[^a-z]+/g, ' ').trim();
  if (kind === 'power') {
    if (/\bsbu\b|^solar (first )?batt|^batt/.test(l)) return 'battery';
    if (/^(uti|util|utility|mains|grid|line)\b/.test(l)) return 'wapda';
    if (/^(sub|suf|sol|solar|pv)\b/.test(l)) return 'solar';
  }
  if (kind === 'charge') {
    if (/\bonly\b|^oso\b/.test(l) && /solar|pv|^oso/.test(l)) return 'solaronly';
    if (/\band\b|^snu\b/.test(l)) return 'solarwapda';
    if (/^(solar|pv|cso|sol)\b/.test(l)) return 'solar';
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
    out.push({ id: f.id, name: f.name.trim(), unit: String(f.unit ?? ''), kind, options: items.map((x: any) => ({ value: String(x.key), label: String(x.val ?? x.key), mode: modeOf(kind, String(x.val ?? '')) })) });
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
