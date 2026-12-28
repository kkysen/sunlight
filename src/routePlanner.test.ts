import { describe, expect, it } from "vitest";
import { DeckSource } from "./decks";
import { edgeShadeFromIndexes, findRoute, SLICE_M } from "./route";
import { allowedDetour, chooseDeparture, edgeArea, emptyMemo, planRoute, prefetchShadeTiles, type RoutePlanRequest } from "./routePlanner";
import { createShadowIndex, type ShadowIndex } from "./shadowIndex";
import { decodeTerrainTile, type TerrainData } from "./terrainTiles";
import { encodeWalk } from "./testWalkTiles";
import { TileCache, type BuildingData, type ManifestTile } from "./tileSource";
import { decodeTile, gridToLat, gridToLng, TILE_UNITS } from "./tiles";
import { addEdge, addNode, latToGrid, lngToGrid, type WalkData, type WalkGraph } from "./walkGraph";
import { decodeWalkTile } from "./walkTiles";

/** Sun up with nothing to cast shadows: no shade anywhere. */
const SUNNY = createShadowIndex([], { azimuthDeg: 180, altitudeDeg: 30 });
/** Sun down: all shade. */
const DARK = createShadowIndex([], { azimuthDeg: 0, altitudeDeg: -10 }, { reference: { lng: 0, lat: 0 } });

const never = (): Promise<boolean> => Promise.resolve(false);

describe("allowedDetour", () => {
  it("keeps the slider's whole range, and stops longer ones by the walk's length", () => {
    expect(allowedDetour(0.5, 8000, false)).toBe(0.5);
    expect(allowedDetour(3, 8000, false)).toBe(0.5);
    expect(allowedDetour(3, 3000, false)).toBe(2);
    expect(allowedDetour(3, 1000, false)).toBe(3);
  });

  it("stops sooner for a window of departures, but not a short walk's", () => {
    expect(allowedDetour(0.5, 6000, true)).toBe(0.3);
    expect(allowedDetour(0.5, 4000, true)).toBe(0.5);
    expect(allowedDetour(3, 3250, true)).toBe(1);
  });
});

