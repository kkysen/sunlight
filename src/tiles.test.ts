import { describe, expect, it } from "vitest";
import {
  decodeTile,
  gridToLat,
  gridToLng,
  latToTileY,
  lngToTileX,
  TILE_UNITS,
} from "./tiles";
import { readLocal } from "./localTiles";
import { encode, svarint, varint } from "./testTiles";

const TX = 9650;
const TY = 12320;

function lngLat(x: number, y: number): [number, number] {
  return [gridToLng(TX * TILE_UNITS + x), gridToLat(TY * TILE_UNITS + y)];
}

describe("varint helpers", () => {
  it("encode the README's examples", () => {
    expect(varint(0)).toEqual([0]);
    expect(varint(127)).toEqual([0x7f]);
    expect(varint(128)).toEqual([0x80, 0x01]);
    expect(varint(300)).toEqual([0xac, 0x02]);
    expect(svarint(0)).toEqual([0]);
    expect(svarint(-1)).toEqual([1]);
    expect(svarint(1)).toEqual([2]);
    expect(svarint(-2)).toEqual([3]);
  });
});

describe("decodeTile", () => {
  it("decodes the header and an empty tile", () => {
    const tile = decodeTile(encode(TX, TY, []));
    expect(tile).toMatchObject({ z: 15, x: TX, y: TY, buildings: [] });
    expect(tile.bounds.length).toBe(0);
  });

  it("decodes a square with exact coordinates and height", () => {
    const ring: Array<[number, number]> = [[100, 200], [100, 300], [200, 300], [200, 200]];
    const tile = decodeTile(encode(TX, TY, [[125, [[ring]]]]));
    expect(tile.buildings).toHaveLength(1);
    const [building] = tile.buildings;
    expect(building?.heightM).toBeCloseTo(12.5, 12);
    expect(building?.rings).toEqual([ring.map(([x, y]) => lngLat(x, y))]);
    const [west, north] = lngLat(100, 200);
    const [east, south] = lngLat(200, 300);
    expect(Array.from(tile.bounds)).toEqual([west, south, east, north]);
  });

  it("carries the cursor across rings, polygons, and buildings, with negative and large deltas", () => {
    const outer: Array<[number, number]> = [[-500, -40], [70_000, -40], [70_000, 900], [-500, 900]];
    const hole: Array<[number, number]> = [[0, 0], [100, 0], [100, 100]];
    const part2: Array<[number, number]> = [[3, 3], [9, 3], [9, 9]];
    const other: Array<[number, number]> = [[65_535, 65_535], [65_000, 65_535], [65_000, 65_000]];
    const tile = decodeTile(encode(TX, TY, [
      [3000, [[outer, hole], [part2]]],
      [1, [[other]]],
    ]));
    // The two-part building becomes two entries of the same height.
    expect(tile.buildings.map((b) => b.heightM)).toEqual([300, 300, 0.1]);
    expect(tile.buildings[0]?.rings).toEqual([
      outer.map(([x, y]) => lngLat(x, y)),
      hole.map(([x, y]) => lngLat(x, y)),
    ]);
    expect(tile.buildings[1]?.rings).toEqual([part2.map(([x, y]) => lngLat(x, y))]);
    expect(tile.buildings[2]?.rings).toEqual([other.map(([x, y]) => lngLat(x, y))]);
    // Bounds come from the outer ring only.
    const [west, north] = lngLat(-500, -40);
    const [east, south] = lngLat(70_000, 900);
    expect(Array.from(tile.bounds.subarray(0, 4))).toEqual([west, south, east, north]);
  });

  it("decodes varints beyond 32 bits exactly", () => {
    const big = 2 ** 40 + 3;
    const ring: Array<[number, number]> = [[big, 0], [big + 1, 0], [big + 1, 1]];
    const tile = decodeTile(encode(TX, TY, [[10, [[ring]]]]));
    expect(tile.buildings[0]?.rings[0]?.[0]).toEqual(lngLat(big, 0));
  });

  it("rejects a bad magic, truncation, and trailing bytes", () => {
    const good = encode(TX, TY, [[10, [[[[0, 0], [1, 0], [1, 1]]]]]]);
    const badMagic = good.slice();
    badMagic[3] = 0x32;
    expect(() => decodeTile(badMagic)).toThrow(/not an SLB1/);
    expect(() => decodeTile(good.subarray(0, good.length - 1))).toThrow(/truncated/);
    expect(() => decodeTile(Uint8Array.from([...good, 0]))).toThrow(/trailing/);
  });
});

describe("tile math", () => {
  it("matches the grid's tile corners", () => {
    const lng = gridToLng(TX * TILE_UNITS + 1);
    const lat = gridToLat(TY * TILE_UNITS + 1);
    expect(lngToTileX(lng)).toBe(TX);
    expect(latToTileY(lat)).toBe(TY);
    expect(lngToTileX(gridToLng(TX * TILE_UNITS - 1))).toBe(TX - 1);
    expect(latToTileY(gridToLat(TY * TILE_UNITS - 1))).toBe(TY - 1);
  });
});

describe("a real tile", () => {
  it("decodes consistently with the manifest (skipped without local tiles)", async (context) => {
    const manifestBytes = await readLocal("manifest.json");
    if (manifestBytes === null) {
      context.skip();
      return;
    }
    const manifest: unknown = JSON.parse(new TextDecoder().decode(manifestBytes));
    if (typeof manifest !== "object" || manifest === null || !("tiles" in manifest)
        || !Array.isArray(manifest.tiles)) {
      throw new Error("unexpected manifest");
    }
    const entry: unknown = manifest.tiles.reduce((a: unknown, b: unknown) => {
      const count = (t: unknown): number =>
        typeof t === "object" && t !== null && "buildings" in t && typeof t.buildings === "number"
          ? t.buildings : -1;
      return count(b) > count(a) ? b : a;
    });
    if (typeof entry !== "object" || entry === null || !("x" in entry) || !("y" in entry)
        || !("buildings" in entry) || !("minX" in entry) || !("maxY" in entry)) {
      throw new Error("unexpected manifest entry");
    }
    const { x, y, buildings, minX, maxY } = entry;
    const bytes = await readLocal(`15/${String(x)}/${String(y)}.bin`);
    if (bytes === null) {
      throw new Error("tile listed in the manifest is missing");
    }
    const tile = decodeTile(bytes);
    expect([tile.z, tile.x, tile.y]).toEqual([15, x, y]);
    expect(tile.buildings.length).toBeGreaterThanOrEqual(Number(buildings));
    let west = Infinity;
    let south = Infinity;
    for (let i = 0; i < tile.bounds.length; i += 4) {
      west = Math.min(west, tile.bounds[i] ?? Infinity);
      south = Math.min(south, tile.bounds[i + 1] ?? Infinity);
    }
    // Manifest bounds cover holes too, but outer rings hold every vertex of their holes.
    expect(west).toBeCloseTo(gridToLng(Number(x) * TILE_UNITS + Number(minX)), 9);
    expect(south).toBeCloseTo(gridToLat(Number(y) * TILE_UNITS + Number(maxY)), 9);
    for (const building of tile.buildings) {
      expect(building.heightM).toBeGreaterThan(0);
      for (const ring of building.rings) {
        expect(ring.length).toBeGreaterThanOrEqual(3);
      }
    }
  });
});
