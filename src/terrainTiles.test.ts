import { describe, expect, it } from "vitest";
import { readFixture, readLocalData } from "./localTiles";
import {
  BLOCK_CELLS,
  BLOCKS,
  CELL_UNITS,
  decodeTerrainTile,
  GROUND_FLOOR_M,
  loadTerrainData,
  parseTerrainManifest,
  TERRAIN_CELLS,
  TERRAIN_NODATA,
  TerrainField,
  type GridBox,
} from "./terrainTiles";
import { encodeTerrain, SAMPLES, terrainGrid } from "./testTerrainTiles";
import { COORD_ZOOM, latToTileY, lngToTileX, TILE_UNITS } from "./tiles";

const WORLD_UNITS = 2 ** COORD_ZOOM;

const TX = 9650;
const TY = 12309;

function at(values: Int16Array, row: number, col: number): number {
  return values[row * SAMPLES + col] as number;
}

describe("decodeTerrainTile", () => {
  it("decodes bytes written by `terrainformat.encode_tile` (a tilted plane, a cliff, NODATA, and the int16 extremes)", async () => {
    // `pipeline/terrain_fixture.py`'s formula, which `terrain_test.py` checks the file against.
    const nodata = (r: number, c: number): boolean => r >= 200 && r <= 220 && c >= 10 && c <= 40;
    const expected = (r: number, c: number): number => {
      if (r === 0 && c === 0) {
        return 32767;
      }
      if (r === 5 && c === 7) {
        return -1500;
      }
      return 100 + 3 * r - 2 * c + ((r * c * 31) % 17) + (r >= 100 ? 400 : 0);
    };
    const tile = decodeTerrainTile(await readFixture("terrain-tile.bin"));
    expect([tile.x, tile.y]).toEqual([TX, TY]);
    expect(tile.noData).toBe(21 * 31);
    for (let r = 0; r < SAMPLES; r++) {
      for (let c = 0; c < SAMPLES; c++) {
        if (!nodata(r, c)) {
          expect(at(tile.values, r, c)).toBe(expected(r, c));
        }
      }
    }
    // Each filled sample takes the nearest valid one, here straight up, down, left, or right.
    expect(at(tile.values, 210, 10)).toBe(expected(210, 9));
    expect(at(tile.values, 210, 40)).toBe(expected(210, 41));
    expect(at(tile.values, 201, 25)).toBe(expected(199, 25));
    expect(at(tile.values, 219, 25)).toBe(expected(221, 25));
  });

  it("round trips a plane, with each block's lowest and highest samples at its corners", () => {
    const plane = terrainGrid((r, c) => 100 + 2 * r + 3 * c);
    const tile = decodeTerrainTile(encodeTerrain(TX, TY, plane));
    expect(tile.values).toEqual(plane);
    expect(tile.noData).toBe(0);
    for (let br = 0; br < BLOCKS; br++) {
      for (let bc = 0; bc < BLOCKS; bc++) {
        const r = br * BLOCK_CELLS;
        const c = bc * BLOCK_CELLS;
        expect(tile.blockMin[br * BLOCKS + bc]).toBe(100 + 2 * r + 3 * c);
        expect(tile.blockMax[br * BLOCKS + bc]).toBe(100 + 2 * (r + BLOCK_CELLS) + 3 * (c + BLOCK_CELLS));
      }
    }
  });

  it("round trips a cliff, whose blocks span it", () => {
    const cliff = terrainGrid((r) => (r < 130 ? 300 : -400));
    const tile = decodeTerrainTile(encodeTerrain(TX, TY, cliff));
    expect(tile.values).toEqual(cliff);
    // Rows 128 to 136 hold the drop, so those blocks span both heights; their neighbors don't.
    const block = (r: number): number => (r / BLOCK_CELLS) * BLOCKS;
    expect([tile.blockMin[block(128)], tile.blockMax[block(128)]]).toEqual([-400, 300]);
    expect([tile.blockMin[block(120)], tile.blockMax[block(120)]]).toEqual([300, 300]);
    expect([tile.blockMin[block(136)], tile.blockMax[block(136)]]).toEqual([-400, -400]);
  });

  it("fills NODATA from the nearest valid sample, and counts it", () => {
    const hole = (r: number, c: number): boolean => r < 10 && c < 10;
    const value = (r: number, c: number): number => 50 + r + 4 * c;
    const grid = terrainGrid((r, c) => (hole(r, c) ? TERRAIN_NODATA : value(r, c)));
    const tile = decodeTerrainTile(encodeTerrain(TX, TY, grid));
    expect(tile.noData).toBe(100);
    expect(at(tile.values, 0, 5)).toBe(value(0, 10));
    expect(at(tile.values, 5, 0)).toBe(value(10, 0));
    expect(at(tile.values, 3, 9)).toBe(value(3, 10));
    expect(at(tile.values, 10, 10)).toBe(value(10, 10));
    // The block ranges are of the filled samples, so no block reads the NODATA marker.
    expect(Math.min(...tile.blockMin)).toBeGreaterThan(0);
  });

  it("rejects a tile with no data at all", () => {
    expect(() => decodeTerrainTile(encodeTerrain(TX, TY, terrainGrid(() => TERRAIN_NODATA)))).toThrow(/no data/);
  });

  it("rejects bad magic, zoom, size, sample counts, long varints, and out of range elevations", () => {
    const good = encodeTerrain(TX, TY, terrainGrid(() => 100));
    const bad = Uint8Array.from(good);
    bad[3] = 0x32;
    expect(() => decodeTerrainTile(bad)).toThrow(/SLE1/);
    expect(() => decodeTerrainTile(good.subarray(0, 2))).toThrow(/SLE1/);
    expect(() => decodeTerrainTile(encodeTerrain(TX, TY, terrainGrid(() => 100), { z: 14 }))).toThrow(/zoom/);
    expect(() => decodeTerrainTile(encodeTerrain(TX, TY, new Int16Array(9), { n: 3 }))).toThrow(/3 samples/);
    expect(() => decodeTerrainTile(good.subarray(0, good.length - 1))).toThrow(/truncated/);
    expect(() => decodeTerrainTile(Uint8Array.from([...good, 0]))).toThrow(/more/);
    // A residual of 11 bytes (the first sample's, whose own zigzag would be 200).
    const long = encodeTerrain(TX, TY, terrainGrid(() => 100));
    const header = 4 + 1 + 2 + 2 + 2;
    const overlong = Uint8Array.from([
      ...long.subarray(0, header),
      ...new Array<number>(10).fill(0x80),
      0,
      ...long.subarray(header + 2),
    ]);
    expect(() => decodeTerrainTile(overlong)).toThrow(/longer than 10 bytes/);
    const tooHigh = Array.from({ length: SAMPLES * SAMPLES }, (_, i) => (i === 3 * SAMPLES ? 40000 : 0));
    expect(() => decodeTerrainTile(encodeTerrain(TX, TY, tooHigh))).toThrow(/out of range/);
    const tooLow = Array.from({ length: SAMPLES * SAMPLES }, (_, i) => (i === 3 * SAMPLES ? -32769 : 0));
    expect(() => decodeTerrainTile(encodeTerrain(TX, TY, tooLow))).toThrow(/out of range/);
  });
});

