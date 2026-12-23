import { describe, expect, it } from "vitest";
import type { Building } from "./buildings";
import { mergedLandedShadow } from "./landedShadow";
import { readLocalData } from "./localTiles";
import { createProjection, type LocalProjection, type MetricPoint } from "./projection";
import { loadPlanTerrain } from "./routePlanner";
import type { MergedShadow, MultiPolygonCoordinates } from "./shadow";
import { createShadowIndex, shadedFractionBetween } from "./shadowIndex";
import { insideRings, pointUnderCrown, random } from "./shadowReference";
import { sunPosition, type SunPosition } from "./sun";
import { TerrainShadow } from "./terrainShadow";
import { CELL_UNITS, decodeTerrainTile, GROUND_FLOOR_M, loadTerrainData, TerrainField } from "./terrainTiles";
import { encodeTerrain, terrainGrid } from "./testTerrainTiles";
import { buildingsForArea, loadBuildingData, type Bounds, type Fetch } from "./tileSource";
import { gridToLat, gridToLng, TILE_UNITS } from "./tiles";
import { mergedTreeShadows } from "./treeShadow";
import { latToGrid, lngToGrid, metersPerUnit } from "./walkGraph";

const TX = 9649;
const TY = 12315;
const CELLS = TILE_UNITS / CELL_UNITS;
const projection = createProjection(gridToLng((TX + 0.5) * TILE_UNITS), gridToLat((TY + 0.5) * TILE_UNITS));
const CELL_M = CELL_UNITS * metersPerUnit(projection.refLat);
const REFERENCE = { lng: projection.refLng, lat: projection.refLat };

/** One tile, `heightM` meters high at `(x, y)` meters east and north of its middle. */
function fieldOf(heightM: (x: number, y: number) => number): TerrainField {
  return new TerrainField([decodeTerrainTile(encodeTerrain(
    TX,
    TY,
    terrainGrid((row, col) => Math.round(10 * heightM((col - 0.5 * CELLS) * CELL_M, (0.5 * CELLS - row) * CELL_M))),
  ))]);
}

function areaAround(halfM: number): Bounds {
  const [west, south] = projection.unproject(-halfM, -halfM);
  const [east, north] = projection.unproject(halfM, halfM);
  return { west, south, east, north };
}

function box(x0: number, y0: number, x1: number, y1: number, heightM: number, turn = 0): Building {
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  const ring = ([[x0, y0], [x1, y0], [x1, y1], [x0, y1]] as const).map(([x, y]) => projection.unproject(
    cx + (x - cx) * Math.cos(turn) - (y - cy) * Math.sin(turn),
    cy + (x - cx) * Math.sin(turn) + (y - cy) * Math.cos(turn),
  ));
  return { rings: [ring], heightM };
}

function local(polygons: MultiPolygonCoordinates, to: LocalProjection = projection): MetricPoint[][][] {
  return polygons.map((polygon) => polygon.map((ring) => ring.map(([lng, lat]) => to.project(lng, lat))));
}

function polygonsOf(merged: MergedShadow): MultiPolygonCoordinates {
  return merged.allShade ? [] : merged.polygons;
}

/** Whether a point is inside the polygons. */
function inside(x: number, y: number, polygons: readonly MetricPoint[][][]): boolean {
  return polygons.some((rings) => insideRings(x, y, rings));
}

function mostX(polygons: readonly MetricPoint[][][]): number {
  return Math.max(...polygons.flat(2).map(([x]) => x));
}

/** A sun low in the west, whose shadows run due east. */
const WEST: SunPosition = { azimuthDeg: 270, altitudeDeg: 12.85 };
const TAN = Math.tan((WEST.altitudeDeg * Math.PI) / 180);

/** Points around `(x, y)`, `marginM` away. */
function around(x: number, y: number, marginM: number): MetricPoint[] {
  return Array.from({ length: 8 }, (_, k) => [x + marginM * Math.cos((k * Math.PI) / 4), y + marginM * Math.sin((k * Math.PI) / 4)]);
}

