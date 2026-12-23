import { describe, expect, it } from "vitest";
import { readLocal, readLocalData } from "./localTiles";
import { createProjection } from "./projection";
import { loadPlanTerrain } from "./routePlanner";
import { shadowDirection } from "./shadow";
import { createShadowIndex, shadedFractionBetween } from "./shadowIndex";
import { random } from "./shadowReference";
import { sunPosition, type SunPosition } from "./sun";
import { TerrainShadow } from "./terrainShadow";
import { CELL_UNITS, decodeTerrainTile, loadTerrainData, TerrainField } from "./terrainTiles";
import { encodeTerrain, terrainGrid } from "./testTerrainTiles";
import { loadBuildingData, type Fetch } from "./tileSource";
import { gridToLat, gridToLng, TILE_UNITS } from "./tiles";
import { latToGrid, lngToGrid, metersPerUnit } from "./walkGraph";

const TX = 9649;
const TY = 12315;
const CELLS = TILE_UNITS / CELL_UNITS;
/** The middle of the first tile. */
const projection = createProjection(gridToLng((TX + 0.5) * TILE_UNITS), gridToLat((TY + 0.5) * TILE_UNITS));
const CELL_M = CELL_UNITS * metersPerUnit(projection.refLat);

/** A field of `tiles` tiles in a row from west to east, `heightM` meters high at `(x, y)` meters east and north of the first's middle. */
function fieldOf(heightM: (x: number, y: number) => number, tiles = 1): TerrainField {
  return new TerrainField(Array.from({ length: tiles }, (_, k) => decodeTerrainTile(encodeTerrain(
    TX + k,
    TY,
    terrainGrid((row, col) => Math.round(10 * heightM((col + (k - 0.5) * CELLS) * CELL_M, (0.5 * CELLS - row) * CELL_M))),
  ))));
}

/** World grid point of local meters. */
function grid(x: number, y: number): [number, number] {
  const [lng, lat] = projection.unproject(x, y);
  return [lngToGrid(lng), latToGrid(lat)];
}

/** Whether the terrain rises more than `depthM` over the ray from the ground at `(X, Y)`, trying every `stepM` along it. */
function marched(field: TerrainField, X: number, Y: number, sun: SunPosition, maxLengthM: number, depthM: number, stepM: number): boolean {
  const [awayX, awayY] = shadowDirection(sun);
  const unitM = metersPerUnit(projection.refLat);
  const rise = Math.tan((sun.altitudeDeg * Math.PI) / 180);
  const z = field.groundAt(X, Y);
  for (let s = stepM; s <= maxLengthM; s += stepM) {
    if (field.groundAt(X - (s * awayX) / unitM, Y + (s * awayY) / unitM) > z + depthM + s * rise) {
      return true;
    }
  }
  return false;
}

/** The shaded parts of a stretch of ground, as distances in meters from `a`. */
function parts(field: TerrainField, sun: SunPosition, a: [number, number], b: [number, number]): Array<[number, number]> {
  const found: Array<[number, number]> = [];
  const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
  new TerrainShadow(field, sun, 1000, projection)
    .shadedParts(...a, ...b, 0, 0, (from, to) => found.push([from * length, to * length]));
  return found;
}

