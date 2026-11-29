import { describe, expect, it } from "vitest";
import { betterDeparture, describeRoute, formatClock, sameLine } from "./routeLayer";
import type { RouteResponse } from "./routeProtocol";

type RouteOk = RouteResponse & { type: "route" };

const at = (hour: number, minute: number): number => new Date(2026, 10, 28, hour, minute).getTime();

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

describe("sameLine", () => {
  it("compares every point", () => {
    expect(sameLine([[1, 2], [3, 4]], [[1, 2], [3, 4]])).toBe(true);
    expect(sameLine([[1, 2], [3, 4]], [[1, 2], [3, 5]])).toBe(false);
    expect(sameLine([[1, 2]], [[1, 2], [3, 4]])).toBe(false);
  });
});