describe("mergedLandedShadow", () => {
  const options = { reference: REFERENCE, maxShadowLengthM: 1000 };

  it("casts the flat shadow on level ground and on ground that isn't loaded", () => {
    const building = box(-10, -10, 10, 10, 20);
    for (const field of [fieldOf(() => 12), new TerrainField([])]) {
      const polygons = local(polygonsOf(mergedLandedShadow([building], WEST, field, areaAround(300), options)));
      expect(polygons).toHaveLength(1);
      expect(mostX(polygons)).toBeCloseTo(10 + 20 / TAN, 0);
      expect(polygons[0]?.[0]?.length).toBeLessThanOrEqual(8);
    }
  });

  it("lands a cliff-top building's shadow, and the cliff's own, on the ground below", () => {
    // The last cell before the edge is level, and the ground drops within the next one.
    const field = fieldOf((x) => (x < CELL_M / 2 ? 25 : 0));
    const east = mostX(local(polygonsOf(mergedLandedShadow([box(-24, -10, -4, 10, 20)], WEST, field, areaAround(400), options))));
    expect(Math.abs(east - (-4 + 45 / TAN))).toBeLessThan(0.2);
    const cliff = local(polygonsOf(mergedLandedShadow([], WEST, field, areaAround(200), options)));
    expect(cliff).toHaveLength(1);
    // The cliff's top edge is at the last sample still 25 m high.
    expect(Math.abs(mostX(cliff) - 25 / TAN)).toBeLessThan(2);
    expect(inside(-10, 0, cliff)).toBe(false);
  });

  it("stops a shadow on ground that rises, and casts none where the ground is over the roof", () => {
    const field = fieldOf((x) => Math.max(0, Math.min(x / 2, 60)));
    const east = mostX(local(polygonsOf(mergedLandedShadow([box(-20, -10, 0, 10, 20)], WEST, field, areaAround(300), options))));
    expect(Math.abs(east - 20 / (TAN + 0.5))).toBeLessThan(0.3);
  });

  it("leaves lit patches as holes in the hills' shadow", () => {
    // A wall of a hill, with a knoll in its shadow whose top is in the sun.
    const field = fieldOf((x, y) => (x < 0 ? 60 : Math.max(0, 50 - Math.hypot(x - 100, y))));
    const polygons = local(polygonsOf(mergedLandedShadow([], WEST, field, areaAround(200), options)));
    expect(inside(100, 0, polygons)).toBe(false);
    expect(inside(40, 0, polygons)).toBe(true);
    expect(polygons.some((rings) => rings.length > 1)).toBe(true);
  });

  it("traces the hills without crawling along block edges under a sun due east", () => {
    const ridge = fieldOf((x) => Math.max(0, 60 - Math.abs(x)));
    const start = performance.now();
    const polygons = local(polygonsOf(mergedLandedShadow([], { azimuthDeg: 90, altitudeDeg: 4 }, ridge, areaAround(300), options)));
    expect(inside(-150, 0, polygons)).toBe(true);
    // About 50 ms; it took over 20 s.
    expect(performance.now() - start).toBeLessThan(5_000);
  });

  it("agrees with routing's shade on rolling ground, away from the edges", () => {
    const field = fieldOf((x, y) => 25 + 15 * Math.sin(x / 45) + 10 * Math.cos(y / 60 + x / 200));
    const next = random(7);
    const buildings = Array.from({ length: 25 }, () => {
      const x = -250 + 500 * next();
      const y = -250 + 500 * next();
      return box(x, y, x + 10 + 40 * next(), y + 10 + 20 * next(), 5 + 40 * next(), next() * Math.PI);
    });
    let shadedPoints = 0;
    let litPoints = 0;
    for (const sun of [WEST, { azimuthDeg: 130, altitudeDeg: 25 }, { azimuthDeg: 215, altitudeDeg: 55 }]) {
      const polygons = local(polygonsOf(mergedLandedShadow(buildings, sun, field, areaAround(300), options)));
      const index = createShadowIndex(buildings, sun, { ...options, terrain: { ground: field, floorM: 0, caster: field } });
      const shaded = ([x, y]: MetricPoint): boolean => {
        const [lng, lat] = projection.unproject(x, y);
        const z = field.groundAt(lngToGrid(lng), latToGrid(lat));
        return shadedFractionBetween([x, y], [x, y], index, z, z) > 0;
      };
      for (let i = 0; i < 1500; i++) {
        const x = -280 + 560 * next();
        const y = -280 + 560 * next();
        const want = shaded([x, y]);
        if (around(x, y, 2.5).some((point) => shaded(point) !== want)) {
          continue;
        }
        if (want) {
          shadedPoints++;
        } else {
          litPoints++;
        }
        expect(inside(x, y, polygons), `${x}, ${y} under a sun at ${sun.altitudeDeg}`).toBe(want);
      }
    }
    expect(shadedPoints).toBeGreaterThan(500);
    expect(litPoints).toBeGreaterThan(500);
  });

  it("agrees with routing's shade in Morningside (skipped without local tiles)", async (context) => {
    if (await readLocalData("buildings", "manifest.json") === null || await readLocalData("terrain", "manifest.json") === null) {
      context.skip();
      return;
    }
    const from = (kind: string): Fetch => async (url) => {
      const bytes = await readLocalData(kind, url.replace(/\?.*$/, ""));
      return bytes === null ? new Response(null, { status: 404 }) : new Response(Uint8Array.from(bytes));
    };
    const buildings = await loadBuildingData("", from("buildings"));
    const terrain = await loadTerrainData("", from("terrain"));
    const [lng, lat] = [-73.9583, 40.8065];
    const here = createProjection(lng, lat);
    const area = { west: lng - 0.003, south: lat - 0.002, east: lng + 0.003, north: lat + 0.002 };
    const sun = sunPosition(new Date("2026-10-15T17:00:00-04:00"), lat, lng);
    const ground = await loadPlanTerrain(terrain, buildings, null, area, [sun]);
    if (ground === null) {
      throw new Error("no terrain in Morningside");
    }
    const found = await buildingsForArea(buildings, area, sun, 1000, ground.reach);
    const place = { reference: { lng, lat }, maxShadowLengthM: 1000 };
    const polygons = local(polygonsOf(mergedLandedShadow(found.buildings, sun, ground.field, area, place)), here);
    // The design's points, for the hills alone: three in the park under the cliff, and one in the sun beyond.
    const hills = local(polygonsOf(mergedLandedShadow([], sun, ground.field, area, place)), here);
    for (const [at, want] of [[-73.95865, true], [-73.9582, true], [-73.9579, true], [-73.957, false]] as const) {
      expect(inside(...here.project(at, lat), hills), `${at}`).toBe(want);
    }
    const index = createShadowIndex(found.buildings, sun, { ...place, terrain: ground.index });
    const shaded = ([x, y]: MetricPoint): boolean => {
      const [pointLng, pointLat] = here.unproject(x, y);
      const z = ground.field.groundAt(lngToGrid(pointLng), latToGrid(pointLat));
      return shadedFractionBetween([x, y], [x, y], index, z, z) > 0;
    };
    const next = random(3);
    let checked = 0;
    let wrong = 0;
    for (let i = 0; i < 4000; i++) {
      const [x, y] = here.project(area.west + next() * (area.east - area.west), area.south + next() * (area.north - area.south));
      const want = shaded([x, y]);
      if (around(x, y, 2.5).every((point) => shaded(point) === want)) {
        checked++;
        if (inside(x, y, polygons) !== want) {
          wrong++;
        }
      }
    }
    expect(checked).toBeGreaterThan(2500);
    // Hill shadows are sampled every 7 m, so a few narrow ones are missed.
    expect(wrong / checked).toBeLessThan(0.005);
  });
});

