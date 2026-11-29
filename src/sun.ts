import { getPosition } from "suncalc";

/** The sun's position in the sky, in degrees. */
export interface SunPosition {
  /** Compass bearing clockwise from north: 0 = N, 90 = E, 180 = S, 270 = W. */
  azimuthDeg: number;
  /** Angle above the horizon; negative when the sun is below it. */
  altitudeDeg: number;
}

/** Sun position at a place and time (suncalc v2 already reports degrees, north-based). */
export function sunPosition(date: Date, lat: number, lng: number): SunPosition {
  const { azimuth, altitude } = getPosition(date, lat, lng);
  return { azimuthDeg: normalizeDegrees(azimuth), altitudeDeg: altitude };
}

/** Wrap an angle into [0, 360). */
export function normalizeDegrees(deg: number): number {
  return ((deg % 360) + 360) % 360;
}

const COMPASS_POINTS = [
  "N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE",
  "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW",
] as const;

/** Nearest of the 16 compass points for a bearing in degrees. */
export function compassPoint(bearingDeg: number): string {
  const index = Math.round(normalizeDegrees(bearingDeg) / 22.5) % 16;
  return COMPASS_POINTS[index] ?? "N";
}

/**
 * Whether the sun's center is above the horizon.
 * Shadows, routing, and the sun panel all use this one check, so they agree on "sun is down".
 */
export function isSunUp(sun: SunPosition): boolean {
  return sun.altitudeDeg > 0;
}

/** Human-readable summary, e.g. "Sun: 187° S, 28° up", or "Sun is down". */
export function describeSun(sun: SunPosition): string {
  if (!isSunUp(sun)) {
    return "Sun is down";
  }
  const azimuth = Math.round(sun.azimuthDeg) % 360;
  const direction = `${azimuth}° ${compassPoint(sun.azimuthDeg)}`;
  if (sun.altitudeDeg < 1) {
    return `Sun: ${direction}, <1° up`;
  }
  return `Sun: ${direction}, ${Math.round(sun.altitudeDeg)}° up`;
}
