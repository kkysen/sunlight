import { describe, expect, it } from "vitest";
import { loadShedData, MAX_SHED_AGE_MS, parseShedData, shedDataSource, SHED_FAILURE_RETRY_MS, SHED_RELOAD_MS, shedsForArea } from "./sheds";
import type { ShedData } from "./sheds";
import type { Fetch } from "./tileSource";

/** Degrees to 6 decimals, as the files have them. */
const rounded = (degrees: number): number => Math.round(degrees * 1e6) / 1e6;

const square = (lng: number, lat: number): Array<Array<[number, number]>> => [[
  [lng, lat],
  [rounded(lng + 0.0001), lat],
  [rounded(lng + 0.0001), rounded(lat + 0.0001)],
  [lng, rounded(lat + 0.0001)],
]];

/** A square's ring as `pipeline/shed_build.py` writes it, its first point `[x, y]` from the last one before. */
const squareDeltas = (x: number, y: number): number[] => [x, y, 100, 0, 0, 100, -100, 0];

const compactFile = {
  format: "sheds-2",
  source: { fetched: "2026-11-28T12:00:00Z" },
  polygons: [
    [squareDeltas(-73_980_000, 40_750_000)],
    // Each square ends at its northwest corner, 100 north of its first point.
    [squareDeltas(10_000, 10_000 - 100)],
    [squareDeltas(10_000, -100)],
  ],
};

/** The same sheds in the shape before, which a deploy can still serve. */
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

  it("reads the compact shape as the same bands", () => {
    expect(parseShedData(compactFile)).toEqual(parseShedData(file));
    const [first, ...rest] = compactFile.polygons;
    const withHole = { ...compactFile, polygons: [[...first ?? [], squareDeltas(10, -90)], ...rest] };
    expect(parseShedData(withHole).polygons[0]).toEqual([...square(-73.98, 40.75), ...square(-73.97999, 40.75001)]);
  });

  it("rejects a compact file with a malformed ring, which would shift the rest", () => {
    for (const polygons of [undefined, [[]], [[[1, 2, 3, 4]]], [[[1, 2, 3, 4, 5, 6, 7]]], [[[1, 2, 3, 4, 5, 0.5]]], [[[1, 2, 3, 4, 5, "6"]]]]) {
      expect(() => parseShedData({ ...compactFile, polygons })).toThrow();
    }
    expect(parseShedData({ ...compactFile, polygons: [] }).index).toBeNull();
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

describe("shedDataSource", () => {
  const dataAt = (fetched: string): ShedData => ({ ...parseShedData(file), fetched });
  const start = Date.parse("2026-11-28T12:00:00Z");

  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  it("reloads after a day, keeps the old copy when that fails, and drops it past the age limit", async () => {
    let nowMs = start;
    let calls = 0;
    let failing = false;
    const get = shedDataSource((at) => {
      calls += 1;
      return failing ? Promise.reject(new Error("offline")) : Promise.resolve(dataAt(new Date(at).toISOString()));
    }, () => nowMs);
    const first = await get();
    expect(first?.fetched).toBe("2026-11-28T12:00:00.000Z");
    await get();
    expect(calls).toBe(1);
    nowMs += SHED_RELOAD_MS;
    // The usable copy comes back at once while the reload runs.
    expect((await get())?.fetched).toBe(first?.fetched);
    await settle();
    expect((await get())?.fetched).toBe(new Date(nowMs).toISOString());
    expect(calls).toBe(2);
    failing = true;
    nowMs += SHED_RELOAD_MS;
    expect((await get())?.fetched).toBe(new Date(nowMs - SHED_RELOAD_MS).toISOString());
    await settle();
    expect(calls).toBe(3);
    // The failure is remembered for a few minutes.
    nowMs += SHED_FAILURE_RETRY_MS - 1;
    await get();
    expect(calls).toBe(3);
    nowMs += 1;
    await get();
    await settle();
    expect(calls).toBe(4);
    // Past the age limit the old copy is not used.
    nowMs += MAX_SHED_AGE_MS;
    expect(await get()).toBeNull();
  });

  it("gives null when the loader throws instead of rejecting", async () => {
    const get = shedDataSource(() => {
      throw new Error("bad URL");
    }, () => start);
    expect(await get()).toBeNull();
  });

  it("remembers a failed first load for a few minutes", async () => {
    let nowMs = start;
    let calls = 0;
    const get = shedDataSource(() => {
      calls += 1;
      return Promise.reject(new Error("404"));
    }, () => nowMs);
    expect(await get()).toBeNull();
    expect(await get()).toBeNull();
    expect(calls).toBe(1);
    nowMs += SHED_FAILURE_RETRY_MS;
    await get();
    expect(calls).toBe(2);
  });
});
