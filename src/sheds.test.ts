import { describe, expect, it } from "vitest";
import { loadShedData, parseShedData, shedsForArea } from "./sheds";
import type { Fetch } from "./tileSource";

const square = (lng: number, lat: number): Array<Array<[number, number]>> => [[
  [lng, lat],
  [lng + 0.0001, lat],
  [lng + 0.0001, lat + 0.0001],
  [lng, lat + 0.0001],
]];

const file = {
  format: "sheds-1",
  source: { fetched: "2026-11-28T12:00:00Z" },
  widthM: 5,
  sheds: [
    { bin: 1000001, polygons: [square(-73.98, 40.75)] },
    { bin: 1000002, polygons: [square(-73.97, 40.76), square(-73.96, 40.76)] },
    // Malformed: skipped, not fatal.
    { bin: 1000003, polygons: [[[[1, 2]]]] },
    { bin: 1000004 },
  ],
};

describe("sheds", () => {
  it("reads the shed bands and finds the ones reaching an area", () => {
    const data = parseShedData(file);
    expect(data.fetched).toBe("2026-11-28T12:00:00Z");
    expect(data.polygons).toHaveLength(3);
    const found = shedsForArea(data, { west: -73.9805, south: 40.7495, east: -73.975, north: 40.7505 });
    expect(found).toEqual([square(-73.98, 40.75)]);
    expect(shedsForArea(data, { west: -74.1, south: 40.6, east: -74.05, north: 40.65 })).toEqual([]);
  });

  it("rejects a missing, unreadable, or stale file, so routes go on without sheds", async () => {
    const serve = (body: unknown): Fetch => () => Promise.resolve(new Response(JSON.stringify(body)));
    const now = Date.parse("2026-11-30T12:00:00Z");
    await expect(loadShedData("sheds/", () => Promise.resolve(new Response(null, { status: 404 })), now)).rejects
      .toThrow();
    expect(() => parseShedData({ nope: true })).toThrow();
    expect((await loadShedData("sheds/", serve(file), now)).polygons).toHaveLength(3);
    // Read 15 days ago, or at no stated time: too old to trust.
    await expect(loadShedData("sheds/", serve(file), now + 13 * 24 * 3600 * 1000)).rejects.toThrow(/too old/);
    await expect(loadShedData("sheds/", serve({ sheds: [] }), now)).rejects.toThrow(/too old/);
  });
});
