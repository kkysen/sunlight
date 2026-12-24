import { describe, expect, it } from "vitest";
import { formatClock } from "./departure";
import { routeFeatures, sameLine } from "./routeMap";
import { betterDeparture, describeRoute, walkStats } from "./routeSummary";
import type { RouteRequest, RouteResponse } from "./routeProtocol";

type RouteOk = RouteResponse & { type: "route" };

const at = (hour: number, minute: number): number => Date.UTC(2026, 10, 28, hour + 5, minute);

function route(overrides: Partial<RouteOk> = {}): RouteOk {
  return {
    id: 1,
    type: "route",
    line: [],
    shortestLine: [],
    lengthM: 2500,
    targetM: 625,
    shortestLengthM: 2400,
    shortestTargetM: 120,
    lengthOnly: null,
    failedTiles: 0,
    loadMs: 0,
    routeMs: 0,
    ...overrides,
  } as RouteOk;
}

describe("formatClock", () => {
  it("writes a lowercase am or pm", () => {
    expect(formatClock(at(14, 10))).toBe("2:10 pm");
    expect(formatClock(at(9, 5))).toBe("9:05 am");
  });
});

describe("describeRoute", () => {
  it("compares with the shortest route", () => {
    expect(describeRoute(route(), "sun")).toBe("2.5 km · 32 min · 25% sun (shortest: 5%)");
  });

  it("switches to kilometers when meters would round to 1000", () => {
    expect(walkStats(4.4, 2.2)).toEqual({ distance: "4 m", minutes: 1, percent: 50 });
    expect(describeRoute(route({ lengthM: 994 }), "sun")).toContain("990 m ·");
    expect(describeRoute(route({ lengthM: 995 }), "sun")).toContain("1.0 km ·");
  });

  it("explains a sun-down route and a missing shadow index", () => {
    expect(describeRoute(route({ lengthOnly: "sunDown" }), "sun")).toContain("sun is down");
    expect(describeRoute(route({ lengthOnly: "noShadowData" }), "sun")).toContain("no shadow data");
  });

  const firstDeparture = { departureMs: at(13, 0), targetFraction: 0.25 };
  const departures = [
    firstDeparture,
    { departureMs: at(14, 10), targetFraction: 0.4 },
    { departureMs: at(15, 0), targetFraction: 0.3 },
  ];

  it("leads with the best time of a window, comparing with the first", () => {
    const response = route({ targetM: 1000, window: { departureMs: at(14, 10), departures } });
    expect(describeRoute(response, "sun")).toBe(
      "Leave 2:10 pm · 2.5 km · 32 min · 40% sun (at 1:00 pm: 25%)",
    );
    expect(betterDeparture(response)).toBe(at(14, 10));
  });

  it("says so when the first departure is the best", () => {
    const response = route({ window: { departureMs: at(13, 0), departures: [firstDeparture, { departureMs: at(15, 0), targetFraction: 0.1 }] } });
    expect(describeRoute(response, "shade")).toBe("Leave 1:00 pm (best in the next 2 h) · 2.5 km · 32 min · 25% shade");
    expect(betterDeparture(response)).toBeNull();
  });

  it("names a later departure after sunset", () => {
    const later = route({ lengthOnly: "sunDown", window: { departureMs: at(14, 10), departures } });
    expect(describeRoute(later, "shade")).toBe("Leave 2:10 pm · 2.5 km · 32 min · after sunset (at 1:00 pm: 25%)");
    expect(betterDeparture(later)).toBe(at(14, 10));
  });

  it("keeps the plain wording for a first departure after sunset and for no shadow data", () => {
    const window = { departureMs: at(13, 0), departures };
    const first = route({ lengthOnly: "sunDown", window });
    expect(describeRoute(first, "sun")).toContain("sun is down");
    expect(betterDeparture(first)).toBeNull();
    const none = route({ lengthOnly: "noShadowData", window: { departureMs: at(13, 0), departures: [firstDeparture] } });
    expect(describeRoute(none, "sun")).toBe("2.5 km · 32 min · no shadow data, so the shortest route");
    expect(betterDeparture(none)).toBeNull();
  });
});

describe("drawing the walk", () => {
  const walk = route({
    line: [[0, 0], [1, 1], [2, 1], [3, 0]],
    shortestLine: [[0, 0], [3, 0]],
    exposure: { chosen: [1, 0.5, 0.49], shortest: [0.1] },
  });
  const request: RouteRequest = { from: [0, 0], to: [3, 0], id: 1, mode: "shade", detour: 0.15, departureMs: at(12, 0) };

  it("joins adjacent shaded stretches, with no gap at the transition to sun", () => {
    const { features } = routeFeatures(walk, request, false, true);
    expect(features.map(({ properties }) => properties.kind)).toEqual(["other", "active", "exposure", "exposure"]);
    expect(features[0]?.geometry.coordinates).toEqual(walk.shortestLine);
    expect(features[1]?.geometry.coordinates).toEqual(walk.line);
    expect(features[2]?.geometry.coordinates).toEqual(walk.line.slice(0, 3));
    expect(features[3]?.geometry.coordinates).toEqual(walk.line.slice(2));
    expect(features[2]?.properties.color).not.toBe(features[3]?.properties.color);
  });

  it("uses the shortest walk's own shade and marks gaps to unsnapped pins separately", () => {
    const pins: RouteRequest = { ...request, from: [0, 0.000001], to: [3, 0.0003] };
    const { features } = routeFeatures(walk, pins, true, true);
    expect(features.map(({ properties }) => properties.kind)).toEqual(["gap", "other", "active", "exposure"]);
    expect(features[0]?.geometry.coordinates).toEqual([pins.to, [3, 0]]);
    expect(features[1]?.geometry.coordinates).toEqual(walk.line);
    expect(features[2]?.geometry.coordinates).toEqual(walk.shortestLine);
    expect(features[3]?.geometry.coordinates).toEqual(walk.shortestLine);
  });

  it("doesn't draw empty lines or duplicate a shared route", () => {
    expect(routeFeatures(route(), request, false, true).features).toEqual([]);
    const same = route({ line: walk.line, shortestLine: walk.line, lengthOnly: "sunDown" });
    const { features } = routeFeatures(same, request, false, true);
    expect(features.map(({ properties }) => properties.kind)).toEqual(["active"]);
  });
});

describe("sameLine", () => {
  it("compares every point", () => {
    expect(sameLine([[1, 2], [3, 4]], [[1, 2], [3, 4]])).toBe(true);
    expect(sameLine([[1, 2], [3, 4]], [[1, 2], [3, 5]])).toBe(false);
    expect(sameLine([[1, 2]], [[1, 2], [3, 4]])).toBe(false);
  });
});
