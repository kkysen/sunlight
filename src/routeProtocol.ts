import type { RoutePlan, RoutePlanRequest } from "./routePlanner";

/** Messages between the map (`src/routeLayer.ts`) and the route worker (`src/routeWorker.ts`). */

export type RouteRequest = RoutePlanRequest & { id: number };

/** Tells the worker to drop any pending or running request, e.g. when the route is cleared. */
export interface RouteCancel {
  type: "cancel";
}

export function isRouteCancel(value: unknown): value is RouteCancel {
  return isRecord(value) && value["type"] === "cancel";
}

export type RouteResponse =
  | (RoutePlan & { id: number })
  /** No walking data: no data release with it yet, or offline before it was ever cached. */
  | { type: "unavailable"; id: number; reason: string }
  | { type: "error"; id: number; message: string };

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isLngLat(value: unknown): value is [number, number] {
  return Array.isArray(value) && value.length === 2 && value.every(isFiniteNumber);
}

export function isRouteRequest(value: unknown): value is RouteRequest {
  if (!isRecord(value)) {
    return false;
  }
  const record = value;
  return isFiniteNumber(record["id"]) && isLngLat(record["from"]) && isLngLat(record["to"])
    && (record["mode"] === "sun" || record["mode"] === "shade")
    && isFiniteNumber(record["detour"]) && isFiniteNumber(record["departureMs"])
    && (record["speedMps"] === undefined || (isFiniteNumber(record["speedMps"]) && record["speedMps"] > 0))
    && (record["leastGain"] === undefined || (isFiniteNumber(record["leastGain"]) && record["leastGain"] >= 0))
    && (record["opened"] === undefined || (Array.isArray(record["opened"]) && record["opened"].every(isLngLat)))
    // Any window that isn't negative: the planner clamps one longer than it plans.
    && (record["windowMs"] === undefined || (isFiniteNumber(record["windowMs"]) && record["windowMs"] >= 0));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isDepartureScore(value: unknown): boolean {
  return isRecord(value) && isFiniteNumber(value["departureMs"]) && isFiniteNumber(value["targetFraction"]);
}

/** A route's window, if it has one (responses from before windows have none). */
function isOptionalWindow(value: unknown): boolean {
  return value === undefined || (isRecord(value) && isFiniteNumber(value["departureMs"])
    && Array.isArray(value["departures"]) && value["departures"].length > 0
    && value["departures"].every(isDepartureScore));
}

function validExposure(value: unknown, points: number): boolean {
  return Array.isArray(value) && value.length === Math.max(0, points - 1)
    && value.every((fraction: unknown) => isFiniteNumber(fraction) && fraction >= 0 && fraction <= 1);
}

/** Checks the fields the map reads; the worker is our own code, so this guards against version skew. */
export function isRouteResponse(value: unknown): value is RouteResponse {
  if (!isRecord(value)) {
    return false;
  }
  const record = value;
  if (!isFiniteNumber(record["id"])) {
    return false;
  }
  switch (record["type"]) {
    case "route":
      return Array.isArray(record["line"]) && Array.isArray(record["shortestLine"])
        && record["line"].every(isLngLat) && record["shortestLine"].every(isLngLat)
        && (record["exposure"] === undefined || (isRecord(record["exposure"])
          && validExposure(record["exposure"]["chosen"], record["line"].length)
          && validExposure(record["exposure"]["shortest"], record["shortestLine"].length)))
        && ["lengthM", "targetM", "shortestLengthM", "shortestTargetM", "failedTiles", "loadMs", "routeMs"]
          .every((key) => isFiniteNumber(record[key]))
        && (record["detourLimit"] === undefined || isFiniteNumber(record["detourLimit"]))
        && isOptionalWindow(record["window"]);
    case "none":
    case "unavailable":
      return typeof record["reason"] === "string";
    case "error":
      return typeof record["message"] === "string";
    default:
      return false;
  }
}