describe("planRoute with missing tiles", () => {
  // A short eastbound walk across one tile in Midtown.
  const x = 9650;
  const y = 12313;
  const street = encodeWalk(x, y, [[25000, 32000], [40000, 32000]], [[0, 1, 0, []]]);
  const walk: WalkData = {
    version: "v",
    tiles: new Map([[`${x}/${y}`, { x, y, nodes: 2, edges: 1 }]]),
    cache: new TileCache(() => Promise.resolve(street), 1, decodeWalkTile),
  };
  const request: RoutePlanRequest = {
    from: [gridToLng(x * TILE_UNITS + 27000), gridToLat(y * TILE_UNITS + 32000)],
    to: [gridToLng(x * TILE_UNITS + 38000), gridToLat(y * TILE_UNITS + 32000)],
    departureMs: Date.parse("2026-06-15T13:00:00-04:00"),
    mode: "shade",
    detour: 0.15,
  };
  const offline = (): Promise<never> => Promise.reject(new Error("offline"));
  const buildings: BuildingData = {
    version: "v",
    manifest: {
      maxHeightM: 300,
      tiles: [{ x, y, minX: 0, minY: 0, maxX: TILE_UNITS, maxY: TILE_UNITS, buildings: 1 }],
    },
    tiles: new TileCache(offline, 1, decodeTile),
  };

  it("reports missing shadow tiles even when the walking tile loaded", async () => {
    for (const windowMs of [0, 3600_000]) {
      const plan = await planRoute(walk, buildings, { ...request, windowMs }, never);
      expect(plan?.type === "route" && plan.failedTiles).toBeGreaterThan(0);
    }
  });

  it("waits for the decks near the walk, reports those that fail, and plans afresh once they load", async () => {
    const [west, north] = request.from;
    const tile = { x: 1, y: 1, west, south: north - 0.001, east: west + 0.001, north, maxTopM: 20, decks: 1, bytes: 1 };
    // Past the reach of any shadow.
    const far = { ...tile, x: 2, west: west + 1, east: west + 1.001 };
    const asked: number[] = [];
    let online = false;
    const source = new DeckSource([tile, far], "v", async (tileX) => {
      asked.push(tileX);
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (!online) {
        throw new Error("offline");
      }
      const ring: Array<[number, number]> = [[tile.west, tile.south], [tile.east, tile.south], [tile.east, tile.north]];
      return { ...tile, decks: [{ kind: "road", topM: 20, bottomM: 18, groundM: 5, rings: [ring] }] };
    });
    const empty: BuildingData = { ...buildings, manifest: { maxHeightM: 0, tiles: [] } };
    const memo = emptyMemo();
    const failures = async (): Promise<number | null> => {
      const plan = await planRoute(walk, empty, request, never, null, null, null, null, memo, source);
      return plan?.type === "route" ? plan.failedTiles : null;
    };
    expect(await failures()).toBe(1);
    const partial = memo.walk;
    expect(await failures()).toBe(1);
    expect(memo.walk).toBe(partial);
    online = true;
    expect(await failures()).toBe(0);
    const whole = memo.walk;
    expect(whole).not.toBe(partial);
    expect(await failures()).toBe(0);
    expect(memo.walk).toBe(whole);
    expect(asked).toEqual([1, 1, 1]);
  });

  it("keeps only the first departure when there is no building data to compare", async () => {
    const plan = await planRoute(walk, null, { ...request, mode: "sun", windowMs: 3600_000 }, never);
    expect(plan).toMatchObject({
      type: "route",
      lengthOnly: "noShadowData",
      window: {
        departureMs: request.departureMs,
        departures: [{ departureMs: request.departureMs, targetFraction: 0 }],
      },
    });
  });

  it("distinguishes an offline walking tile from a place with no walkable ways", async () => {
    const missing = { ...walk, cache: new TileCache(offline, 1, decodeWalkTile) };
    const plan = await planRoute(missing, buildings, request, never);
    expect(plan).toMatchObject({ type: "none", reason: expect.stringContaining("data") });
  });

  it("warns about missing terrain by day and skips it for a night walk", async () => {
    let reads = 0;
    const terrain: TerrainData = {
      version: "v",
      manifest: { tiles: [{ x, y, minDm: 0, maxDm: 100, noData: 0 }] },
      tiles: new TileCache(() => {
        reads++;
        return offline();
      }, 1, decodeTerrainTile),
    };
    const empty = { ...buildings, manifest: { maxHeightM: 0, tiles: [] } };
    for (const windowMs of [0, 3600_000]) {
      const night = { ...request, departureMs: Date.parse("2026-06-15T23:00:00-04:00"), windowMs };
      const plan = await planRoute(walk, empty, night, never, null, null, null, terrain);
      expect(plan).toMatchObject({ type: "route", lengthOnly: "sunDown", failedTiles: 0 });
      if (plan?.type === "route") {
        expect(plan.targetM).toBe(plan.lengthM);
        expect(plan.window?.departures.length).toBe(windowMs === 0 ? undefined : 7);
      }
    }
    expect(reads).toBe(0);
    const day = await planRoute(walk, empty, request, never, null, null, null, terrain);
    expect(day).toMatchObject({ type: "route", failedTiles: 1 });
  });

  it("keeps looking for sun when the departure window crosses sunrise", async () => {
    const empty = { ...buildings, manifest: { maxHeightM: 0, tiles: [] } };
    const dawn = { ...request, mode: "sun", departureMs: Date.parse("2026-06-15T05:00:00-04:00"), windowMs: 3600_000 } as const;
    const plan = await planRoute(walk, empty, dawn, never);
    expect(plan).toMatchObject({ type: "route", lengthOnly: null });
    if (plan?.type === "route") {
      expect(plan.window?.departureMs).toBeGreaterThan(dawn.departureMs);
      expect(plan.targetM).toBe(plan.lengthM);
    }
  });
});

/** A straight walk of three edges, each one slice long, so edge `j` is reached in slice `j`. */
function threeSlices(): { graph: WalkGraph; start: number; end: number } {
  const graph: WalkGraph = {
    nodeX: [],
    nodeY: [],
    adjacency: [],
    edgeA: [],
    edgeB: [],
    edgeFlags: [],
    edgeLengthM: [],
    edgeGeometry: [],
    metersPerUnit: 1,
  };
  const nodes = [0, 1, 2, 3].map((i) => addNode(graph, i * SLICE_M, 0));
  for (let i = 0; i < 3; i++) {
    addEdge(graph, nodes[i] ?? 0, nodes[i + 1] ?? 0, 0, [i * SLICE_M, 0, (i + 1) * SLICE_M, 0]);
  }
  return { graph, start: nodes[0] ?? 0, end: nodes[3] ?? 0 };
}

