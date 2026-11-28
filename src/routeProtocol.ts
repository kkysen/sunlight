import type { RoutePlan, RoutePlanRequest } from "./routePlanner";

/** Messages between the map (`src/routeLayer.ts`) and the route worker (`src/routeWorker.ts`). */

export type RouteRequest = RoutePlanRequest & { id: number };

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
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return isFiniteNumber(record["id"]) && isLngLat(record["from"]) && isLngLat(record["to"])
    && (record["mode"] === "sun" || record["mode"] === "shade")
    && isFiniteNumber(record["detour"]) && isFiniteNumber(record["departureMs"]);
}

/** Checks the fields the map reads; the worker is our own code, so this guards against version skew. */
export function isRouteResponse(value: unknown): value is RouteResponse {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (!isFiniteNumber(record["id"])) {
    return false;
  }
  switch (record["type"]) {
    case "route":
      return Array.isArray(record["line"])
        && ["lengthM", "targetM", "shortestLengthM", "shortestTargetM", "failedTiles", "loadMs", "routeMs"]
          .every((key) => isFiniteNumber(record[key]));
    case "none":
    case "unavailable":
      return typeof record["reason"] === "string";
    case "error":
      return typeof record["message"] === "string";
    default:
      return false;
  }
}
