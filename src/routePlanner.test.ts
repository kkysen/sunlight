import { describe, expect, it } from "vitest";
import { edgeShadeFromIndexes, SLICE_M } from "./route";
import { chooseDeparture, edgeArea, prefetchShadeTiles, walkArea } from "./routePlanner";
import { createShadowIndex, type ShadowIndex } from "./shadowIndex";
import { TileCache, type ManifestTile } from "./tileSource";
import { decodeTile, gridToLat, gridToLng, TILE_UNITS } from "./tiles";
import { addEdge, addNode, latToGrid, lngToGrid, type WalkGraph } from "./walkGraph";

/** Sun up with nothing to cast shadows: no shade anywhere. */
const SUNNY = createShadowIndex([], { azimuthDeg: 180, altitudeDeg: 30 });
/** Sun down: all shade. */
const DARK = createShadowIndex([], { azimuthDeg: 0, altitudeDeg: -10 }, { reference: { lng: 0, lat: 0 } });

const never = (): Promise<boolean> => Promise.resolve(false);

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
  it("grows the walk area to cover an edge poking out of it, so its outer part gets shadows too", () => {
    const area = walkArea([-73.98, 40.75], [-73.97, 40.76]);
    const graph = threeSlices().graph;
    graph.edgeGeometry = [[
      lngToGrid(area.west - 0.0002), latToGrid(area.north - 0.001),
      lngToGrid(area.west + 0.001), latToGrid(area.north + 0.0003),
    ]];
    const grown = edgeArea(graph, area);
    expect(grown.west).toBeCloseTo(area.west - 0.0002, 6);
    expect(grown.north).toBeCloseTo(area.north + 0.0003, 6);
    expect(grown.east).toBe(area.east);
    expect(grown.south).toBe(area.south);
    graph.edgeGeometry = [];
    expect(edgeArea(graph, area)).toEqual(area);
  });
});

describe("prefetchShadeTiles", () => {
  // Three full tiles in a row in Midtown, and a small area at the middle one's center,
  // about 460 m from its east and west edges, so a long low shadow reaches it from the neighbor on the sun's side.
  const tiles: ManifestTile[] = [9649, 9650, 9651].map((x) => ({
    x, y: 12313, minX: 0, minY: 0, maxX: TILE_UNITS, maxY: TILE_UNITS, buildings: 1, bytes: 1,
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