/** Indexes from a pattern of sunny slices, recording which slices were built. */
function slicesFrom(sunny: (slice: number) => boolean): { built: number[]; indexAt: (slice: number) => Promise<ShadowIndex> } {
  const built: number[] = [];
  return {
    built,
    indexAt: (slice) => {
      built.push(slice);
      return Promise.resolve(sunny(slice) ? SUNNY : DARK);
    },
  };
}

describe("chooseDeparture", () => {
  // Sunny only in slices 2 and 3 of the first departure's time line.
  const sunny = (slice: number): boolean => slice === 2 || slice === 3;
  const steps = { departures: 4, stepSlices: 1, slices: 3 };

  it("builds each slice once and shifts it into every later departure", async () => {
    const { graph, start, end } = threeSlices();
    const { built, indexAt } = slicesFrom(sunny);
    const result = await chooseDeparture(graph, start, end, "sun", 0.3, steps, indexAt, never);
    expect(built).toEqual([0, 1, 2, 3, 4, 5]);
    // Departure k walks slices k, k + 1, and k + 2.
    expect(result?.fractions.map((f) => f * 3)).toEqual([1, 2, 2, 1].map((n) => expect.closeTo(n, 6)));
  });

  it("remeasures the same shortest path at every departure without another search", async () => {
    const { graph, start, end } = threeSlices();
    const shortest = findRoute(graph, start, end, "sun", 0, () => 1);
    const result = await chooseDeparture(
      graph, start, end, "sun", 0, steps, slicesFrom(sunny).indexAt, never, undefined, null, shortest,
    );
    expect(result?.choice.runs).toBe(0);
    expect(result?.choice.route.edges).toEqual(shortest?.edges);
    expect(result?.fractions.map((f) => f * 3)).toEqual([1, 2, 2, 1].map((n) => expect.closeTo(n, 6)));
    expect(result?.best).toBe(1);
  });

  it("picks the departure most in the target, ties going to the earliest", async () => {
    const { graph, start, end } = threeSlices();
    const sun = await chooseDeparture(graph, start, end, "sun", 0.3, steps, slicesFrom(sunny).indexAt, never);
    expect(sun?.best).toBe(1);
    expect(sun?.choice.route.targetM).toBeCloseTo(2 * SLICE_M, 6);
    expect(sun?.sunDown).toBe(false);
    // In Shade mode, departures 0 and 3 are both two thirds in shade.
    const shade = await chooseDeparture(graph, start, end, "shade", 0.3, steps, slicesFrom(sunny).indexAt, never);
    expect(shade?.best).toBe(0);
  });

  it("keeps the first departure unless a later one gains enough", async () => {
    const { graph, start, end } = threeSlices();
    const choose = (leastGain: number) =>
      chooseDeparture(graph, start, end, "sun", 0.3, steps, slicesFrom(sunny).indexAt, never, undefined, null, null, leastGain);
    // The second departure is in the sun for two thirds of its walk, and the first for one third.
    expect((await choose(0.3))?.best).toBe(1);
    const kept = await choose(0.4);
    expect(kept?.best).toBe(0);
    expect(kept?.fractions).toHaveLength(4);
    expect(kept?.choice.route.targetM).toBeCloseTo(SLICE_M, 6);
  });

  it("steps by several slices", async () => {
    const { graph, start, end } = threeSlices();
    const { built, indexAt } = slicesFrom((slice) => slice >= 4);
    const result = await chooseDeparture(
      graph, start, end, "sun", 0.3, { departures: 3, stepSlices: 2, slices: 3 }, indexAt, never,
    );
    expect(built).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(result?.fractions.map((f) => f * 3)).toEqual([0, 1, 3].map((n) => expect.closeTo(n, 6)));
    expect(result?.best).toBe(2);
  });

  it("counts sun-down slices as shade", async () => {
    const { graph, start, end } = threeSlices();
    const allDark = { departures: 2, stepSlices: 1, slices: 3 };
    const sun = await chooseDeparture(graph, start, end, "sun", 0.3, allDark, slicesFrom(() => false).indexAt, never);
    expect(sun?.fractions).toEqual([0, 0]);
    expect(sun?.best).toBe(0);
    expect(sun?.sunDown).toBe(true);
    const shade = await chooseDeparture(graph, start, end, "shade", 0.3, allDark, slicesFrom(() => false).indexAt, never);
    expect(shade?.fractions).toEqual([1, 1]);
    // After sunset (slices 1 on), the later departure is all in shade.
    const sunset = await chooseDeparture(graph, start, end, "shade", 0.3, allDark, slicesFrom((s) => s === 0).indexAt, never);
    expect(sunset?.best).toBe(1);
    expect(sunset?.fractions[1]).toBe(1);
  });

  it("stops between departures when the checkpoint says so", async () => {
    const { graph, start, end } = threeSlices();
    const { built, indexAt } = slicesFrom(sunny);
    let calls = 0;
    const result = await chooseDeparture(graph, start, end, "sun", 0.3, steps, indexAt, () => {
      calls += 1;
      return Promise.resolve(calls > 1);
    });
    expect(result).toBeNull();
    // The first departure's slices, and none of the next.
    expect(built).toEqual([0, 1, 2]);
  });
});

