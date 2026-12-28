import { describe, expect, it } from "vitest";
import { isRouteCancel, isRouteRequest, isRouteResponse } from "./routeProtocol";

const request = {
  id: 1,
  from: [-73.98, 40.75],
  to: [-73.97, 40.76],
  mode: "sun",
  detour: 0.3,
  departureMs: 1_780_000_000_000,
};

const route = {
  type: "route",
  id: 1,
  line: [[-73.98, 40.75], [-73.97, 40.76]],
  shortestLine: [[-73.98, 40.75], [-73.97, 40.76]],
  lengthM: 1200,
  targetM: 600,
  shortestLengthM: 1100,
  shortestTargetM: 300,
  lengthOnly: null,
  failedTiles: 0,
  loadMs: 50,
  routeMs: 20,
};

const window = {
  departureMs: 1_780_000_600_000,
  departures: [
    { departureMs: 1_780_000_000_000, targetFraction: 0.25 },
    { departureMs: 1_780_000_600_000, targetFraction: 0.5 },
  ],
};

describe("isRouteCancel", () => {
  it("accepts only the cancel message, not a request", () => {
    expect(isRouteCancel({ type: "cancel" })).toBe(true);
    expect(isRouteCancel(request)).toBe(false);
    expect(isRouteCancel(null)).toBe(false);
    expect(isRouteCancel({ type: "route" })).toBe(false);
  });
});

describe("isRouteRequest", () => {
  it("accepts a request without a window or with any window that isn't negative", () => {
    expect(isRouteRequest(request)).toBe(true);
    for (const windowMs of [0, 2 * 3600_000, 5 * 3600_000]) {
      expect(isRouteRequest({ ...request, windowMs })).toBe(true);
    }
  });

  it("rejects a negative, infinite, or non-number window", () => {
    for (const windowMs of [-1, Infinity, NaN, "3600000", null]) {
      expect(isRouteRequest({ ...request, windowMs })).toBe(false);
    }
  });
});

describe("a request's opened areas", () => {
  it("are points, if there are any", () => {
    expect(isRouteRequest({ ...request, opened: [] })).toBe(true);
    expect(isRouteRequest({ ...request, opened: [[-77.03, 38.89]] })).toBe(true);
    for (const opened of [null, "", [[-77.03]], [[NaN, 38.89]]]) {
      expect(isRouteRequest({ ...request, opened })).toBe(false);
    }
  });
});

describe("isRouteResponse", () => {
  it("requires a valid shade fraction for each segment of both lines when provided", () => {
    const exposure = { chosen: [0], shortest: [1] };
    expect(isRouteResponse({ ...route, exposure })).toBe(true);
    for (const chosen of [null, [], [0, 1], [Infinity], [NaN], [-0.01], [1.01], ["0.2"]]) {
      expect(isRouteResponse({ ...route, exposure: { ...exposure, chosen } })).toBe(false);
    }
    expect(isRouteResponse({ ...route, exposure: { chosen: [1] } })).toBe(false);
    expect(isRouteResponse({ ...route, line: [[1, "x"]] })).toBe(false);
    expect(isRouteResponse({ ...route, shortestLine: [[1, 2, 3]] })).toBe(false);
  });

  it("accepts a route without a window, as from before windows, and with one", () => {
    expect(isRouteResponse(route)).toBe(true);
    expect(isRouteResponse({ ...route, window })).toBe(true);
  });

  it("rejects a malformed window", () => {
    expect(isRouteResponse({ ...route, window: null })).toBe(false);
    expect(isRouteResponse({ ...route, window: { ...window, departureMs: "now" } })).toBe(false);
    expect(isRouteResponse({ ...route, window: { ...window, departures: [] } })).toBe(false);
    expect(isRouteResponse({ ...route, window: { ...window, departures: [{ departureMs: 1 }] } })).toBe(false);
  });
});
