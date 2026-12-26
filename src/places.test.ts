import { describe, expect, it } from "vitest";
import { distanceToStreet, rankPlaces } from "./places";
import { createProjection } from "./projection";

const projection = createProjection(-73.98, 40.75);
const point = projection.unproject;

describe("nearby streets", () => {
  it("measures to the nearest segment, including around corners", () => {
    const bend = [point(-50, 8), point(5, 8), point(5, -50)];
    expect(distanceToStreet(projection, bend)).toBeCloseTo(5, 6);
    expect(distanceToStreet(projection, bend.reverse())).toBeCloseTo(5, 6);
  });

  it("stops at a dead end and tolerates duplicate vertices", () => {
    expect(distanceToStreet(projection, [point(3, 4), point(3, 4), point(30, 4)])).toBeCloseTo(5, 6);
  });
});

describe("local place results", () => {
  function place(name: string, kind: string, distanceM: number) {
    return { name, kind, distanceM, point: point(0, distanceM) };
  }

  it("keeps the closest copy of a station and preserves different stops with the same name", () => {
    const platform = place("Example Street", "railway", 140);
    const station = place("Example Street", "railway", 100);
    const other = place("Example Street", "railway", 900);
    const bus = place("Example Street", "bus", 15);
    expect(rankPlaces([platform, bus, other, station], "example")).toEqual([station, other, bus]);
  });

  it("puts exact names first, then prefixes, then other matches by distance, and limits the list", () => {
    const exact = place("Park", "attraction", 500);
    const prefix = place("Park Cafe", "cafe", 400);
    const near = place("City Park", "park", 30);
    const far = place("Green Park", "park", 60);
    const rest = [70, 80, 90].map((distance) => place(`Park ${distance}`.split(" ").reverse().join(" "), "park", distance));
    expect(rankPlaces([...rest, far, prefix, near, exact], "park")).toEqual([exact, prefix, near, far, ...rest.slice(0, 2)]);
  });

  it("puts a notable place before nearer ones, within reason", () => {
    const market = { ...place("Reading Terminal Market", "marketplace", 1500), notable: true };
    const near = place("The Reading Market Deli", "deli", 200);
    const nearer = place("Old Reading Market", "deli", 400);
    expect(rankPlaces([nearer, near, market], "reading market")).toEqual([near, market, nearer]);
  });
});
