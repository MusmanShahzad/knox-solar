/** Weather: Open-Meteo (free, no API key) for the solar forecast + city lookup. */
import { HourForecast, parseOpenMeteo } from './planner.js';

export interface WeatherProvider {
  forecast(lat: number, lon: number): Promise<HourForecast[]>;
  geocode(city: string): Promise<{ lat: number; lon: number }>;
}

export class OpenMeteo implements WeatherProvider {
  constructor(private readonly doFetch: typeof fetch = fetch) {}

  private async json(url: string, what: string): Promise<any> {
    let res: Response;
    try { res = await this.doFetch(url, { signal: AbortSignal.timeout(20_000) }); }
    catch (e) { throw new Error(`${what} failed: ${e instanceof Error ? e.message : e}`); }
    if (!res.ok) throw new Error(`${what} returned HTTP ${res.status}`);
    try { return await res.json(); } catch { throw new Error(`${what} returned invalid JSON`); }
  }

  /** Hourly sun, cloud, conditions and temperature for the last 7 days (to learn from) + today + 2 days, site-local time. */
  async forecast(lat: number, lon: number): Promise<HourForecast[]> {
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}` +
      `&hourly=shortwave_radiation,cloud_cover,temperature_2m,weather_code,precipitation_probability&timezone=auto&past_days=7&forecast_days=3`;
    const hours = parseOpenMeteo(await this.json(url, 'Weather request'));
    if (hours.length === 0) throw new Error('Weather service returned no hourly data');
    return hours;
  }

  async geocode(city: string): Promise<{ lat: number; lon: number }> {
    const name = city.trim();
    if (!name) throw new Error('No city given');
    const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name)}&count=1&language=en&format=json`;
    const body = await this.json(url, 'Location lookup');
    const r = body?.results?.[0];
    if (typeof r?.latitude !== 'number' || typeof r?.longitude !== 'number') throw new Error(`Could not find a place called "${name}"`);
    return { lat: r.latitude, lon: r.longitude };
  }
}