describe("TerrainShadow.landingM", () => {
  it("finds the first ground a falling ray meets, as a fine march does", () => {
    const field = fieldOf((x, y) => 20 + 12 * Math.sin(x / 30) + 8 * Math.cos(y / 25) + (x > 60 ? -10 : 0));
    const next = random(11);
    for (let i = 0; i < 300; i++) {
      const sun = { azimuthDeg: 360 * next(), altitudeDeg: 5 + 50 * next() };
      const shadow = new TerrainShadow(field, sun, 1000, projection);
      const rise = Math.tan((sun.altitudeDeg * Math.PI) / 180);
      const away = ((sun.azimuthDeg + 180) * Math.PI) / 180;
      const x = -200 + 400 * next();
      const y = -200 + 400 * next();
      const at = (s: number): number => {
        const [lng, lat] = projection.unproject(x + s * Math.sin(away), y + s * Math.cos(away));
        return field.groundAt(lngToGrid(lng), latToGrid(lat));
      };
      const topM = at(0) - 2 + 40 * next();
      const [lng, lat] = projection.unproject(x, y);
      const found = shadow.landingM(lngToGrid(lng), latToGrid(lat), topM, 250, GROUND_FLOOR_M);
      let want = 0;
      while (want < 250 && at(want) < topM - want * rise) {
        want += 0.1;
      }
      expect(Math.abs(found - Math.min(want, 250)), `${x}, ${y}, sun ${sun.azimuthDeg} ${sun.altitudeDeg}`).toBeLessThan(0.25);
    }
  });
});

describe("mergedTreeShadows on terrain", () => {
  it("moves a tree's shadow to where it lands on a slope", () => {
    const date = new Date("2026-07-01T17:00:00Z");
    const [lng, lat] = projection.unproject(0, 0);
    const tree = { lng, lat, radiusM: 5, baseM: 3, topM: 15, evergreen: false };
    const sun = { azimuthDeg: 270, altitudeDeg: 30 };
    for (const slope of [-0.25, 0, 0.25]) {
      const field = fieldOf((x) => 200 + slope * x);
      const shades = mergedTreeShadows([tree], sun, date, { reference: REFERENCE, maxShadowLengthM: 1000 }, field);
      const polygons = local(shades[0]?.polygons ?? []);
      const crown = { x: 0, y: 0, radiusM: 5, bottomM: 203, topM: 215 };
      let checked = 0;
      for (let x = -10; x < 80; x += 0.7) {
        for (let y = -7; y < 7; y += 0.7) {
          const under = ([px, py]: MetricPoint): boolean => pointUnderCrown([px, py], 200 + slope * px, crown, sun, 1000);
          const want = under([x, y]);
          if (around(x, y, 1).every((point) => under(point) === want)) {
            checked++;
            expect(inside(x, y, polygons), `${x}, ${y} on a slope of ${slope}`).toBe(want);
          }
        }
      }
      expect(checked).toBeGreaterThan(1000);
    }
  });
});
