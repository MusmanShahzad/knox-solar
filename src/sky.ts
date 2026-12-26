/** The sky over the house hour by hour: how high the sun stands and what the weather is doing. */
import type { Naive } from './naive.js';
import type { HourForecast } from './planner.js';

export type SkyKind = 'clear' | 'partly' | 'cloudy' | 'rain' | 'storm' | 'snow' | 'fog';
export interface HourSky {
  /** Height of the sun above the horizon in degrees; below zero at night. */
  alt: number;
  sky: SkyKind | null;
  tempC: number | null;
}
export interface Place { lat: number; lon: number }

export function skyKind(f: HourForecast): SkyKind {
  const c = f.code;
  if (c !== undefined) {
    if (c >= 95) return 'storm';
    if ((c >= 71 && c <= 77) || c === 85 || c === 86) return 'snow';
    if ((c >= 51 && c <= 67) || (c >= 80 && c <= 82)) return 'rain';
    if (c === 45 || c === 48) return 'fog';
  }
  return f.cloudPct < 25 ? 'clear' : f.cloudPct < 70 ? 'partly' : 'cloudy';
}

const rad = Math.PI / 180;
/** Sun height at a moment of local clock time, for a place and its offset from universal time. Good to about a degree. */
export function sunAlt(p: Place, offsetH: number, t: Naive): number {
  const d = new Date(t * 1000), n = Math.floor((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - Date.UTC(d.getUTCFullYear(), 0, 0)) / 86400000);
  const decl = 23.44 * Math.sin((2 * Math.PI * (284 + n)) / 365), b = (2 * Math.PI * (n - 81)) / 364;
  const eot = 9.87 * Math.sin(2 * b) - 7.53 * Math.cos(b) - 1.5 * Math.sin(b); // minutes the sun runs ahead of the clock
  const solar = d.getUTCHours() + d.getUTCMinutes() / 60 + (p.lon - 15 * offsetH) / 15 + eot / 60;
  const h = 15 * (solar - 12) * rad;
  return Math.asin(Math.sin(p.lat * rad) * Math.sin(decl * rad) + Math.cos(p.lat * rad) * Math.cos(decl * rad) * Math.cos(h)) / rad;
}

/** Where nothing says where the house is, its clock still gives the longitude; a middling latitude does for a picture. */
export const placeFor = (p: Place | null, offsetH: number): Place => p ?? { lat: 30, lon: offsetH * 15 };

/** The sky for the hour that starts at `t`. */
export function hourSky(t: Naive, place: Place, offsetH: number, weather: Map<number, HourForecast> | null): HourSky {
  const f = weather?.get(t);
  return { alt: Math.round(sunAlt(place, offsetH, t + 1800) * 10) / 10, sky: f ? skyKind(f) : null, tempC: f ? Math.round(f.tempC) : null };
}