function planeTile(x: number, y: number, at_: (row: number, col: number) => number): ReturnType<typeof decodeTerrainTile> {
  return decodeTerrainTile(encodeTerrain(x, y, terrainGrid(at_)));
}

describe("TerrainField", () => {
  const originX = TX * TILE_UNITS;
  const originY = TY * TILE_UNITS;

  it("reads samples exactly and interpolates bilinearly between them", () => {
    const field = new TerrainField([planeTile(TX, TY, (r, c) => 100 + 2 * r + 6 * c)]);
    expect(field.groundAt(originX, originY)).toBeCloseTo(10, 9);
    expect(field.groundAt(originX + 5 * CELL_UNITS, originY + 7 * CELL_UNITS)).toBeCloseTo((100 + 14 + 30) / 10, 9);
    // The middle of a cell: the mean of its four corners, which on a plane is the plane's value.
    expect(field.groundAt(originX + 5.5 * CELL_UNITS, originY + 7.5 * CELL_UNITS)).toBeCloseTo((100 + 15 + 33) / 10, 9);
    // The tile's far edge and corner, on the last cell.
    expect(field.groundAt(originX + TILE_UNITS - 1, originY + 100 * CELL_UNITS)).toBeCloseTo((100 + 200 + 6 * 256) / 10, 2);
  });

  it("is NaN outside the loaded tiles", () => {
    const field = new TerrainField([planeTile(TX, TY, () => 100)]);
    expect(field.groundAt(originX - 1, originY + 5)).toBeNaN();
    expect(field.groundAt(originX + 5, originY + TILE_UNITS)).toBeNaN();
    expect(new TerrainField([]).groundAt(originX, originY)).toBeNaN();
  });

  it("agrees on both sides of a shared tile edge", () => {
    // Global heights, so each tile's last column is its east neighbor's first.
    const height = (tx: number, r: number, c: number): number => 200 + 7 * r + ((tx - TX) * 256 + c) * 5 + ((r * c) % 3);
    const west = planeTile(TX, TY, (r, c) => height(TX, r, c));
    const east = planeTile(TX + 1, TY, (r, c) => height(TX, r, 256 + c));
    const edgeX = originX + TILE_UNITS;
    for (const row of [0, 12.5, 100, 255.75]) {
      const y = originY + row * CELL_UNITS;
      const fromWest = new TerrainField([west]).groundAt(edgeX - 1e-6, y);
      const fromEast = new TerrainField([east]).groundAt(edgeX, y);
      expect(fromWest).toBeCloseTo(fromEast, 4);
      expect(new TerrainField([west, east]).groundAt(edgeX, y)).toBe(fromEast);
    }
  });

  it("never reads lower than the ground floor", () => {
    const field = new TerrainField([planeTile(TX, TY, () => -150)]);
    expect(field.groundAt(originX + 100, originY + 100)).toBe(GROUND_FLOOR_M);
    expect(field.rangeIn({ minX: originX, minY: originY, maxX: originX + 10, maxY: originY + 10 })).toEqual({
      minM: GROUND_FLOOR_M,
      maxM: GROUND_FLOOR_M,
    });
  });

  it("gives a lower bound by blocks for a small box and by 4 by 4 superblocks for a large one, NaN outside the loaded tiles", () => {
    // A pit of 5 m at samples (205, 205) to (206, 206), in block (25, 25), on a 30 m plane.
    const field = new TerrainField([planeTile(TX, TY, (r, c) => (r >= 205 && r <= 206 && c >= 205 && c <= 206 ? 50 : 300))]);
    const box = (c0: number, r0: number, c1: number, r1: number): GridBox => ({
      minX: originX + c0 * CELL_UNITS, minY: originY + r0 * CELL_UNITS, maxX: originX + c1 * CELL_UNITS, maxY: originY + r1 * CELL_UNITS,
    });
    // A small box (a few blocks) away from the pit sees only the plane, as `rangeIn` does.
    expect(field.lowestIn(box(150, 150, 170, 170))).toBe(30);
    expect(field.rangeIn(box(150, 150, 170, 170))?.minM).toBe(30);
    // A large box ending in block 24, short of the pit: `rangeIn` reads every block,
    // `lowestIn` its superblocks (blocks 24 to 27 the last), the pit's among them.
    expect(field.rangeIn(box(0, 0, 194, 194))?.minM).toBe(30);
    expect(field.lowestIn(box(0, 0, 194, 194))).toBe(5);
    // Never above `rangeIn`'s bound.
    for (const b of [box(0, 0, 256, 256), box(199, 0, 202, 256), box(10, 10, 12, 12)]) {
      expect(field.lowestIn(b)).toBeLessThanOrEqual(field.rangeIn(b)?.minM ?? NaN);
    }
    expect(field.lowestIn(box(-40, -40, -20, -20))).toBeNaN();
  });

  it("bounds the ground in a box by the blocks it touches, across tiles, and is null outside the loaded ones", () => {
    const height = (tx: number, r: number, c: number): number => 1000 + r + (tx - TX) * 40 + c;
    const field = new TerrainField([
      planeTile(TX, TY, (r, c) => height(TX, r, c)),
      planeTile(TX + 1, TY, (r, c) => height(TX + 1, r, c)),
    ]);
    const block = BLOCK_CELLS * CELL_UNITS;
    // One block of the first tile: its samples run from (16, 24) to (24, 32).
    const one = field.rangeIn({
      minX: originX + 24.5 * CELL_UNITS,
      maxX: originX + 25 * CELL_UNITS,
      minY: originY + 16.5 * CELL_UNITS,
      maxY: originY + 17 * CELL_UNITS,
    });
    expect(one).toEqual({ minM: (1000 + 16 + 24) / 10, maxM: (1000 + 24 + 32) / 10 });
    // A box over both tiles' meeting, one block either side.
    const both = field.rangeIn({
      minX: originX + TILE_UNITS - block / 2,
      maxX: originX + TILE_UNITS + block / 2,
      minY: originY,
      maxY: originY + 1,
    });
    expect(both).toEqual({ minM: (1000 + 40) / 10, maxM: (1000 + 8 + 256) / 10 });
    expect(field.rangeIn({ minX: originX, maxX: originX + 1, minY: originY - 10 * block, maxY: originY - 9 * block })).toBeNull();
    // Every ground value in a box lies within its range.
    const box = { minX: originX + 33 * CELL_UNITS, maxX: originX + 70 * CELL_UNITS, minY: originY + 9 * CELL_UNITS, maxY: originY + 40 * CELL_UNITS };
    const range = field.rangeIn(box);
    for (let i = 0; i <= 20; i++) {
      for (let j = 0; j <= 20; j++) {
        const ground = field.groundAt(box.minX + ((box.maxX - box.minX) * i) / 20, box.minY + ((box.maxY - box.minY) * j) / 20);
        expect(ground).toBeGreaterThanOrEqual(range?.minM ?? Infinity);
        expect(ground).toBeLessThanOrEqual(range?.maxM ?? -Infinity);
      }
    }
  });
});

