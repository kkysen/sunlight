import { describe, expect, it } from "vitest";
import {
  decodeTile,
  gridToLat,
  gridToLng,
  latToTileY,
  lngToTileX,
  TILE_UNITS,
} from "./tiles";
import type { Building } from "./buildings";
import { readLocal } from "./localTiles";
import { buildingFootprint, buildingShadows, projectionFor, type FootprintCache } from "./shadow";
import { shadowMesh } from "./shadowMesh";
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
    expect(tile).toMatchObject({ z: 15, x: TX, y: TY, count: 0 });
    expect(tile.bounds.length).toBe(0);
  });

  it("decodes a square with exact coordinates and height", () => {
    const ring: Array<[number, number]> = [[100, 200], [100, 300], [200, 300], [200, 200]];
    const tile = decodeTile(encode(TX, TY, [[125, [[ring]]]]));
    expect(tile.allBuildings()).toHaveLength(1);
    const [building] = tile.allBuildings();
    expect(building?.heightM).toBeCloseTo(12.5, 12);
    expect(building?.rings).toEqual([ring.map(([x, y]) => lngLat(x, y))]);
    const [west, north] = lngLat(100, 200);
    const [east, south] = lngLat(200, 300);
    expect(Array.from(tile.bounds)).toEqual([west, south, east, north]);
  });

  it("carries the cursor across rings, polygons, and buildings, with negative and large deltas", () => {
    const outer: Array<[number, number]> = [[-500, -40], [70_000, -40], [70_000, 900], [-500, 900]];
    const hole: Array<[number, number]> = [[0, 0], [100, 0], [100, 100]];
    const part2: Array<[number, number]> = [[4, 4], [12, 4], [12, 12]];
    const other: Array<[number, number]> = [[65_532, 65_532], [65_000, 65_532], [65_000, 65_000]];
    const tile = decodeTile(encode(TX, TY, [
      [3000, [[outer, hole], [part2]]],
      [1, [[other]]],
    ]));
    // The two-part building becomes two entries of the same height.
    expect(tile.allBuildings().map((b) => b.heightM)).toEqual([300, 300, 0.1]);
    expect(tile.allBuildings()[0]?.rings).toEqual([
      outer.map(([x, y]) => lngLat(x, y)),
      hole.map(([x, y]) => lngLat(x, y)),
    ]);
    expect(tile.allBuildings()[1]?.rings).toEqual([part2.map(([x, y]) => lngLat(x, y))]);
    expect(tile.allBuildings()[2]?.rings).toEqual([other.map(([x, y]) => lngLat(x, y))]);
    expect(tile.buildingCount).toBe(2);
    expect(tile.extent).toEqual({ minX: -500, minY: -40, maxX: 70_000, maxY: 65_532 });
    // Bounds come from the outer ring only.
    const [west, north] = lngLat(-500, -40);
    const [east, south] = lngLat(70_000, 900);
    expect(Array.from(tile.bounds.subarray(0, 4))).toEqual([west, south, east, north]);
  });

  it("decodes varints beyond 32 bits exactly", () => {
    const big = 2 ** 40 + 12;
    const ring: Array<[number, number]> = [[big, 0], [big + 4, 0], [big + 4, 4]];
    const tile = decodeTile(encode(TX, TY, [[10, [[ring]]]]));
    expect(tile.allBuildings()[0]?.rings[0]?.[0]).toEqual(lngLat(big, 0));
  });

  it("rejects a bad magic, truncation, and trailing bytes", () => {
    const good = encode(TX, TY, [[10, [[[[0, 0], [4, 0], [4, 4]]]]]]);
    const badMagic = good.slice();
    badMagic[3] = 0x31;
    expect(() => decodeTile(badMagic)).toThrow(/not an SLB2/);
    expect(() => decodeTile(good.subarray(0, good.length - 1))).toThrow(/truncated/);
    expect(() => decodeTile(Uint8Array.from([...good, 0]))).toThrow(/trailing/);
    // A count larger than the file could hold is refused before anything is made for it.
    const huge = [0x53, 0x4c, 0x42, 0x32, 15, 1, 2, ...varint(2 ** 40)];
    expect(() => decodeTile(Uint8Array.from(huge))).toThrow(/truncated/);
  });

  it("decodes the bytes `pipeline/tile_test.py` encodes", () => {
    const tile = decodeTile(Uint8Array.from([0x53, 0x4c, 0x42, 0x32, 15, 1, 2, 1, 7, 1, 1, 3, 2, 2, 0, 2, 0, 2]));
    expect([tile.x, tile.y, tile.heights[0]]).toEqual([1, 2, 0.7]);
    expect(tile.building(0).rings).toEqual([[[4, 4], [8, 4], [8, 8]].map(([x = 0, y = 0]) =>
      [gridToLng(TILE_UNITS + x), gridToLat(2 * TILE_UNITS + y)])]);
  });
});

