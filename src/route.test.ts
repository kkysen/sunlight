import { describe, expect, it } from "vitest";
import type { Building } from "./buildings";
import { heightAlong, walkGroundFor } from "./ground";
import { createProjection, type MetricPoint } from "./projection";
import { chooseRoute, edgeShadeFromIndexes, findRoute, routeExposure, routeLine, SLICE_M, type EdgeShade } from "./route";
import { DEFAULT_MAX_SHADOW_LENGTH_M } from "./shadow";
import { createShadowIndex } from "./shadowIndex";
import { bisectedFraction, pointInPrismShadow } from "./shadowReference";
import { CELL_UNITS, decodeTerrainTile, TerrainField } from "./terrainTiles";
import { encodeTerrain, terrainGrid } from "./testTerrainTiles";
import { gridToLat, gridToLng, latToTileY, lngToTileX, TILE_UNITS } from "./tiles";
import { addEdge, addNode, metersPerUnit, type WalkGraph } from "./walkGraph";
import { WALK_FLAGS } from "./walkTiles";

/** A graph with 1 m per grid unit (the routing only needs consistent lengths). */
function emptyGraph(): WalkGraph {
  return {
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
}

/**
 * From `approach` meters west of S, to S, then to E 100 m east of S,
 * either directly (edge `direct`) or over M (edges `detourA` and `detourB`, about 120 m).
 */
function twoWays(approach: number) {
  const graph = emptyGraph();
  const origin = addNode(graph, -approach, 0);
  const s = addNode(graph, 0, 0);
  const m = addNode(graph, 50, 33);
  const e = addNode(graph, 100, 0);
  const toS = addEdge(graph, origin, s, 0, [-approach, 0, 0, 0]);
  const direct = addEdge(graph, s, e, 0, [0, 0, 100, 0]);
  const detourA = addEdge(graph, s, m, 0, [0, 0, 50, 33]);
  const detourB = addEdge(graph, m, e, 0, [50, 33, 100, 0]);
  return { graph, origin, s, e, toS, direct, detourA, detourB };
}

describe("chooseRoute", () => {
  const { graph, s, e, direct } = twoWays(10);
  /** The direct way is shaded, the detour sunny. */
  const shade: EdgeShade = (edge) => (edge === direct ? 1 : 0);

  it("takes a sunny detour in Sun mode only when it's within the allowed detour", async () => {
    const wide = await chooseRoute(graph, s, e, "sun", 0.3, shade);
    expect(wide?.route.lengthM).toBeCloseTo(2 * Math.hypot(50, 33), 6);
    expect(wide?.route.targetM).toBeCloseTo(wide?.route.lengthM ?? 0, 6);
    expect(wide?.shortest.lengthM).toBeCloseTo(100, 6);
    expect(wide?.shortest.targetM).toBe(0);
    const narrow = await chooseRoute(graph, s, e, "sun", 0.1, shade);
    expect(narrow?.route.lengthM).toBeCloseTo(100, 6);
  });

  it("walks much farther for sun only for a detour past the slider's", async () => {
    const { graph: far, s: from, e: to } = twoWays(10);
    // 12 times the direct way's length, over a corner far to the side.
    const corner = addNode(far, 50, 600);
    addEdge(far, from, corner, 0, [0, 0, 50, 600]);
    addEdge(far, corner, to, 0, [50, 600, 100, 0]);
    const sunny = new Set(far.adjacency[corner]);
    const onlyFar: EdgeShade = (edge) => (sunny.has(edge) ? 0 : 1);
    expect((await chooseRoute(far, from, to, "sun", 0.5, onlyFar))?.route.targetM).toBe(0);
    expect((await chooseRoute(far, from, to, "sun", 20, onlyFar))?.route.lengthM).toBeCloseTo(2 * Math.hypot(50, 600), 6);
  });

  it("prefers shade in Shade mode", async () => {
    const shady = await chooseRoute(graph, s, e, "shade", 0.3, (edge) => (edge === direct ? 0 : 1));
    expect(shady?.route.lengthM).toBeCloseTo(2 * Math.hypot(50, 33), 6);
    expect(shady?.route.targetM).toBeCloseTo(shady?.route.lengthM ?? 0, 6);
  });
});

describe("findRoute", () => {
  it("takes each edge's shade in the time slice the walk reaches it", () => {
    // S is reached in the second slice, when the direct way is sunny and the detour shaded.
    const { graph, origin, e, direct, toS } = twoWays(SLICE_M + 10);
    const slices: number[] = [];
    const shade: EdgeShade = (edge, slice) => {
      if (edge !== toS) {
        slices.push(slice);
      }
      return (edge === direct) === (slice === 0) ? 1 : 0;
    };
    const route = findRoute(graph, origin, e, "sun", 4, shade);
    expect(route?.edges).toEqual([toS, direct]);
    expect(route?.targetM).toBeCloseTo(SLICE_M + 10 + 100, 6);
    expect(new Set(slices)).toEqual(new Set([1]));
  });

  it("reaches later slices sooner for a slower walker", () => {
    const { graph, origin, e, toS } = twoWays(SLICE_M + 10);
    const slices: number[] = [];
    const shade: EdgeShade = Object.assign((edge: number, slice: number) => {
      if (edge !== toS) {
        slices.push(slice);
      }
      return 0;
    }, { sliceM: SLICE_M / 2 });
    findRoute(graph, origin, e, "sun", 4, shade);
    expect(new Set(slices)).toEqual(new Set([2]));
  });
});

describe("routeExposure", () => {
  it("colors every bend by the shade at the start of its edge, in walking order", () => {
    const { graph, origin, e, direct, toS } = twoWays(SLICE_M + 10);
    graph.edgeGeometry[direct] = [0, 0, 50, 0, 100, 0];
    const shade: EdgeShade = (edge, slice) => (edge === direct ? 0.2 : 0) + slice * 0.5;
    for (const [from, to, expected] of [
      [origin, e, [0, 0.7, 0.7]],
      [e, origin, [0.2, 0.2, 0]],
    ] as const) {
      const route = findRoute(graph, from, to, "shade", 0, shade);
      if (route === null) {
        throw new Error("Expected a connected walk");
      }
      expect(route.edges).toContain(toS);
      expect(routeLine(graph, route)).toHaveLength(expected.length + 1);
      expect(routeExposure(graph, route, shade)).toEqual(expected);
    }
  });

  it("has no segments on a zero-length walk", () => {
    const route = { edges: [], fromNodes: [], lengthM: 0, targetM: 0 };
    expect(routeExposure(emptyGraph(), route, () => 1)).toEqual([]);
  });
});

describe("edgeShadeFromIndexes", () => {
  it("counts covered, tunnel, and indoor edges as shaded, and others by their shadows", () => {
    const graph = emptyGraph();
    const a = addNode(graph, 0, 0);
    const b = addNode(graph, 100, 0);
    const open = addEdge(graph, a, b, 0, [0, 0, 100, 0]);
    const tunnel = addEdge(graph, a, b, WALK_FLAGS.tunnel, [0, 0, 100, 0]);
    const noBuildings = createShadowIndex([], { azimuthDeg: 180, altitudeDeg: 30 });
    const shade = edgeShadeFromIndexes(graph, [noBuildings]);
    expect(shade(open, 0)).toBe(0);
    expect(shade(tunnel, 3)).toBe(1);
  });
});

describe("the sides of a sidewalk", () => {
  const reference = { lng: -75.16, lat: 39.95 };
  const projection = createProjection(reference.lng, reference.lat);

  /** The shade of a way running 100 m east, just past a building to its west whose shadow ends `edgeM` north of it. */
  function shadeOf(edgeM: number, flags: number, mode: "sun" | "shade" | null): number {
    const graph = emptyGraph();
    const at = (x: number, y: number): [number, number] => projection.unproject(x, y);
    const grid = ([lng, lat]: [number, number]): [number, number] =>
      [lngToTileX(lng, 31), latToTileY(lat, 31)];
    const [ax, ay] = grid(at(0, 0));
    const [bx, by] = grid(at(100, 0));
    const edge = addEdge(graph, addNode(graph, ax, ay), addNode(graph, bx, by), flags, [ax, ay, bx, by]);
    const ring = [at(-20, edgeM), at(-1, edgeM), at(-1, edgeM + 30), at(-20, edgeM + 30)];
    const index = createShadowIndex([{ rings: [ring], heightM: 200 }], { azimuthDeg: 270, altitudeDeg: 20 }, { reference });
    return edgeShadeFromIndexes(graph, [index], null, null, mode)(edge, 0);
  }

  it("counts the sunnier or shadier side of a sidewalk", () => {
    expect(shadeOf(0.4, WALK_FLAGS.sidewalk, "sun")).toBe(0);
    expect(shadeOf(0.4, WALK_FLAGS.sidewalk, "shade")).toBe(1);
    expect(shadeOf(-0.4, WALK_FLAGS.sidewalk, "sun")).toBe(0);
    expect(shadeOf(-0.4, WALK_FLAGS.sidewalk, "shade")).toBe(1);
  });

  it("is only as wide as a sidewalk, and only for one", () => {
    expect(shadeOf(2, WALK_FLAGS.sidewalk, "shade")).toBe(0);
    expect(shadeOf(-2, WALK_FLAGS.sidewalk, "sun")).toBe(1);
    expect(shadeOf(0.4, 0, "shade")).toBe(0);
    expect(shadeOf(-0.4, WALK_FLAGS.sidewalk, null)).toBe(1);
  });
});

describe("edgeShadeFromIndexes on the ground", () => {
  const TX = 9650;
  const TY = 12309;
  const originX = TX * TILE_UNITS;
  const originY = TY * TILE_UNITS;
  const rowY = originY + 100 * CELL_UNITS;
  const colX = (col: number): number => originX + col * CELL_UNITS;
  const lat = gridToLat(rowY);
  const reference = { lng: gridToLng(colX(128)), lat };
  // The sun from the west, so the shadows run east along the row.
  const sun = { azimuthDeg: 270, altitudeDeg: 20 };
  const t = Math.tan((20 * Math.PI) / 180);

  function graphOnRow(): WalkGraph {
    return { ...emptyGraph(), metersPerUnit: metersPerUnit(lat) };
  }

  /** Nodes at the given columns of the row, each joined to the next by an edge with `flags`; the edges' ids. */
  function line(graph: WalkGraph, cols: number[], flags: number): number[] {
    const ids = cols.map((col) => {
      const existing = graph.nodeX.findIndex((X, i) => X === colX(col) && graph.nodeY[i] === rowY);
      return existing >= 0 ? existing : addNode(graph, colX(col), rowY);
    });
    return ids.slice(1).map((id, i) =>
      addEdge(graph, ids[i] as number, id, flags, [colX(cols[i] as number), rowY, colX(cols[i + 1] as number), rowY]));
  }

  /** A building over columns `col0` to `col1` of the row (10 cells across it), `heightM` tall. */
  function building(col0: number, col1: number, heightM: number): Building {
    const ring: Array<[number, number]> = [
      [colX(col0), rowY - 5 * CELL_UNITS],
      [colX(col1), rowY - 5 * CELL_UNITS],
      [colX(col1), rowY + 5 * CELL_UNITS],
      [colX(col0), rowY + 5 * CELL_UNITS],
    ].map(([X, Y]): [number, number] => [gridToLng(X as number), gridToLat(Y as number)]);
    return { rings: [ring], heightM };
  }

  it("shades a bridge deck at its own height, not the river's below it", () => {
    // 5 m ground west of column 100 and east of 200, and a pit between (read as the floor, -1 m).
    const river = new TerrainField([
      decodeTerrainTile(encodeTerrain(TX, TY, terrainGrid((_r, c) => (c < 100 || c > 200 ? 50 : -150)))),
    ]);
    const graph = graphOnRow();
    line(graph, [40, 90], WALK_FLAGS.street);
    const [deck] = line(graph, [90, 150, 210], WALK_FLAGS.bridge);
    line(graph, [210, 240], WALK_FLAGS.street);
    const ground = walkGroundFor(graph, river);
    // 20 m tall on 5 m ground, its east wall at column 80.
    const tower = building(70, 80, 20);
    const index = createShadowIndex([tower], sun, { reference, terrain: { ground: river, floorM: -1 } });
    const shade = edgeShadeFromIndexes(graph, [index], null, ground)(deck as number, 0);
    const project = (col: number): number => index.projection.project(gridToLng(colX(col)), lat)[0];
    // The deck is at 5 m, as the roof's base: the shadow ends 20 / t past the wall, not 26 / t as on the river's floor.
    const expected = (project(80) + 20 / t - project(90)) / (project(150) - project(90));
    expect(expected).toBeGreaterThan(0.05);
    expect(shade).toBeCloseTo(expected, 6);
  });

  it("shades an edge down a slope stretch by stretch, as the 3D reference does along its profile", () => {
    // 30 m west of column 100, falling 1.5 m a cell to 6 m at column 116, level beyond.
    const cliff = new TerrainField([
      decodeTerrainTile(encodeTerrain(TX, TY, terrainGrid((_r, c) => (c <= 100 ? 300 : c >= 116 ? 60 : 300 - 15 * (c - 100))))),
    ]);
    const graph = graphOnRow();
    const [edge] = line(graph, [60, 200], WALK_FLAGS.street);
    // A bend, so the profile's breakpoints fall inside the polyline's segments.
    graph.edgeGeometry[edge as number] = [colX(60), rowY, colX(108), rowY + 2 * CELL_UNITS, colX(200), rowY];
    const ground = walkGroundFor(graph, cliff);
    const profile = ground.profile(edge as number);
    expect(profile.distanceM.length).toBeGreaterThan(3);
    const tower = building(50, 58, 60);
    const index = createShadowIndex([tower], sun, { reference, terrain: { ground: cliff, floorM: 6 } });
    const shade = edgeShadeFromIndexes(graph, [index], null, ground)(edge as number, 0);
    // The reference: points along the polyline at their profile height, against the tower's prism.
    const geometry = graph.edgeGeometry[edge as number] ?? [];
    const points = [0, 2, 4].map((i): MetricPoint =>
      index.projection.project(gridToLng(geometry[i] as number), gridToLat(geometry[i + 1] as number)));
    const lengths = [Math.hypot(...minus(points[1], points[0])), Math.hypot(...minus(points[2], points[1]))];
    const total = (lengths[0] as number) + (lengths[1] as number);
    const lengthM = graph.edgeLengthM[edge as number] ?? 0;
    const prism = {
      rings: [tower.rings[0]?.map(([lng, rLat]) => index.projection.project(lng, rLat)) ?? []],
      roofM: 30 + 60,
    };
    const along = (w: number): MetricPoint => {
      const s = w * total;
      const [a, b, part] = s <= (lengths[0] as number)
        ? [points[0], points[1], s / (lengths[0] as number)]
        : [points[1], points[2], (s - (lengths[0] as number)) / (lengths[1] as number)];
      return [(a as MetricPoint)[0] + part * ((b as MetricPoint)[0] - (a as MetricPoint)[0]), (a as MetricPoint)[1] + part * ((b as MetricPoint)[1] - (a as MetricPoint)[1])];
    };
    // `bisectedFraction` with the parameter as the "height", so the reference can look up the profile itself.
    const want = bisectedFraction([0, 0], [1, 0], 0, 1, (_point, w) =>
      pointInPrismShadow(along(w), heightAlong(profile, w * lengthM), prism, sun, DEFAULT_MAX_SHADOW_LENGTH_M));
    expect(want).toBeGreaterThan(0.2);
    expect(want).toBeLessThan(0.9);
    expect(shade).toBeCloseTo(want, 6);
  });
});

function minus(a: MetricPoint | undefined, b: MetricPoint | undefined): [number, number] {
  return [(a?.[0] ?? 0) - (b?.[0] ?? 0), (a?.[1] ?? 0) - (b?.[1] ?? 0)];
}