describe("edgeShadeFromIndexes with the sun down", () => {
  it("counts every edge as shaded, and reads slices added later", () => {
    const { graph } = threeSlices();
    const indexes: ShadowIndex[] = [SUNNY];
    const shade = edgeShadeFromIndexes(graph, indexes);
    expect(shade(0, 0)).toBe(0);
    indexes.push(DARK);
    expect(shade(0, 1)).toBe(1);
    expect(shade(0, 0)).toBe(0);
  });
});

describe("edgeArea", () => {
  it("is the box around just the edges asked for", () => {
    const graph = threeSlices().graph;
    const box = (west: number, south: number, east: number, north: number): number[] =>
      [lngToGrid(west), latToGrid(north), lngToGrid(east), latToGrid(south)];
    graph.edgeGeometry = [box(-73.99, 40.75, -73.98, 40.76), box(-73.985, 40.74, -73.97, 40.755), box(-74.1, 40.6, -73.9, 40.9)];
    const area = edgeArea(graph, [0, 1]);
    expect(area?.west).toBeCloseTo(-73.99, 4);
    expect(area?.south).toBeCloseTo(40.74, 4);
    expect(area?.east).toBeCloseTo(-73.97, 4);
    expect(area?.north).toBeCloseTo(40.76, 4);
    expect(edgeArea(graph, [])).toBeNull();
  });
});

describe("prefetchShadeTiles", () => {
  // Three full tiles in a row in Midtown, and a small area at the middle one's center,
  // about 460 m from its east and west edges, so a long low shadow reaches it from the neighbor on the sun's side.
  const tiles: ManifestTile[] = [9649, 9650, 9651].map((x) => ({
    x, y: 12313, minX: 0, minY: 0, maxX: TILE_UNITS, maxY: TILE_UNITS, buildings: 1,
  }));
  const centerX = 9650.5 * TILE_UNITS;
  const centerY = 12313.5 * TILE_UNITS;
  const area = {
    west: gridToLng(centerX - 10),
    south: gridToLat(centerY + 10),
    east: gridToLng(centerX + 10),
    north: gridToLat(centerY - 10),
  };
  const east = { azimuthDeg: 90, altitudeDeg: 5 };
  const west = { azimuthDeg: 270, altitudeDeg: 5 };

  function prefetched(capacity: number): string[] {
    const fetched: string[] = [];
    const cache = new TileCache((x, y) => {
      fetched.push(`${x}/${y}`);
      return Promise.reject(new Error("offline"));
    }, capacity, decodeTile);
    prefetchShadeTiles({ manifest: { maxHeightM: 300, tiles }, version: "v", tiles: cache }, null, area, [east, west]);
    return fetched.sort();
  }

  it("fetches every sun's tiles at once", () => {
    expect(prefetched(24)).toEqual(["9649/12313", "9650/12313", "9651/12313"]);
  });

  it("stops at the first sun whose tiles would overflow the cache", () => {
    expect(prefetched(2)).toEqual(["9650/12313", "9651/12313"]);
  });

  it("never evicts a tile an earlier call started, when its area is larger", () => {
    const fetched: string[] = [];
    const cache = new TileCache((x, y) => {
      fetched.push(`${x}/${y}`);
      return Promise.reject(new Error("offline"));
    }, 2, decodeTile);
    const data = { manifest: { maxHeightM: 300, tiles }, version: "v", tiles: cache };
    const larger = { ...area, west: area.west - 0.001, east: area.east + 0.001 };
    const started = prefetchShadeTiles(data, null, area, [east]);
    expect([...started.buildings].sort()).toEqual(["9650/12313", "9651/12313"]);
    // Alone, the west sun's tile would fit and push one of those two out of the cache.
    const all = prefetchShadeTiles(data, null, larger, [west, east], started);
    expect(fetched.sort()).toEqual(["9650/12313", "9651/12313"]);
    expect([...all.buildings].sort()).toEqual(["9650/12313", "9651/12313"]);
  });
});
