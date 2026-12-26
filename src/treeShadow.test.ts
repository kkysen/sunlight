import { describe, expect, it } from "vitest";
import { createProjection } from "./projection";
import { TileCache } from "./tileSource";
import { makePiece, shadowDirection } from "./shadow";
import { treeShadowPiece, treeShadows } from "./treeShadow";
import { decodeTreeTile, treesForArea, type Tree, type TreeData } from "./treeTiles";
import { gridToLat, gridToLng, TILE_UNITS } from "./tiles";
import { metersPerUnit } from "./walkGraph";

describe("tree tiles", () => {
  it("decode an SLT2 tile", () => {
    // An evergreen in the cell 6 east and 1 north of tile 9650/12320's corner, crown 3.5 m wide, 2 m to 9 m up,
    // then a deciduous tree 10 cells south of it.
    const bytes = Uint8Array.from([
      0x53, 0x4c, 0x54, 0x32, 15, 0xb2, 0x4b, 0xa0, 0x60, 2,
      12, 0, 1, 20, 35, 10, 20, 0, 70, 30, 1, 0,
    ]);
    const tile = decodeTreeTile(bytes);
    expect([tile.x, tile.y]).toEqual([9650, 12320]);
    expect(tile.trees).toEqual([{
      lng: gridToLng(9650 * TILE_UNITS + 6 * 16 + 8),
      lat: gridToLat(12320 * TILE_UNITS - 8),
      radiusM: 3.5,
      baseM: 2,
      topM: 9,
      evergreen: true,
    }, {
      lng: gridToLng(9650 * TILE_UNITS + 6 * 16 + 8),
      lat: gridToLat(12320 * TILE_UNITS + 9 * 16 + 8),
      radiusM: 1,
      baseM: 0,
      topM: 3,
      evergreen: false,
    }]);
    expect(() => decodeTreeTile(Uint8Array.from([...bytes, 0]))).toThrow(/trailing/);
    expect(() => decodeTreeTile(bytes.subarray(0, bytes.length - 1))).toThrow(/truncated/);
  });
});

describe("tree shadow", () => {
  it("is the crown's ellipse cast away from the sun", () => {
    const projection = createProjection(-73.98, 40.75);
    const tree: Tree = { lng: -73.98, lat: 40.75, radiusM: 3, baseM: 2, topM: 8, evergreen: false };
    // Sun due south at 45 degrees: the crown's middle (5 m up) lands 5 m north,
    // 3 m wide across and hypot(3, 3) m along.
    const piece = treeShadowPiece(tree, projection, { azimuthDeg: 180, altitudeDeg: 45 });
    const ring = piece.rings[0] ?? [];
    expect(ring).toHaveLength(12);
    let area = 0;
    let cx = 0;
    let cy = 0;
    for (let i = 0; i < ring.length; i++) {
      const [x0, y0] = ring[i] ?? [0, 0];
      const [x1, y1] = ring[(i + 1) % ring.length] ?? [0, 0];
      area += (x0 * y1 - x1 * y0) / 2;
      cx += x0 / ring.length;
      cy += y0 / ring.length;
    }
    // Counterclockwise, with the ellipse's area.
    expect(area).toBeCloseTo(Math.PI * 3 * Math.hypot(3, 3), 6);
    expect(cx).toBeCloseTo(0, 6);
    expect(cy).toBeCloseTo(5, 6);
    expect(piece.maxX - piece.minX).toBeLessThan(piece.maxY - piece.minY);
  });
});