describe("TerrainShadow", () => {
  it("shades what a fine march toward the sun finds shaded, on ridges, bowls, cliffs, and slopes", () => {
    const next = random(4242);
    const surfaces: Array<[string, (x: number, y: number) => number]> = [
      ["ridges", (x, y) => 20 + 12 * Math.sin(x / 40) + 8 * Math.cos((x + 2 * y) / 70)],
      ["bowl", (x, y) => Math.min(45, (x * x + y * y) / 1500)],
      ["cliff", (x) => (x < 0 ? 40 : Math.max(15, 40 - x / 2))],
      ["slope", (x) => 60 - x / 9],
    ];
    for (const [name, surface] of surfaces) {
      const field = fieldOf(surface);
      let shaded = 0;
      for (let k = 0; k < 24; k++) {
        const sun = { azimuthDeg: next() * 360, altitudeDeg: 2 + next() * 25 };
        const shadow = new TerrainShadow(field, sun, 1000, projection);
        for (let i = 0; i < 60; i++) {
          const [X, Y] = grid((next() - 0.5) * 850, (next() - 0.5) * 850);
          const got = shadow.shaded(X, Y, -Infinity);
          shaded += got ? 1 : 0;
          // It samples the ray every half cell, so it may miss terrain only just over it, and finds none that isn't.
          if (got) {
            expect(marched(field, X, Y, sun, 1001, 0.08, 0.1), `${name} ${JSON.stringify(sun)} lit`).toBe(true);
          } else {
            expect(marched(field, X, Y, sun, 999, 0.8, 0.5), `${name} ${JSON.stringify(sun)} shaded`).toBe(false);
          }
        }
      }
      expect(shaded, name).toBeGreaterThan(20);
    }
  });

  it("ends a synthetic Morningside cliff's shadow where its top's ray lands", () => {
    // 25 m of cliff, west of x = 0; the sun in the west, 12.853 degrees up: 25 / tan is 109.6 m.
    const altitudeDeg = (Math.atan(25 / 109.6) * 180) / Math.PI;
    const field = fieldOf((x) => (x <= 0 ? 40 : Math.max(15, 40 - x / 2)));
    const found = parts(field, { azimuthDeg: 270, altitudeDeg }, [-50, 0], [200, 0]);
    expect(found.length).toBe(1);
    const [[from, to]] = found as [[number, number]];
    expect(from - 50).toBeGreaterThan(-1);
    expect(from - 50).toBeLessThan(4);
    expect(to - 50).toBeGreaterThan(105);
    expect(to - 50).toBeLessThan(114);
  });

  it("casts a ridge's shadow into the next tile, and none from unknown ground", () => {
    // A ridge near the west edge of the second tile (which begins 460 m or so east), and the sun beyond it in the east.
    const edge = 0.5 * CELLS * CELL_M;
    const surface = (x: number): number => 10 + Math.max(0, 30 - Math.abs(x - edge - 60));
    const sun = { azimuthDeg: 90, altitudeDeg: 10 };
    const at = grid(edge - 40, 0);
    expect(new TerrainShadow(fieldOf(surface, 2), sun, 1000, projection).shaded(...at, 0)).toBe(true);
    expect(new TerrainShadow(fieldOf(surface, 1), sun, 1000, projection).shaded(...at, 0)).toBe(false);
  });

  it("lights a bridge's deck over ground in shadow", () => {
    const field = fieldOf((x) => (x <= 0 ? 40 : 10));
    const shadow = new TerrainShadow(field, { azimuthDeg: 270, altitudeDeg: 20 }, 1000, projection);
    const at = grid(30, 0);
    expect(shadow.shaded(...at, 10)).toBe(true);
    expect(shadow.shaded(...at, 35)).toBe(false);
  });

  it("adds to buildings' shade in an index, once where they overlap", () => {
    const field = fieldOf((x) => (x <= 0 ? 40 : 10));
    const sun = { azimuthDeg: 270, altitudeDeg: 45 };
    const reference = { lng: projection.refLng, lat: projection.refLat };
    const ring = ([[10, -5], [20, -5], [20, 5], [10, 5], [10, -5]] as const).map(([x, y]) => projection.unproject(x, y));
    const buildings = [{ rings: [ring], heightM: 20 }];
    const shade = (caster: boolean): number => shadedFractionBetween(
      [2 * CELL_M, 0], [100, 0],
      createShadowIndex(buildings, sun, { reference, terrain: { ground: field, floorM: 10, ...(caster ? { caster: field } : {}) } }),
      10, 10,
    ) * (100 - 2 * CELL_M);
    // The building shades 10 to 40 m, and the cliff the first 30 m or so.
    expect(shade(false)).toBeCloseTo(30, 3);
    expect(shade(true)).toBeGreaterThan(40 - 2 * CELL_M - 0.01);
    expect(shade(true)).toBeLessThan(40 - 2 * CELL_M + 0.01);
  });

  it("shades Morningside's cliff and the park below it at the design's points (skipped without local tiles)", async (context) => {
    if (await readLocal("manifest.json") === null || await readLocalData("terrain", "manifest.json") === null) {
      context.skip();
      return;
    }
    const from = (read: (path: string) => Promise<Uint8Array | null>): Fetch => async (url) => {
      const bytes = await read(url.replace(/\?.*$/, ""));
      return bytes === null ? new Response(null, { status: 404 }) : new Response(Uint8Array.from(bytes));
    };
    const buildings = await loadBuildingData("", from(readLocal));
    const terrain = await loadTerrainData("", from((path) => readLocalData("terrain", path)));
    const lat = 40.8065;
    for (const [at, points] of [
      ["2026-10-15T17:00:00-04:00", [[-73.95865, true], [-73.95820, true], [-73.95790, true], [-73.95700, false]]],
      ["2026-06-21T18:30:00-04:00", [[-73.95865, true], [-73.95820, true]]],
    ] as const) {
      for (const [lng, want] of points) {
        const sun = sunPosition(new Date(at), lat, lng);
        const area = { west: lng - 1e-5, south: lat - 1e-5, east: lng + 1e-5, north: lat + 1e-5 };
        const plan = await loadPlanTerrain(terrain, buildings, null, area, [sun]);
        const shadow = new TerrainShadow(plan?.field ?? fieldOf(() => 0), sun, 1000, createProjection(lng, lat));
        expect(shadow.shaded(lngToGrid(lng), latToGrid(lat), -Infinity), `${at} ${lng}`).toBe(want);
      }
    }
  });
});
