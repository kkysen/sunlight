/** Hourly cloud cover from Open-Meteo, for the sun panel and the route status line. */

const ENDPOINT = "https://api.open-meteo.com/v1/forecast";
const HOUR_MS = 3_600_000;
/** A cached forecast goes stale after an hour, when a pan or a minute tick fetches a fresh one. */
const CACHE_TTL_MS = HOUR_MS;
/** How soon a failed fetch is tried again. */
const FAILURE_RETRY_MS = 5 * 60 * 1000;
/**
 * Coordinates are rounded to one decimal place of a degree (8 to 11 km) before they're sent or cached:
 * weather doesn't vary at that scale, the exact position never leaves the device,
 * and panning within a few km reuses the same forecast.
 */
const COORD_DECIMALS = 1;
/** The day before covers a departure picked a little in the past. */
const PAST_DAYS = 1;
/** Open-Meteo's forecast reaches 16 days ahead. */
const FORECAST_DAYS = 16;

/**
 * At this cloud cover or more, the sky is overcast enough that direct sun is mostly gone,
 * so sun and shade barely differ and the route choice hardly matters.
 */
export const OVERCAST_PERCENT = 80;

export const OVERCAST_NOTE = "sun and shade barely differ";

/** The part of Open-Meteo's response we use, requested with `timeformat=unixtime`. */
export interface CloudResponse {
  hourly: { time: number[]; cloud_cover: Array<number | null> };
}

/** The cloud cover (percent) for the hour containing `ms`, or null if the response doesn't cover it. */
export function cloudCoverAt(response: CloudResponse, ms: number): number | null {
  const hourSeconds = Math.floor(ms / HOUR_MS) * 3600;
  const index = response.hourly.time.indexOf(hourSeconds);
  const value = index < 0 ? undefined : response.hourly.cloud_cover[index];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function isOvercast(percent: number): boolean {
  return percent >= OVERCAST_PERCENT;
}

/** Whether it's forecast to be overcast in every hour from `startMs` to `endMs`; false if any hour's forecast is missing. */
export function overcastThroughout(response: CloudResponse, startMs: number, endMs: number): boolean {
  for (let ms = Math.floor(startMs / HOUR_MS) * HOUR_MS; ms <= endMs; ms += HOUR_MS) {
    const percent = cloudCoverAt(response, ms);
    if (percent === null || !isOvercast(percent)) {
      return false;
    }
  }
  return true;
}

/** e.g. "Clouds 85%", with the note about sun and shade added when overcast. */
export function describeClouds(percent: number): string {
  const text = `Clouds ${Math.round(percent)}%`;
  return isOvercast(percent) ? `${text} · ${OVERCAST_NOTE}` : text;
}

interface Entry {
  fetchedAt: number;
  /** Null when the fetch failed. */
  response: CloudResponse | null;
}

const cache = new Map<string, Entry>();
const inFlight = new Set<string>();
let warned = false;

function cellKey(lat: number, lng: number): string {
  return `${lat.toFixed(COORD_DECIMALS)},${lng.toFixed(COORD_DECIMALS)}`;
}

function isCloudResponse(value: unknown): value is CloudResponse {
  if (typeof value !== "object" || value === null || !("hourly" in value)) {
    return false;
  }
  const hourly = value.hourly;
  return typeof hourly === "object" && hourly !== null
    && "time" in hourly && Array.isArray(hourly.time)
    && "cloud_cover" in hourly && Array.isArray(hourly.cloud_cover)
    && hourly.time.length === hourly.cloud_cover.length;
}

async function fetchForecast(lat: number, lng: number): Promise<CloudResponse | null> {
  const url = `${ENDPOINT}?latitude=${lat.toFixed(COORD_DECIMALS)}&longitude=${lng.toFixed(COORD_DECIMALS)}`
    + `&hourly=cloud_cover&timeformat=unixtime&past_days=${PAST_DAYS}&forecast_days=${FORECAST_DAYS}`;
  try {
    const reply = await fetch(url);
    if (!reply.ok) {
      throw new Error(`HTTP ${reply.status}`);
    }
    const body: unknown = await reply.json();
    if (!isCloudResponse(body)) {
      throw new Error("unexpected response shape");
    }
    return body;
  } catch (error) {
    if (!warned) {
      warned = true;
      console.warn("cloud cover unavailable:", error);
    }
    return null;
  }
}

/**
 * The cloud cover at a place and time if it is cached, else null.
 * A missing or stale cell starts one fetch, and `onLoad` runs when it lands so the caller can ask again.
 * Nothing waits on it: a failed or slow fetch just leaves null.
 */
export function cloudCover(lat: number, lng: number, ms: number, onLoad: () => void): number | null {
  const key = cellKey(lat, lng);
  const entry = cache.get(key);
  // A failure, e.g. offline, is retried sooner, so clouds come back soon after the connection does.
  const ttl = entry?.response === null ? FAILURE_RETRY_MS : CACHE_TTL_MS;
  if ((entry === undefined || Date.now() - entry.fetchedAt >= ttl) && !inFlight.has(key)) {
    inFlight.add(key);
    void fetchForecast(lat, lng).then((response) => {
      cache.set(key, { fetchedAt: Date.now(), response });
      inFlight.delete(key);
      onLoad();
    });
  }
  return entry?.response == null ? null : cloudCoverAt(entry.response, ms);
}

/** The cached cloud cover only, for the cell of this place; never fetches. */
export function cachedCloudCover(lat: number, lng: number, ms: number): number | null {
  const entry = cache.get(cellKey(lat, lng));
  return entry?.response == null ? null : cloudCoverAt(entry.response, ms);
}

/** {@link overcastThroughout} by the cached forecast for the cell of this place; never fetches. */
export function cachedOvercast(lat: number, lng: number, startMs: number, endMs: number): boolean {
  const response = cache.get(cellKey(lat, lng))?.response;
  return response != null && overcastThroughout(response, startMs, endMs);
}