describe("treeShadows", () => {
  it("casts each tree as treeShadowPiece does, boxed as makePiece does", () => {
    const projection = createProjection(-73.98, 40.75);
    const trees: Tree[] = [
      { lng: -73.98, lat: 40.75, radiusM: 3, baseM: 2, topM: 8, evergreen: false },
      { lng: -73.9801, lat: 40.7502, radiusM: 5, baseM: 1, topM: 30, evergreen: true },
      { lng: -73.9799, lat: 40.7499, radiusM: 0, baseM: 0, topM: 4, evergreen: false },
    ];
    for (const sun of [{ azimuthDeg: 180, altitudeDeg: 45 }, { azimuthDeg: 250, altitudeDeg: 3 }, { azimuthDeg: 95, altitudeDeg: 70 }]) {
      const shadows = treeShadows(trees, projection, sun, new Date("2026-06-15T17:00:00Z"), 100);
      shadows.forEach(({ piece }, i) => {
        const tree = trees[i];
        expect(tree).toBeDefined();
        if (tree !== undefined) {
          expect(piece).toStrictEqual(treeShadowPiece(tree, projection, sun, 100));
        }
        expect(piece).toStrictEqual(makePiece(piece.rings, piece.convex));
      });
    }
  });

  it("places each shadow in the frame along the shadows, as its polygon is", () => {
    const projection = createProjection(-73.98, 40.75);
    const tree: Tree = { lng: -73.9801, lat: 40.7502, radiusM: 5, baseM: 1, topM: 30, evergreen: true };
    for (const sun of [{ azimuthDeg: 180, altitudeDeg: 45 }, { azimuthDeg: 250, altitudeDeg: 3 }, { azimuthDeg: 95, altitudeDeg: 70 }]) {
      const [shadow] = treeShadows([tree], projection, sun, new Date("2026-06-15T17:00:00Z"), 100);
      expect(shadow).toBeDefined();
      if (shadow === undefined) {
        continue;
      }
      const [ux, uy] = shadowDirection(sun);
      const ring = shadow.piece.rings[0] ?? [];
      const u = ring.map(([x, y]) => x * ux + y * uy);
      const v = ring.map(([x, y]) => y * ux - x * uy);
      expect(Math.min(...u)).toBeCloseTo(shadow.u - shadow.along, 9);
      expect(Math.max(...u)).toBeCloseTo(shadow.u + shadow.along, 9);
      expect(Math.min(...v)).toBeCloseTo(shadow.v - shadow.across, 9);
      expect(Math.max(...v)).toBeCloseTo(shadow.v + shadow.across, 9);
      expect(shadow.piece).toBe(shadow.piece);
    }
  });
});

describe("treesForArea", () => {
  it("keeps a tree whose polygon, not its ellipse, reaches the area at a 1 degree sun", async () => {
    const [x, y] = [9650, 12320];
    const half = TILE_UNITS / 2;
    const tree: Tree = {
      lng: gridToLng(x * TILE_UNITS + half),
      lat: gridToLat(y * TILE_UNITS + half),
      radiusM: 3,
      baseM: 0,
      topM: 20,
      evergreen: false,
    };
    const sun = { azimuthDeg: 180, altitudeDeg: 1 };
    // The shadow points north, but the polygon's back end reaches about 13 m south of the trunk,
    // past the ellipse's box (3 m): the area starts 8 m south.
    const projection = createProjection(tree.lng, tree.lat);
    expect(treeShadowPiece(tree, projection, sun).minY).toBeLessThan(-12);
    const [west, north] = projection.unproject(-50, -8);
    const [east, south] = projection.unproject(50, -100);
    // The tile's content is just the crown, as `pipeline/tree_build.py` writes it.
    const crown = Math.ceil(tree.radiusM / metersPerUnit(tree.lat));
    const entry = { x, y, trees: 1, minX: half - crown, minY: half - crown, maxX: half + crown, maxY: half + crown };
    const data: TreeData = {
      manifest: { maxTopM: tree.topM, maxRadiusM: tree.radiusM, tiles: [entry] },
      version: "v",
      tiles: new TileCache(() => Promise.resolve(new Uint8Array()), 4, () => ({ x, y, trees: [tree] })),
    };
    expect(await treesForArea(data, { west, south, east, north }, sun)).toEqual({ trees: [tree], failedTiles: 0 });
  });
});
