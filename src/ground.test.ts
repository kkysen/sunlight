import { describe, expect, it } from "vitest";
import { buildingBases, heightAlong, treeBases, WalkGround, walkGroundFor } from "./ground";
import { CELL_UNITS, decodeTerrainTile, TerrainField } from "./terrainTiles";
import { encodeTerrain, terrainGrid } from "./testTerrainTiles";
import { readLocal, readLocalData, readLocalRaw } from "./localTiles";
import { encode } from "./testTiles";
import { decodeTile, gridToLat, gridToLng, TILE_UNITS } from "./tiles";
import type { DecodedTreeTile, Tree } from "./treeTiles";
import type { Bounds } from "./tileSource";
import { addEdge, addNode, buildWalkGraph, latToGrid, lngToGrid, metersPerUnit, tileRange, type WalkGraph } from "./walkGraph";
import { decodeWalkTile, WALK_FLAGS, type WalkTile } from "./walkTiles";

const TX = 9650;
const TY = 12309;

function planeTile(x: number, y: number, at: (row: number, col: number) => number): ReturnType<typeof decodeTerrainTile> {
  return decodeTerrainTile(encodeTerrain(x, y, terrainGrid(at)));
}

/** A rectangle's ring, in the tile's grid units (a polygon with one ring). */
function square(x0: number, y0: number, x1: number, y1: number): Array<Array<[number, number]>> {
  return [
    [
      [x0, y0],
      [x1, y0],
      [x1, y1],
      [x0, y1],
    ],
  ];
}

describe("buildingBases", () => {
  const flat = new TerrainField([planeTile(TX, TY, () => 150)]);

  it("gives a building on a plane the plane's height", () => {
    const tile = decodeTile(encode(TX, TY, [[300, [square(5000, 6000, 9000, 9000)]]]));
    expect(Array.from(buildingBases(tile, flat))).toEqual([15]);
  });

  it("gives a building on a 1:2 slope the mean of its outer ring's vertices", () => {
    // Rising 0.5 m per meter eastward: a cell is about 3.6 m, so 1.8 m, 18 dm per column.
    const slope = new TerrainField([planeTile(TX, TY, (_r, c) => 100 + 18 * c)]);
    const x0 = 10 * CELL_UNITS;
    const x1 = 14 * CELL_UNITS;
    const tile = decodeTile(encode(TX, TY, [[300, [square(x0, 6000, x1, 9000)]]]));
    // The ring's vertices are at columns 10 and 14, two each: the mean is column 12.
    expect(buildingBases(tile, slope)[0]).toBeCloseTo((100 + 18 * 12) / 10, 4);
  });

  it("uses only the outer ring, and each polygon of a building on its own", () => {
    const outer = square(2560, 6000, 3584, 9000);
    const hole = square(2800, 6200, 3000, 6400);
    const slope = new TerrainField([planeTile(TX, TY, (_r, c) => 100 + 18 * c)]);
    const tile = decodeTile(encode(TX, TY, [[300, [[outer[0] as Array<[number, number]>, hole[0] as Array<[number, number]>], square(10 * 256, 0, 12 * 256, 256)]]]));
    expect(tile.count).toBe(2);
    const bases = buildingBases(tile, slope);
    expect(bases[0]).toBeCloseTo((100 + 18 * 12) / 10, 4);
    expect(bases[1]).toBeCloseTo((100 + 18 * 11) / 10, 4);
  });

  it("is NaN without terrain: a missing tile, or one vertex outside the loaded tiles", () => {
    const tile = decodeTile(encode(TX, TY, [[300, [square(5000, 6000, 9000, 9000)]]]));
    expect(buildingBases(tile, new TerrainField([])).every(Number.isNaN)).toBe(true);
    const edge = decodeTile(encode(TX, TY, [[300, [square(TILE_UNITS - 500, 6000, TILE_UNITS + 500, 9000)]]]));
    expect(buildingBases(edge, flat)[0]).toBeNaN();
    expect(buildingBases(edge, new TerrainField([planeTile(TX, TY, () => 150), planeTile(TX + 1, TY, () => 150)]))[0]).toBeCloseTo(15, 4);
  });

  it("keeps the bases per tile and terrain", () => {
    const tile = decodeTile(encode(TX, TY, [[300, [square(5000, 6000, 9000, 9000)]]]));
    expect(buildingBases(tile, flat)).toBe(buildingBases(tile, flat));
    const other = new TerrainField([planeTile(TX, TY, () => 200)]);
    expect(buildingBases(tile, other)[0]).toBeCloseTo(20, 4);
    expect(buildingBases(tile, flat)[0]).toBeCloseTo(15, 4);
  });
});

