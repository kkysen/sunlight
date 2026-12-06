import { describe, expect, it } from "vitest";
import { buildingBases, treeBases } from "./ground";
import { CELL_UNITS, decodeTerrainTile, TerrainField } from "./terrainTiles";
import { encodeTerrain, terrainGrid } from "./testTerrainTiles";
import { readLocal, readLocalData, readLocalRaw } from "./localTiles";
import { encode } from "./testTiles";
import { decodeTile, gridToLat, gridToLng, TILE_UNITS } from "./tiles";
import type { DecodedTreeTile, Tree } from "./treeTiles";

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
