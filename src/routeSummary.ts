import { formatClock } from "./departure";
import type { RouteMode } from "./route";
import type { Walk } from "./routeMap";
import { walkingSpeedMps } from "./walkingSpeed";

export function walkStats(lengthM: number, targetM: number) {
  const meters = lengthM > 0 && lengthM < 10 ? Math.max(1, Math.round(lengthM)) : Math.round(lengthM / 10) * 10;
  return {
    distance: meters < 1000 ? `${meters} m` : `${(lengthM / 1000).toFixed(1)} km`,
    minutes: Math.max(1, Math.round(lengthM / walkingSpeedMps() / 60)),
    percent: lengthM === 0 ? 0 : Math.round((100 * targetM) / lengthM),
  };
}

/**
 * One line about a route, e.g. "2.5 km · 32 min · 25% sun (shortest: 5%)".
 * With a window of departures it leads with the best time instead, e.g.
 * "Leave 2:10 pm · 2.5 km · 32 min · 40% sun (at 1:00 pm: 25%)".
 */
export function describeRoute(response: Walk, mode: RouteMode): string {
  const { distance: km, minutes: duration, percent } = walkStats(response.lengthM, response.targetM);
  const minutes = `${duration} min`;
  const word = mode;
  const window = response.window;
  const first = window?.departures[0];
  const last = window?.departures[window.departures.length - 1];
  // A later departure after sunset (the best one in Shade mode) still needs its time,
  // but a first departure after sunset gets the plain sun-down wording.
  const laterSunDown = response.lengthOnly === "sunDown" && window?.departureMs !== first?.departureMs;
  if (window !== undefined && first !== undefined && last !== undefined
    && (response.lengthOnly === null || laterSunDown)) {
    const share = laterSunDown ? "after sunset" : `${percent}% ${word}`;
    if (window.departureMs === first.departureMs) {
      const hours = Math.round((last.departureMs - first.departureMs) / 3_600_000);
      // Overcast skies can keep a slightly better time from being chosen.
      const best = window.departures.every((departure) => departure.targetFraction <= first.targetFraction);
      return `Leave ${formatClock(first.departureMs)}${best ? ` (best in the next ${hours} h)` : ""} · ${km} · ${minutes} · ${share}`;
    }
    return `Leave ${formatClock(window.departureMs)} · ${km} · ${minutes} · ${share}`
      + ` (at ${formatClock(first.departureMs)}: ${Math.round(100 * first.targetFraction)}%)`;
  }
  let shade: string;
  if (response.lengthOnly === "sunDown") {
    shade = "sun is down, so the shortest route";
  } else if (response.lengthOnly === "noShadowData") {
    shade = "no shadow data, so the shortest route";
  } else {
    shade = `${percent}% ${word}`
      + ` (shortest: ${walkStats(response.shortestLengthM, response.shortestTargetM).percent}%)`;
  }
  return `${km} · ${minutes} · ${shade}`;
}

/** The best departure of a window when it isn't the window's first, else null. */
export function betterDeparture(response: Walk): number | null {
  const window = response.window;
  const first = window?.departures[0];
  if (window === undefined || first === undefined || response.lengthOnly === "noShadowData") {
    return null;
  }
  return window.departureMs === first.departureMs ? null : window.departureMs;
}