describe("parseTerrainManifest", () => {
  const manifest = {
    format: "SLE1",
    tileZoom: 15,
    coordZoom: 31,
    cells: TERRAIN_CELLS,
    noData: TERRAIN_NODATA,
    tiles: { x: [TX], y: [TY], minDm: [-5], maxDm: [700], noData: [0] },
  };

  it("reads the tiles", () => {
    expect(parseTerrainManifest(manifest).tiles).toEqual([{ x: TX, y: TY, minDm: -5, maxDm: 700, noData: 0 }]);
  });

  it("rejects other formats and malformed tiles", () => {
    expect(() => parseTerrainManifest({ ...manifest, format: "SLE2" })).toThrow(/unsupported/);
    expect(() => parseTerrainManifest({ ...manifest, cells: 128 })).toThrow(/unsupported/);
    expect(() => parseTerrainManifest({ ...manifest, tiles: [] })).toThrow(/not columns/);
    expect(() => parseTerrainManifest({ ...manifest, tiles: { x: [1] } })).toThrow(/y is not a column/);
    expect(() => parseTerrainManifest(null)).toThrow(/not an object/);
  });
});

describe("loadTerrainData", () => {
  const bytes = encodeTerrain(TX, TY, terrainGrid((r, c) => (r < 4 && c < 4 ? TERRAIN_NODATA : 100 + r)));
  const entry = { x: TX, y: TY, minDm: 100, maxDm: 356, noData: 16 };
  const manifest = (tile: typeof entry): string => JSON.stringify({
    format: "SLE1", tileZoom: 15, coordZoom: 31, cells: 256, noData: TERRAIN_NODATA,
    tiles: Object.fromEntries(Object.entries(tile).map(([field, value]) => [field, [value]])),
  });
  const serve = (json: string, tile: Uint8Array<ArrayBuffer>, urls: string[] = []) => (url: string): Promise<Response> => {
    urls.push(url);
    return Promise.resolve(url.includes("manifest.json") ? new Response(json) : new Response(tile));
  };

  it("fetches tiles by `?v=` and checks them against the manifest", async () => {
    const urls: string[] = [];
    const data = await loadTerrainData("/data/terrain/", serve(manifest(entry), bytes, urls));
    const tile = await data.tiles.get(TX, TY);
    expect(tile.noData).toBe(16);
    expect(urls[1]).toBe(`/data/terrain/15/${TX}/${TY}.bin?v=${data.version}`);
  });

  it("drops a tile whose address, ground, or NODATA count differs, and says so", async () => {
    for (const changed of [{ minDm: 99 }, { maxDm: 357 }, { x: TX + 1 }, { noData: 15 }]) {
      let mismatches = 0;
      const data = await loadTerrainData("/data/terrain/", serve(manifest({ ...entry, ...changed }), bytes), 4, () => {
        mismatches += 1;
      });
      const manifestTile = data.manifest.tiles[0];
      await expect(data.tiles.get(manifestTile?.x ?? 0, TY)).rejects.toThrow(/differs from the manifest/);
      expect(mismatches).toBe(1);
    }
  });

  it("rejects when the manifest is missing", async () => {
    await expect(loadTerrainData("/data/terrain/", () => Promise.resolve(new Response("", { status: 404 })))).rejects.toThrow(
      /404/,
    );
  });
});