describe("TileBuilding", () => {
  const outer: Array<[number, number]> = [[0, 0], [400, 0], [400, 300], [400, 300], [0, 300], [0, 0]];
  const hole: Array<[number, number]> = [[100, 100], [200, 100], [200, 200]];
  const sliver: Array<[number, number]> = [[500, 500], [600, 500], [500, 500]];
  const bytes = encode(TX, TY, [
    [125, [[outer, hole, sliver], [[[900, 900], [952, 900], [952, 980]]]]],
    [40, [[[[2000, 2000], [2000, 2000]]], []]],
  ]);
  const tile = decodeTile(bytes);

  it("is a new view each time, whose footprint a cache keeps by tile and index", () => {
    expect(tile.count).toBe(4);
    expect(tile.building(1)).not.toBe(tile.building(1));
    expect(tile.building(1)).toEqual(tile.building(1));
    expect(() => tile.building(4)).toThrow(RangeError);
    const cache: FootprintCache = new Map();
    const projection = projectionFor(tile.allBuildings(), {});
    const sun = { azimuthDeg: 200, altitudeDeg: 30 };
    const first = buildingShadows(tile.allBuildings(), projection, sun, undefined, cache);
    const again = buildingShadows(tile.allBuildings(), projection, sun, undefined, cache);
    expect(first).toHaveLength(2);
    expect(again?.map((shadow) => shadow.pieces[0])).toEqual(first?.map((shadow) => shadow.pieces[0]));
    again?.forEach((shadow, i) => expect(shadow.pieces[0]).toBe(first?.[i]?.pieces[0]));
    // Another decoding of the same bytes is another tile, with footprints of its own.
    const otherShadows = buildingShadows(decodeTile(bytes).allBuildings(), projection, sun, undefined, cache);
    expect(otherShadows?.map((shadow) => shadow.pieces[0])).toEqual(first?.map((shadow) => shadow.pieces[0]));
    expect(otherShadows?.[0]?.pieces[0]).not.toBe(first?.[0]?.pieces[0]);
  });

  it("has the same footprints as plain buildings with its rings", () => {
    const views = tile.allBuildings();
    const plain = views.map((b): Building => ({ rings: b.rings, heightM: b.heightM }));
    const projection = projectionFor(plain, {});
    expect(projectionFor(views, {}).refLng).toBe(projection.refLng);
    expect(projectionFor(views, {}).refLat).toBe(projection.refLat);
    expect(views.map((b) => buildingFootprint(b, projection))).toEqual(plain.map((b) => buildingFootprint(b, projection)));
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
    expect(tile.allBuildings().length).toBeGreaterThanOrEqual(Number(buildings));
    let west = Infinity;
    let south = Infinity;
    for (let i = 0; i < tile.bounds.length; i += 4) {
      west = Math.min(west, tile.bounds[i] ?? Infinity);
      south = Math.min(south, tile.bounds[i + 1] ?? Infinity);
    }
    // Manifest bounds cover holes too, but outer rings hold every vertex of their holes.
    expect(west).toBeCloseTo(gridToLng(Number(x) * TILE_UNITS + Number(minX)), 9);
    expect(south).toBeCloseTo(gridToLat(Number(y) * TILE_UNITS + Number(maxY)), 9);
    for (const building of tile.allBuildings()) {
      expect(building.heightM).toBeGreaterThan(0);
      for (const ring of building.rings) {
        expect(ring.length).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it("draws the same shadows from its buildings as from plain copies (skipped without local tiles)", async (context) => {
    // Midtown's towers, the first 200 in the tile's order (neighbors, along a Z-order curve).
    const bytes = await readLocal(`15/${lngToTileX(-73.9855)}/${latToTileY(40.758)}.bin`);
    if (bytes === null) {
      context.skip();
      return;
    }
    const views = decodeTile(bytes).allBuildings().slice(0, 200);
    const plain = views.map((b): Building => ({ rings: b.rings, heightM: b.heightM }));
    const { refLng, refLat } = projectionFor(plain, {});
    const scene = {
      trees: [], date: new Date(0), field: null, area: { west: refLng, south: refLat, east: refLng, north: refLat }, maxShadowLengthM: 1000,
    };
    for (const sun of [{ azimuthDeg: 200, altitudeDeg: 30 }, { azimuthDeg: 260, altitudeDeg: 8 }]) {
      expect(shadowMesh({ ...scene, buildings: views, sun }, 1)).toEqual(shadowMesh({ ...scene, buildings: plain, sun }, 1));
    }
  });
});