describe("treeBases", () => {
  function tree(x: number, y: number): Tree {
    return {
      lng: gridToLng(TX * TILE_UNITS + x),
      lat: gridToLat(TY * TILE_UNITS + y),
      radiusM: 3,
      baseM: 2,
      topM: 9,
      evergreen: false,
    };
  }

  it("reads the terrain at each trunk, and NaN outside the loaded tiles", () => {
    const slope = new TerrainField([planeTile(TX, TY, (_r, c) => 100 + 18 * c)]);
    const tile: DecodedTreeTile = { x: TX, y: TY, trees: [tree(10 * CELL_UNITS, 5000), tree(20.5 * CELL_UNITS, 9000), tree(-100, 0)] };
    const bases = treeBases(tile, slope);
    expect(bases[0]).toBeCloseTo((100 + 180) / 10, 4);
    expect(bases[1]).toBeCloseTo((100 + 18 * 20.5) / 10, 4);
    expect(bases[2]).toBeNaN();
    expect(treeBases(tile, slope)).toBe(bases);
  });
});

describe("real building tiles", () => {
  it("puts Morningside Drive's bases within 1 m of the city's `ground_elevation` at the median (skipped without local data)", async (context) => {
    const tileBytes = await readLocal("15/9652/12308.bin");
    if (tileBytes === null) {
      context.skip();
      return;
    }
    const terrainTiles = [];
    for (let tx = 9651; tx <= 9653; tx++) {
      for (let ty = 12307; ty <= 12309; ty++) {
        const bytes = await readLocalData("terrain", `15/${tx}/${ty}.bin`);
        if (bytes === null) {
          context.skip();
          return;
        }
        terrainTiles.push(decodeTerrainTile(bytes));
      }
    }
    const tile = decodeTile(tileBytes);
    const bases = buildingBases(tile, new TerrainField(terrainTiles));
    // The city's rows (feet) by the middle of their footprint's bounding box, in 1e-5 degrees.
    const centerKey = (lng: number, lat: number): string => `${Math.round(lng * 1e5)}/${Math.round(lat * 1e5)}`;
    const west = gridToLng(tile.x * TILE_UNITS);
    const east = gridToLng((tile.x + 1) * TILE_UNITS);
    const north = gridToLat(tile.y * TILE_UNITS);
    const south = gridToLat((tile.y + 1) * TILE_UNITS);
    const groundByCenter = new Map<string, number>();
    let pages = 0;
    for (; ; pages++) {
      const raw = await readLocalRaw("buildings", `page-${String(pages).padStart(4, "0")}.csv`);
      if (raw === null) {
        break;
      }
      for (const line of new TextDecoder().decode(raw).split("\n")) {
        const first = /MULTIPOLYGON \(\(\((-?\d+\.\d+) (-?\d+\.\d+)/.exec(line);
        if (first === null || Number(first[1]) < west - 0.001 || Number(first[1]) > east + 0.001
          || Number(first[2]) < south - 0.001 || Number(first[2]) > north + 0.001) {
          continue;
        }
        const feet = Number(/^(?:"[^"]*",){4}"([^"]*)"/.exec(line)?.[1]);
        if (!(feet > 0)) {
          continue;
        }
        const points = [...line.matchAll(/(-?\d+\.\d+) (-?\d+\.\d+)/g)].map((m) => [Number(m[1]), Number(m[2])] as const);
        const lngs = points.map(([lng]) => lng);
        const lats = points.map(([, lat]) => lat);
        groundByCenter.set(centerKey((Math.min(...lngs) + Math.max(...lngs)) / 2, (Math.min(...lats) + Math.max(...lats)) / 2), feet * 0.3048);
      }
    }
    // The data release has the tiles, but not the city's rows.
    if (pages === 0) {
      context.skip();
      return;
    }
    const differences: number[] = [];
    for (let i = 0; i < tile.count; i++) {
      const w = tile.bounds[4 * i] ?? 0;
      const s = tile.bounds[4 * i + 1] ?? 0;
      const e = tile.bounds[4 * i + 2] ?? 0;
      const n = tile.bounds[4 * i + 3] ?? 0;
      const ground = groundByCenter.get(centerKey((w + e) / 2, (s + n) / 2));
      const base = bases[i] ?? NaN;
      if (ground !== undefined && !Number.isNaN(base)) {
        differences.push(Math.abs(base - ground));
      }
    }
    expect(differences.length).toBeGreaterThan(100);
    differences.sort((a, b) => a - b);
    expect(differences[Math.floor(differences.length / 2)]).toBeLessThanOrEqual(1);
  });
});

describe("WalkGround", () => {
  const originX = TX * TILE_UNITS;
  const originY = TY * TILE_UNITS;
  const rowY = originY + 100 * CELL_UNITS;
  const colX = (col: number): number => originX + col * CELL_UNITS;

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
      metersPerUnit: metersPerUnit(40.8),
    };
  }

  /** Nodes at the given columns of one row (reusing those already there), each joined to the next by an edge with `flags`. */
  function line(graph: WalkGraph, cols: number[], flags: number): number[] {
    const ids = cols.map((col) => {
      const existing = graph.nodeX.findIndex((X, i) => X === colX(col) && graph.nodeY[i] === rowY);
      return existing >= 0 ? existing : addNode(graph, colX(col), rowY);
    });
    for (let i = 1; i < ids.length; i++) {
      addEdge(graph, ids[i - 1] as number, ids[i] as number, flags, [colX(cols[i - 1] as number), rowY, colX(cols[i] as number), rowY]);
    }
    return ids;
  }

  /** 5 m ground west of column 100, 9 m east of column 200, and a pit between (read as the floor). */
  const river = new TerrainField([planeTile(TX, TY, (_r, c) => (c < 100 ? 50 : c > 200 ? 90 : -150))]);

  it("gives a bridge chain cut by the graph's border its one known end's height, not the pit's", () => {
    const graph = emptyGraph();
    const street = line(graph, [60, 90], WALK_FLAGS.street);
    // The chain runs on over the pit and ends at 210 with no street edge, as if cut by the border.
    const bridge = line(graph, [90, 110, 130, 160, 190, 210], WALK_FLAGS.bridge);
    const ground = new WalkGround(graph, river);
    expect(ground.nodeHeightM(street[0] as number)).toBeCloseTo(5, 4);
    expect(bridge[0]).toBe(street[1]);
    for (const node of bridge) {
      expect(ground.nodeHeightM(node)).toBeCloseTo(5, 4);
    }
    // The profile of an edge over the pit is 5 m all along.
    const profile = ground.profile(graph.edgeA.length - 2);
    expect(Array.from(profile.heightM)).toEqual([5, 5]);
  });

  it("interpolates linearly in walked distance between two land ends", () => {
    const graph = emptyGraph();
    const west = line(graph, [60, 90], WALK_FLAGS.street);
    const bridge = line(graph, [90, 110, 150, 210], WALK_FLAGS.bridge);
    const east = line(graph, [210, 230], WALK_FLAGS.street);
    const ground = new WalkGround(graph, river);
    const first = bridge[0] as number;
    const last = bridge[3] as number;
    expect(ground.nodeHeightM(first)).toBeCloseTo(5, 4);
    expect(ground.nodeHeightM(last)).toBeCloseTo(9, 4);
    // 90 to 210 is 120 cells; node 110 is 20 cells in, node 150 is 60.
    expect(ground.nodeHeightM(bridge[1] as number)).toBeCloseTo(5 + 4 * (20 / 120), 3);
    expect(ground.nodeHeightM(bridge[2] as number)).toBeCloseTo(7, 3);
    expect(ground.nodeHeightM(west[0] as number)).toBeCloseTo(5, 4);
    expect(ground.nodeHeightM(east[1] as number)).toBeCloseTo(9, 4);
    // An edge's profile runs between its nodes' heights: the span from 110 to 150 is edge 2 of the bridge.
    const profile = ground.profile(graph.edgeA.length - 3);
    expect(Array.from(profile.heightM)).toEqual([expect.closeTo(5 + 4 * (20 / 120), 3), expect.closeTo(7, 3)]);
    expect(heightAlong(profile, graph.edgeLengthM[graph.edgeA.length - 3] as number / 2)).toBeCloseTo(5 + 4 * (40 / 120), 3);
  });

  it("makes a node that touches a bridge and a street an end, even in the middle of the chain", () => {
    const graph = emptyGraph();
    line(graph, [40, 60], WALK_FLAGS.street);
    const bridge = line(graph, [60, 110, 150, 190, 210], WALK_FLAGS.bridge);
    line(graph, [210, 230], WALK_FLAGS.street);
    // A ramp at column 150, over the pit, reaches a street.
    const ramp = addNode(graph, colX(150), rowY + 5 * CELL_UNITS);
    addEdge(graph, bridge[2] as number, ramp, WALK_FLAGS.street, [colX(150), rowY, colX(150), rowY + 5 * CELL_UNITS]);
    const ground = new WalkGround(graph, river);
    // The ends are 60 (5 m), 150 (the pit's floor, -1 m), and 210 (9 m): 110 is 50 of the 90 cells from 60 to 150.
    expect(ground.nodeHeightM(bridge[2] as number)).toBeCloseTo(-1, 4);
    expect(ground.nodeHeightM(bridge[1] as number)).toBeCloseTo(5 - 6 * (50 / 90), 3);
    expect(ground.nodeHeightM(bridge[3] as number)).toBeCloseTo(-1 + 10 * (40 / 60), 3);
  });

  it("interpolates between the two ends that bracket a node, not its two nearest ends through another end", () => {
    // Ground 2 m at column 39, 3 m at column 40 (a stair's top, with a street edge), and 22 m at column 59.
    const heights = new Map([[39, 20], [40, 30], [59, 220]]);
    const stairs = new TerrainField([planeTile(TX, TY, (_r, c) => heights.get(c) ?? 0)]);
    const graph = emptyGraph();
    line(graph, [30, 39], WALK_FLAGS.street);
    const chain = line(graph, [39, 40, 42, 59], WALK_FLAGS.bridge);
    line(graph, [59, 70], WALK_FLAGS.street);
    const top = chain[1] as number;
    const down = addNode(graph, colX(40), rowY + 5 * CELL_UNITS);
    addEdge(graph, top, down, WALK_FLAGS.street, [colX(40), rowY, colX(40), rowY + 5 * CELL_UNITS]);
    const ground = new WalkGround(graph, stairs);
    expect(ground.nodeHeightM(chain[0] as number)).toBeCloseTo(2, 4);
    expect(ground.nodeHeightM(top)).toBeCloseTo(3, 4);
    expect(ground.nodeHeightM(chain[3] as number)).toBeCloseTo(22, 4);
    // Node 42 is 2 of the 19 cells from the stair to the far end: 3 + 19 * 2 / 19 = 5 m
    // (the start end, 3 cells away and behind the stair, is not one of its ends; walking through the stair gave 2.6 m).
    expect(ground.nodeHeightM(chain[2] as number)).toBeCloseTo(5, 4);
  });

  it("is NaN for a chain with no end on known terrain, and for nodes outside it", () => {
    const graph = emptyGraph();
    const bridge = line(graph, [110, 130, 150], WALK_FLAGS.bridge);
    const outside = line(graph, [-50, -40], WALK_FLAGS.street);
    const ground = new WalkGround(graph, river);
    expect(ground.nodeHeightM(bridge[1] as number)).toBeNaN();
    expect(ground.nodeHeightM(outside[0] as number)).toBeNaN();
    expect(Array.from(ground.profile(0).heightM).every(Number.isNaN)).toBe(true);
    expect(Array.from(ground.profile(2).heightM).every(Number.isNaN)).toBe(true);
  });

  it("keeps only an edge's end points along a uniform slope", () => {
    const slope = new TerrainField([planeTile(TX, TY, (_r, c) => 100 + 18 * c)]);
    const graph = emptyGraph();
    line(graph, [10, 40], WALK_FLAGS.sidewalk);
    const profile = new WalkGround(graph, slope).profile(0);
    expect(profile.distanceM).toHaveLength(2);
    expect(profile.distanceM[0]).toBe(0);
    expect(profile.distanceM[1]).toBeCloseTo(graph.edgeLengthM[0] as number, 3);
    expect(profile.heightM[0]).toBeCloseTo((100 + 180) / 10, 3);
    expect(profile.heightM[1]).toBeCloseTo((100 + 18 * 40) / 10, 3);
  });

  it("keeps breakpoints within 0.25 m over a 2 m bump, and a flat edge to its end points", () => {
    const bump = new TerrainField([
      planeTile(TX, TY, (_r, c) => (c >= 20 && c <= 24 ? 120 : 100)),
    ]);
    const graph = emptyGraph();
    line(graph, [10, 40], WALK_FLAGS.sidewalk);
    line(graph, [50, 80], WALK_FLAGS.sidewalk);
    const ground = new WalkGround(graph, bump);
    const profile = ground.profile(0);
    expect(profile.distanceM.length).toBeGreaterThan(2);
    expect(profile.distanceM.length).toBeLessThan(12);
    const length = graph.edgeLengthM[0] as number;
    for (let k = 0; k <= 300; k++) {
      const t = k / 300;
      const truth = bump.groundAt(colX(10) + t * 30 * CELL_UNITS, rowY);
      expect(Math.abs(heightAlong(profile, t * length) - truth)).toBeLessThanOrEqual(0.25 + 1e-3);
    }
    expect(ground.profile(1).distanceM).toHaveLength(2);
  });

  it("stays within 0.25 m of the ground along an edge from a flat stretch onto a 2 m a cell rise, found by dense sampling", () => {
    // Flat to column 20, then rising 2 m a cell: a kink an even spacing from column 10.5 could straddle.
    const ramp = new TerrainField([planeTile(TX, TY, (_r, c) => (c <= 20 ? 100 : 100 + 20 * (c - 20)))]);
    const graph = emptyGraph();
    line(graph, [10.5, 30.5], WALK_FLAGS.sidewalk);
    const profile = new WalkGround(graph, ramp).profile(0);
    const length = graph.edgeLengthM[0] as number;
    let worst = 0;
    for (let k = 0; k <= 4000; k++) {
      const t = k / 4000;
      const truth = ramp.groundAt(colX(10.5) + t * 20 * CELL_UNITS, rowY);
      worst = Math.max(worst, Math.abs(heightAlong(profile, t * length) - truth));
    }
    expect(worst).toBeLessThanOrEqual(0.25);
    expect(profile.distanceM.length).toBeLessThan(8);
  });

  it("stays within 0.25 m across a cell's bilinear curvature on a diagonal edge", () => {
    // A checkerboard of 5 m steps: along a diagonal through a cell the bilinear ground is a parabola, 1.25 m off its chord.
    const twist = new TerrainField([planeTile(TX, TY, (r, c) => ((r + c) % 2 === 0 ? 100 : 150))]);
    const graph = emptyGraph();
    const a = addNode(graph, colX(10.2), rowY + 10.3 * CELL_UNITS);
    const b = addNode(graph, colX(16.7), rowY + 14.9 * CELL_UNITS);
    addEdge(graph, a, b, WALK_FLAGS.sidewalk, [colX(10.2), rowY + 10.3 * CELL_UNITS, colX(16.7), rowY + 14.9 * CELL_UNITS]);
    const profile = new WalkGround(graph, twist).profile(0);
    const length = graph.edgeLengthM[0] as number;
    let worst = 0;
    for (let k = 0; k <= 4000; k++) {
      const t = k / 4000;
      const truth = twist.groundAt(colX(10.2) + t * 6.5 * CELL_UNITS, rowY + (10.3 + t * 4.6) * CELL_UNITS);
      worst = Math.max(worst, Math.abs(heightAlong(profile, t * length) - truth));
    }
    expect(worst).toBeLessThanOrEqual(0.25);
  });

  it("is NaN along an edge that leaves the loaded terrain, and unknown nodes are NaN", () => {
    const graph = emptyGraph();
    line(graph, [200, 300], WALK_FLAGS.sidewalk);
    const profile = new WalkGround(graph, river).profile(0);
    expect(Array.from(profile.heightM).every(Number.isNaN)).toBe(true);
    expect(heightAlong(profile, 5)).toBeNaN();
  });

  it("throws for a node or edge added since it was built, rather than reading the terrain under a bridge", () => {
    const graph = emptyGraph();
    line(graph, [10, 40], WALK_FLAGS.sidewalk);
    const ground = new WalkGround(graph, river);
    const added = addNode(graph, colX(150), rowY);
    addEdge(graph, 1, added, WALK_FLAGS.street, [colX(40), rowY, colX(150), rowY]);
    expect(() => ground.nodeHeightM(added)).toThrow(RangeError);
    expect(() => ground.profile(1)).toThrow(RangeError);
    expect(ground.nodeHeightM(1)).toBeCloseTo(5, 4);
    expect(ground.profile(0).heightM).toHaveLength(2);
  });

  it("is made again once nodes or edges were added, and kept otherwise", () => {
    const graph = emptyGraph();
    line(graph, [10, 40], WALK_FLAGS.sidewalk);
    const ground = walkGroundFor(graph, river);
    expect(walkGroundFor(graph, river)).toBe(ground);
    line(graph, [50, 80], WALK_FLAGS.sidewalk);
    expect(walkGroundFor(graph, river)).not.toBe(ground);
  });
});

describe("real walking tiles' bridges", () => {
  interface RealArea {
    graph: WalkGraph;
    terrain: TerrainField;
    ground: WalkGround;
  }

  /** The walking graph and terrain over an area, or null without the local tiles. */
  async function realArea(area: Bounds): Promise<RealArea | null> {
    const range = tileRange(area);
    const walk: WalkTile[] = [];
    const terrainTiles = [];
    for (let x = range.minX - 1; x <= range.maxX + 1; x++) {
      for (let y = range.minY - 1; y <= range.maxY + 1; y++) {
        const walkBytes = await readLocalData("walk", `15/${x}/${y}.bin`);
        const terrainBytes = await readLocalData("terrain", `15/${x}/${y}.bin`);
        // A tile of open water has no walking tile.
        if (walkBytes !== null) {
          walk.push(decodeWalkTile(walkBytes));
        }
        if (terrainBytes !== null) {
          terrainTiles.push(decodeTerrainTile(terrainBytes));
        }
      }
    }
    if (walk.length === 0 || terrainTiles.length === 0) {
      return null;
    }
    const graph = buildWalkGraph(walk, area);
    const terrain = new TerrainField(terrainTiles);
    return { graph, terrain, ground: new WalkGround(graph, terrain) };
  }

  const isBridge = (graph: WalkGraph, edge: number): boolean => ((graph.edgeFlags[edge] ?? 0) & WALK_FLAGS.bridge) !== 0;

  /** The edges of the chain of bridge edges that the bridge edge nearest to a place is in, and its nodes. */
  function chainNear(graph: WalkGraph, lat: number, lng: number): { edges: number[]; nodes: number[] } {
    const X = lngToGrid(lng);
    const Y = latToGrid(lat);
    let nearest = -1;
    let nearestDistance = Infinity;
    for (let e = 0; e < graph.edgeA.length; e++) {
      const a = graph.edgeA[e] ?? 0;
      const distance = Math.hypot((graph.nodeX[a] ?? 0) - X, (graph.nodeY[a] ?? 0) - Y);
      if (isBridge(graph, e) && distance < nearestDistance) {
        nearest = e;
        nearestDistance = distance;
      }
    }
    // The place must be within 100 m of the bridge, or the wrong chain would be tested.
    expect(nearestDistance * graph.metersPerUnit).toBeLessThan(100);
    const edges = new Set([nearest]);
    const pending = [nearest];
    while (pending.length > 0) {
      const edge = pending.pop() as number;
      for (const node of [graph.edgeA[edge] ?? 0, graph.edgeB[edge] ?? 0]) {
        for (const other of graph.adjacency[node] ?? []) {
          if (isBridge(graph, other) && !edges.has(other)) {
            edges.add(other);
            pending.push(other);
          }
        }
      }
    }
    const nodes = new Set<number>();
    for (const e of edges) {
      nodes.add(graph.edgeA[e] ?? 0);
      nodes.add(graph.edgeB[e] ?? 0);
    }
    return { edges: [...edges], nodes: [...nodes] };
  }

  /** The shortest walked distances in meters from `source` over the chain's edges only (Bellman-Ford, so apart from the code under test). */
  function chainDistances(graph: WalkGraph, chain: { edges: number[]; nodes: number[] }, source: number): Map<number, number> {
    const distance = new Map(chain.nodes.map((n) => [n, n === source ? 0 : Infinity]));
    for (let pass = 0; pass < chain.nodes.length; pass++) {
      for (const e of chain.edges) {
        const a = graph.edgeA[e] ?? 0;
        const b = graph.edgeB[e] ?? 0;
        const length = graph.edgeLengthM[e] ?? 0;
        distance.set(b, Math.min(distance.get(b) ?? Infinity, (distance.get(a) ?? Infinity) + length));
        distance.set(a, Math.min(distance.get(a) ?? Infinity, (distance.get(b) ?? Infinity) + length));
      }
    }
    return distance;
  }

  /** Checks a chain with exactly two ends: every node is on the straight line between the ends' terrain, by walked distance. */
  function expectDeckBetweenEnds(real: RealArea, lat: number, lng: number): { endHeights: [number, number]; lowestTerrain: number } {
    const { graph, terrain, ground } = real;
    const chain = chainNear(graph, lat, lng);
    const ends = chain.nodes.filter((n) => (graph.adjacency[n] ?? []).some((e) => !isBridge(graph, e)));
    expect(ends).toHaveLength(2);
    const [endA = 0, endB = 0] = ends;
    const heightA = ground.nodeHeightM(endA);
    const heightB = ground.nodeHeightM(endB);
    // The ends are on land, at the terrain.
    expect(heightA).toBeCloseTo(terrain.groundAt(graph.nodeX[endA] ?? 0, graph.nodeY[endA] ?? 0), 4);
    expect(heightB).toBeCloseTo(terrain.groundAt(graph.nodeX[endB] ?? 0, graph.nodeY[endB] ?? 0), 4);
    const fromA = chainDistances(graph, chain, endA);
    const fromB = chainDistances(graph, chain, endB);
    let lowestTerrain = Infinity;
    for (const node of chain.nodes) {
      const dA = fromA.get(node) ?? Infinity;
      const dB = fromB.get(node) ?? Infinity;
      const expected = (heightA * dB + heightB * dA) / (dA + dB);
      expect(ground.nodeHeightM(node)).toBeCloseTo(expected, 3);
      lowestTerrain = Math.min(lowestTerrain, terrain.groundAt(graph.nodeX[node] ?? 0, graph.nodeY[node] ?? 0));
    }
    // Every edge's profile runs between its nodes' heights, and is linear along the edge.
    for (const edge of chain.edges) {
      const profile = ground.profile(edge);
      expect(profile.distanceM).toHaveLength(2);
      expect(profile.heightM[0]).toBeCloseTo(ground.nodeHeightM(graph.edgeA[edge] ?? 0), 3);
      expect(profile.heightM[1]).toBeCloseTo(ground.nodeHeightM(graph.edgeB[edge] ?? 0), 3);
    }
    return { endHeights: [heightA, heightB], lowestTerrain };
  }

  it("gives the edges of Morningside Park's stairs profiles that climb with the terrain (skipped without local tiles)", async (context) => {
    const real = await realArea({ west: -73.962, south: 40.8, east: -73.954, north: 40.812 });
    if (real === null) {
      context.skip();
      return;
    }
    const { graph, terrain, ground } = real;
    const stairs = graph.edgeFlags.flatMap((flags, e) => ((flags & 31) === 3 && !isBridge(graph, e) ? [e] : []));
    expect(stairs.length).toBeGreaterThan(5);
    let climbing = 0;
    for (const edge of stairs) {
      const profile = ground.profile(edge);
      const a = graph.edgeA[edge] ?? 0;
      const b = graph.edgeB[edge] ?? 0;
      expect(profile.heightM[0]).toBeCloseTo(terrain.groundAt(graph.nodeX[a] ?? 0, graph.nodeY[a] ?? 0), 3);
      expect(profile.heightM[profile.heightM.length - 1]).toBeCloseTo(terrain.groundAt(graph.nodeX[b] ?? 0, graph.nodeY[b] ?? 0), 3);
      expect(profile.distanceM[profile.distanceM.length - 1]).toBeCloseTo(graph.edgeLengthM[edge] ?? 0, 3);
      if (Math.abs((profile.heightM[profile.heightM.length - 1] ?? 0) - (profile.heightM[0] ?? 0)) > 1) {
        climbing++;
      }
    }
    expect(climbing).toBeGreaterThan(0);
  });

  it("gives the Brooklyn Bridge's deck heights interpolated between its land ends, not the East River's terrain (skipped without local tiles)", async (context) => {
    const real = await realArea({ west: -74.012, south: 40.69, east: -73.975, north: 40.72 });
    if (real === null) {
      context.skip();
      return;
    }
    const { endHeights, lowestTerrain } = expectDeckBetweenEnds(real, 40.7063, -73.9973);
    // The Manhattan end is near 3.7 m and the Brooklyn end near 7.2 m, and the deck stays between them,
    // while the terrain under the river reaches the floor.
    expect(endHeights[0]).toBeGreaterThan(3);
    expect(endHeights[0]).toBeLessThan(8);
    expect(endHeights[1]).toBeGreaterThan(3);
    expect(endHeights[1]).toBeLessThan(8);
    expect(lowestTerrain).toBeLessThan(0);
  });

  it("gives the Manhattan Bridge's deck heights interpolated between its land ends, not the river's terrain (skipped without local tiles)", async (context) => {
    const real = await realArea({ west: -74.0, south: 40.69, east: -73.97, north: 40.72 });
    if (real === null) {
      context.skip();
      return;
    }
    const { endHeights, lowestTerrain } = expectDeckBetweenEnds(real, 40.7078, -73.9911);
    // About 11.2 m at the Manhattan end and 17.8 m at the Brooklyn end.
    expect(Math.min(...endHeights)).toBeGreaterThan(8);
    expect(Math.max(...endHeights)).toBeLessThan(22);
    expect(lowestTerrain).toBeLessThan(0);
  });

  it("gives the Riverside Drive Viaduct, which the walking tiles flag `bridge`, heights between its ends (skipped without local tiles)", async (context) => {
    const real = await realArea({ west: -73.97, south: 40.81, east: -73.95, north: 40.83 });
    if (real === null) {
      context.skip();
      return;
    }
    const { endHeights } = expectDeckBetweenEnds(real, 40.8196, -73.959);
    // 16.2 m at its south end, 23.4 m at its north end.
    expect(Math.min(...endHeights)).toBeGreaterThan(14);
    expect(Math.max(...endHeights)).toBeLessThan(25);
  });

  it("gives every bridge node in Manhattan the height between the two ends that bracket it (skipped without local tiles)", async (context) => {
    const real = await realArea({ west: -74.05, south: 40.68, east: -73.9, north: 40.88 });
    if (real === null) {
      context.skip();
      return;
    }
    const { graph, ground } = real;
    const isEnd = (n: number): boolean => (graph.adjacency[n] ?? []).some((e) => !isBridge(graph, e));
    const seen = new Set<number>();
    let checked = 0;
    let worst = 0;
    for (let e = 0; e < graph.edgeA.length; e++) {
      if (!isBridge(graph, e) || seen.has(e)) {
        continue;
      }
      const chain = chainNear(graph, gridToLat(graph.nodeY[graph.edgeA[e] ?? 0] ?? 0), gridToLng(graph.nodeX[graph.edgeA[e] ?? 0] ?? 0));
      for (const edge of chain.edges) {
        seen.add(edge);
      }
      const ends = chain.nodes.filter((n) => isEnd(n) && Number.isFinite(ground.nodeHeightM(n)));
      const endSet = new Set(ends);
      // Per end, the walked distances that do not pass through another end (Bellman-Ford, apart from the code under test).
      const reach = ends.map((end) => {
        const distance = new Map(chain.nodes.map((n) => [n, n === end ? 0 : Infinity]));
        for (let pass = 0; pass < chain.nodes.length; pass++) {
          let changed = false;
          for (const edge of chain.edges) {
            const a = graph.edgeA[edge] ?? 0;
            const b = graph.edgeB[edge] ?? 0;
            const length = graph.edgeLengthM[edge] ?? 0;
            for (const [from, to] of [[a, b], [b, a]] as const) {
              if (from !== end && endSet.has(from)) {
                continue;
              }
              const next = (distance.get(from) ?? Infinity) + length;
              if (next < (distance.get(to) ?? Infinity)) {
                distance.set(to, next);
                changed = true;
              }
            }
          }
          if (!changed) {
            break;
          }
        }
        return { end, distance };
      });
      for (const node of chain.nodes) {
        if (endSet.has(node)) {
          continue;
        }
        const [first, second] = reach
          .map(({ end, distance }) => ({ height: ground.nodeHeightM(end), d: distance.get(node) ?? Infinity }))
          .filter(({ d }) => Number.isFinite(d))
          .sort((p, q) => p.d - q.d);
        if (first === undefined) {
          continue;
        }
        const expected = second === undefined || first.d + second.d === 0
          ? first.height
          : (first.height * second.d + second.height * first.d) / (first.d + second.d);
        worst = Math.max(worst, Math.abs(ground.nodeHeightM(node) - expected));
        checked++;
      }
    }
    console.log(`bracketing check: ${checked} interior bridge nodes, worst difference ${worst.toExponential(2)} m`);
    expect(checked).toBeGreaterThan(500);
    expect(worst).toBeLessThan(1e-3);
  });

  it("gives every node of the High Line's chain, which the walking tiles flag `bridge`, a height from its stairs' ends (skipped without local tiles)", async (context) => {
    const real = await realArea({ west: -74.012, south: 40.735, east: -73.995, north: 40.76 });
    if (real === null) {
      context.skip();
      return;
    }
    const { graph, ground } = real;
    const chain = chainNear(graph, 40.748, -74.0047);
    expect(chain.edges.length).toBeGreaterThan(100);
    // The chain's many ends (stairs and elevators down to the street) hold the street's height,
    // so the deck is not at its real height: the High Line is a case for the later fix (`plan.md`), pinned here.
    const heights = chain.nodes.map((n) => ground.nodeHeightM(n));
    expect(heights.every((h) => Number.isFinite(h))).toBe(true);
    expect(Math.max(...heights)).toBeLessThan(11);
    expect(Math.min(...heights)).toBeGreaterThan(-1.1);
  });
});