describe("real terrain tiles", () => {
  // `pipeline/terrain_test.py`'s ground truth: points sampled from the 1 ft source (meters above NAVD88).
  const groundTruth: Array<[lat: number, lng: number, meters: number]> = [
    [40.8065, -73.9591, 40.8],
    [40.8065, -73.9588, 31.4],
    [40.8065, -73.9585, 15.4],
    [40.8065, -73.9573, 8.8],
    [40.799, -73.9705, 32.6],
    [40.799, -73.972, 29.6],
    [40.799, -73.9735, 19.2],
    [40.799, -73.9745, 9.0],
    [40.799, -73.9755, 2.1],
    [40.8059811, -73.9591327, 41.44],
    [40.8059161, -73.9591327, 27.36],
  ];

  function gridPoint(lat: number, lng: number): [number, number] {
    const rad = (lat * Math.PI) / 180;
    return [
      ((lng + 180) / 360) * WORLD_UNITS,
      ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * WORLD_UNITS,
    ];
  }

  it("reads the ground truth's 11 points within 0.5 m (skipped without local tiles)", async (context) => {
    const tiles = new Map<string, ReturnType<typeof decodeTerrainTile>>();
    for (const [lat, lng] of groundTruth) {
      const x = lngToTileX(lng);
      const y = latToTileY(lat);
      const bytes = await readLocalData("terrain", `15/${x}/${y}.bin`);
      if (bytes === null) {
        context.skip();
        return;
      }
      tiles.set(`${x}/${y}`, decodeTerrainTile(bytes));
    }
    const field = new TerrainField(tiles.values());
    for (const [lat, lng, meters] of groundTruth) {
      const [X, Y] = gridPoint(lat, lng);
      expect(Math.abs(field.groundAt(X, Y) - meters), `${lat}, ${lng}`).toBeLessThanOrEqual(0.5);
    }
  });

  it("decodes every 40th tile of the manifest as it describes (skipped without local tiles)", async (context) => {
    const manifestBytes = await readLocalData("terrain", "manifest.json");
    if (manifestBytes === null) {
      context.skip();
      return;
    }
    const manifest = parseTerrainManifest(JSON.parse(new TextDecoder().decode(manifestBytes)));
    for (const entry of manifest.tiles.filter((_, i) => i % 40 === 0)) {
      const bytes = await readLocalData("terrain", `15/${entry.x}/${entry.y}.bin`);
      const tile = decodeTerrainTile(bytes ?? new Uint8Array());
      expect(tile.noData).toBe(entry.noData);
      expect(Math.max(...tile.blockMax)).toBe(entry.maxDm);
      expect(Math.min(...tile.blockMin)).toBe(entry.minDm);
    }
  });
});
