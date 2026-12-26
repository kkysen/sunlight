import { describe, expect, it } from "vitest";
import { buildingBases } from "./ground";
import { readLocal, readLocalData } from "./localTiles";
import type { MetricPoint } from "./projection";
import { loadPlanTerrain } from "./routePlanner";
import { DEFAULT_MAX_SHADOW_LENGTH_M } from "./shadow";
import { createShadowIndex, shadedFraction, shadedFractionBetween, type Segment, type ShadowIndex } from "./shadowIndex";
import { MAX_DRAWN_SHADOW_M } from "./shadowProtocol";
import { sunPosition } from "./sun";
import { loadTerrainData } from "./terrainTiles";
import { buildingsForArea, loadBuildingData, ROUTE_TILE_CACHE_CAPACITY, type Fetch } from "./tileSource";
import {
  bisectedFraction,
  pointInPrismShadow,
  pointUnderCrown,
  random,
  SHAPES,
  SUNS,
  toBuilding,
  type Prism,
  type Shape,
} from "./shadowReference";
import type { SunPosition } from "./sun";
import type { Ground, GridBox } from "./terrainTiles";
import { projection, rectangle, REF } from "./testBuildings";
import { gridToLat, gridToLng, TileBuilding } from "./tiles";
import type { Tree } from "./treeTiles";
import { latToGrid, lngToGrid } from "./walkGraph";

/**
 * Ground given by a formula of local meters around `REF`:
 * `z = profile(x) + slopeY * y`, with `profile` linear between its `[x, z]` knots and level beyond the first and last,
 * and `NaN` east of `unknownEastOf`.
 */
class FormulaGround implements Ground {
  constructor(
    private readonly knots: ReadonlyArray<readonly [number, number]>,
    private readonly slopeY = 0,
    private readonly unknownEastOf = Infinity,
  ) {}

  at(x: number, y: number): number {
    if (x > this.unknownEastOf) {
      return NaN;
    }
    return this.profile(x) + this.slopeY * y;
  }

  private profile(x: number): number {
    const first = this.knots[0] as readonly [number, number];
    if (x <= first[0]) {
      return first[1];
    }
    for (let i = 1; i < this.knots.length; i++) {
      const [x0, z0] = this.knots[i - 1] as readonly [number, number];
      const [x1, z1] = this.knots[i] as readonly [number, number];
      if (x <= x1) {
        return z0 + ((x - x0) * (z1 - z0)) / (x1 - x0);
      }
    }
    return (this.knots[this.knots.length - 1] as readonly [number, number])[1];
  }

  groundAt(X: number, Y: number): number {
    const [x, y] = projection.project(gridToLng(X), gridToLat(Y));
    return this.at(x, y);
  }

  rangeIn(box: GridBox): { minM: number; maxM: number } | null {
    const [x0, y1] = projection.project(gridToLng(box.minX), gridToLat(box.minY));
    const [x1, y0] = projection.project(gridToLng(box.maxX), gridToLat(box.maxY));
    const xs = [x0, Math.min(x1, this.unknownEastOf), ...this.knots.map(([x]) => x).filter((x) => x > x0 && x < x1)];
    if (x0 > this.unknownEastOf) {
      return null;
    }
    const heights = xs.flatMap((x) => [y0, y1].map((y) => this.at(x, y)));
    return { minM: Math.min(...heights), maxM: Math.max(...heights) };
  }

  lowestIn(box: GridBox): number {
    return this.rangeIn(box)?.minM ?? NaN;
  }

  /** The x where the ground has a kink, to split stretches at. */
  get kinks(): number[] {
    return this.knots.map(([x]) => x);
  }
}

/** `[a, b]` cut where it crosses a vertical line `x = kink`, so the ground is linear along each piece. */
function splitAtKinks(a: MetricPoint, b: MetricPoint, kinks: readonly number[]): Array<[MetricPoint, MetricPoint]> {
  const ws = kinks
    .map((x) => (x - a[0]) / (b[0] - a[0]))
    .filter((w) => w > 0 && w < 1)
    .sort((p, q) => p - q);
  const points = [0, ...ws, 1].map((w): MetricPoint => [a[0] + w * (b[0] - a[0]), a[1] + w * (b[1] - a[1])]);
  return points.slice(1).map((point, i) => [points[i] as MetricPoint, point]);
}

/** A shape moved by `(x, y)` and given a height. */
function moved(shape: Shape, x: number, y: number, heightM: number): Shape {
  return { name: shape.name, rings: shape.rings.map((ring) => ring.map(([px, py]): MetricPoint => [px + x, py + y])), heightM };
}

/** The shape as the reference's prism on `ground`: its base the mean ground at its outer ring's corners. */
function prismOn(shape: Shape, ground: FormulaGround): Prism {
  const outer = shape.rings[0] ?? [];
  const baseM = outer.reduce((sum, [x, y]) => sum + ground.at(x, y), 0) / outer.length;
  return { rings: shape.rings, roofM: baseM + shape.heightM };
}

function shadeOf(index: ShadowIndex, a: MetricPoint, b: MetricPoint, ground: FormulaGround): number {
  return shadedFractionBetween(a, b, index, ground.at(...a), ground.at(...b));
}

const sun = (azimuthDeg: number, altitudeDeg: number): SunPosition => ({ azimuthDeg, altitudeDeg });

const PLANE = new FormulaGround([[0, 12]]);
const SLOPE = new FormulaGround([[-200, -11], [200, 21]], 0.03);
/** Synthetic Morningside: 40 m west of x = 0, falling 0.5 m per m to 15 m at x = 50, level beyond. */
const CLIFF = new FormulaGround([[0, 40], [50, 15]]);

describe("shadedFractionBetween on terrain", () => {
  it("matches the 3D reference for buildings on a plane, a slope, and a cliff", () => {
    const next = random(1729);
    for (const [name, ground, floorM] of [["plane", PLANE, 12], ["slope", SLOPE, -20], ["cliff", CLIFF, 15]] as const) {
      // Stretches partly in shadow, so the test isn't passed by ones wholly in or out.
      let partial = 0;
      for (const sun of SUNS) {
        const shapes = SHAPES.map((shape, i) => moved(shape, (next() - 0.5) * 160, (next() - 0.5) * 160, 5 + 10 * i + 20 * next()));
        const index = createShadowIndex(shapes.map(toBuilding), sun, { reference: REF, terrain: { ground, floorM } });
        const prisms = shapes.map((shape) => prismOn(shape, ground));
        const shaded = (point: MetricPoint, z: number): boolean =>
          prisms.some((prism) => pointInPrismShadow(point, z, prism, sun, DEFAULT_MAX_SHADOW_LENGTH_M));
        const coordinate = (): number => (next() - 0.5) * 300;
        for (let k = 0; k < 60; k++) {
          const from: MetricPoint = [coordinate(), coordinate()];
          const to: MetricPoint = [coordinate(), coordinate()];
          for (const [a, b] of splitAtKinks(from, to, ground.kinks)) {
            const want = bisectedFraction(a, b, ground.at(...a), ground.at(...b), shaded);
            partial += want > 0 && want < 1 ? 1 : 0;
            const got = shadeOf(index, a, b, ground);
            if (Math.abs(got - want) > 1e-6) {
              expect(got, `${name} ${JSON.stringify(sun)} ${JSON.stringify([a, b])}`).toBeCloseTo(want, 6);
            }
          }
          const point = shadeOf(index, from, from, ground);
          expect(point, `${name} point ${JSON.stringify(from)}`).toBe(shaded(from, ground.at(...from)) ? 1 : 0);
        }
      }
      expect(partial, name).toBeGreaterThan(40);
    }
  });

  it("shades synthetic Morningside to x = 187.3 m from a 20 m building atop the cliff, where flat ground stops at 77.7 m", () => {
    const low = sun(270, 12.85);
    const t = Math.tan((12.85 * Math.PI) / 180);
    // East wall at x = -10, on the 40 m plateau.
    const building = rectangle(-30, -10, -10, 10, 20);
    const index = createShadowIndex([building], low, { reference: REF, terrain: { ground: CLIFF, floorM: 15 } });
    const flat = createShadowIndex([building], low, { reference: REF });
    // The roof at 60 m meets the 15 m ground 45 / t past the wall.
    const edge = 45 / t - 10;
    expect(edge).toBeCloseTo(187.3, 1);
    expect(20 / t - 10).toBeCloseTo(77.7, 1);
    // On the plateau and down the cliff, all shaded; beyond, up to the edge.
    expect(shadeOf(index, [-10, 0], [0, 0], CLIFF)).toBe(1);
    expect(shadeOf(index, [0, 0], [50, 0], CLIFF)).toBe(1);
    const beyond = shadeOf(index, [50, 0], [400, 0], CLIFF);
    expect(Math.abs(50 + 350 * beyond - edge) / edge).toBeLessThan(1e-6);
    expect(shadeOf(index, [edge - 0.01, 0], [edge - 0.01, 0], CLIFF)).toBe(1);
    expect(shadeOf(index, [edge + 0.01, 0], [edge + 0.01, 0], CLIFF)).toBe(0);
    // Flat: the shadow ends 20 / t past the wall, wherever the ground is.
    const flatShade = shadedFractionBetween([-10, 0], [400, 0], flat);
    expect(Math.abs(-10 + 410 * flatShade - (20 / t - 10))).toBeLessThan(1e-6);
  });

  it("lengthens a 30 m building's shadow down a slope falling away from the sun", () => {
    const low = sun(270, 14.11);
    const t = Math.tan((14.11 * Math.PI) / 180);
    const fall = 30 / 450;
    // The ground falls toward the east, away from the sun.
    const slope = new FormulaGround([[-500, 30 + 500 * fall], [450, 0]]);
    // A building 10 m deep, its downhill wall at x = 0: its base is the ground under its middle, 5 m uphill.
    const building = rectangle(-10, -10, 0, 10, 30);
    const index = createShadowIndex([building], low, { reference: REF, terrain: { ground: slope, floorM: 0 } });
    const length = (30 + 5 * fall) / (t - fall);
    const shade = shadeOf(index, [0, 0], [400, 0], slope);
    expect(Math.abs(400 * shade - length) / length).toBeLessThan(1e-6);
    // The design's 162.4 m counts the roof from the ground at the downhill wall, as a level pad under the building gives.
    const pad = new FormulaGround([[0, 30], [450, 0]]);
    const onPad = createShadowIndex([building], low, { reference: REF, terrain: { ground: pad, floorM: 0 } });
    const padLength = 400 * shadeOf(onPad, [0, 0], [400, 0], pad);
    expect(Math.abs(padLength - 30 / (t - fall)) / padLength).toBeLessThan(1e-6);
    expect(padLength).toBeCloseTo(162.4, 1);
    expect(30 / t).toBeCloseTo(119.3, 1);
  });

  it("shades a bridge's deck lower than the terrain around it", () => {
    const ground = new FormulaGround([[0, 20]]);
    const from: MetricPoint = [45, -3];
    const to: MetricPoint = [45, 3];
    const shade = (deckM?: number): number => shadedFractionBetween(
      from, to,
      createShadowIndex([rectangle(-10, -10, 10, 10, 10)], sun(270, 20), {
        reference: REF,
        terrain: { ground, floorM: 10, ...(deckM === undefined ? {} : { deckM }) },
      }),
      10, 10,
    );
    // The roof is 20 m over the deck, so its shadow is 54.9 m long there, and 27.5 m on the terrain.
    expect(shade(10)).toBe(1);
    expect(shade()).toBe(0);
  });

  it("gives a building on unknown ground, or a stretch with unknown ends, its flat shadow", () => {
    const unknown = new FormulaGround([[0, 40], [50, 15]], 0, -20);
    const building = rectangle(-30, -10, -10, 10, 20);
    const low = sun(270, 12.85);
    const index = createShadowIndex([building], low, { reference: REF, terrain: { ground: unknown, floorM: 15 } });
    const flat = createShadowIndex([building], low, { reference: REF });
    for (const [a, b] of [[[-10, 0], [400, 0]], [[0, -5], [100, 5]], [[80, 0], [80, 0]]] as Array<[MetricPoint, MetricPoint]>) {
      expect(shadedFractionBetween(a, b, index, 40, 15)).toBe(shadedFractionBetween(a, b, flat));
      expect(shadedFractionBetween(a, b, createShadowIndex([building], low, { reference: REF, terrain: { ground: CLIFF, floorM: 15 } })))
        .toBe(shadedFractionBetween(a, b, flat));
    }
  });
});

describe("tree crowns on terrain", () => {
  const summer = new Date("2026-07-01T12:00:00-04:00");
  /** A tree at `(x, y)` local meters, its crown from 3 to 9 m above the ground at the trunk, 3 m across. */
  const treeAt = (x: number, y: number): Tree => {
    const [lng, lat] = projection.unproject(x, y);
    return { lng, lat, radiusM: 3, baseM: 3, topM: 9, evergreen: true };
  };
  const crownOn = (tree: Tree, ground: FormulaGround): { x: number; y: number; bottomM: number; topM: number; radiusM: number } => {
    const [x, y] = projection.project(tree.lng, tree.lat);
    const groundM = ground.at(x, y);
    return { x, y, bottomM: groundM + tree.baseM, topM: groundM + tree.topM, radiusM: tree.radiusM };
  };

  it("matches the 3D reference's ellipsoid on a slope", () => {
    const next = random(4669);
    let partial = 0;
    for (const sun of [...SUNS, { azimuthDeg: 250, altitudeDeg: 8 }]) {
      for (let k = 0; k < 6; k++) {
        const tree = treeAt((next() - 0.5) * 100, (next() - 0.5) * 100);
        const index = createShadowIndex([], sun, { reference: REF, trees: { trees: [tree], date: summer }, terrain: { ground: SLOPE, floorM: -20 } });
        const opacity = index.treeShadows[0]?.opacity ?? NaN;
        const crown = crownOn(tree, SLOPE);
        const shaded = (point: MetricPoint, z: number): boolean => pointUnderCrown(point, z, crown, sun, DEFAULT_MAX_SHADOW_LENGTH_M);
        for (let j = 0; j < 40; j++) {
          // Around the tree's shadow, so most stretches cross it.
          const around = (): MetricPoint => [crown.x + (next() - 0.3) * 80, crown.y + (next() - 0.5) * 80];
          const a = around();
          const b = around();
          const want = opacity * bisectedFraction(a, b, SLOPE.at(...a), SLOPE.at(...b), shaded);
          partial += want > 0 && want < opacity ? 1 : 0;
          const got = shadeOf(index, a, b, SLOPE);
          if (Math.abs(got - want) > 1e-6) {
            expect(got, `${JSON.stringify(sun)} ${JSON.stringify([a, b])}`).toBeCloseTo(want, 6);
          }
          expect(shadeOf(index, a, a, SLOPE)).toBe(shaded(a, SLOPE.at(...a)) ? opacity : 0);
        }
      }
    }
    expect(partial).toBeGreaterThan(100);
  });

  it("leaves lit a point above the treetop, and one the crown is behind, on a slope steeper than the sun", () => {
    const west = sun(270, 20);
    const t = Math.tan((20 * Math.PI) / 180);
    const tree = treeAt(0, 0);
    // Rising 0.8 m per m toward the sun, from 10 m at the trunk: the crown is from 13 to 19 m.
    const towardSun = new FormulaGround([[-100, 90], [100, -70]]);
    const index = createShadowIndex([], west, {
      reference: REF, trees: { trees: [tree], date: summer }, terrain: { ground: towardSun, floorM: -70 },
    });
    // 8 m toward the sun, on 16.4 m ground (between the crown's bottom and top): the crown is behind it, away from the sun.
    // Moved along the shadows by its height over the trunk's ground, as a flat shadow on a shifted plane would be,
    // it would land 8 m past the trunk, inside the flat ellipse.
    const behind: MetricPoint = [-8, 0];
    const flatEllipse = { center: 6 / t, along: Math.hypot(3, 3 / t) };
    expect(Math.abs(-8 + (towardSun.at(...behind) - 10) / t - flatEllipse.center)).toBeLessThan(flatEllipse.along);
    expect(shadeOf(index, behind, behind, towardSun)).toBe(0);
    // Above the treetop.
    const above: MetricPoint = [-12, 0];
    expect(towardSun.at(...above)).toBeGreaterThan(19);
    expect(shadeOf(index, above, above, towardSun)).toBe(0);
  });

  it("finds a crown's shadow past where it would end on flat ground, on a slope falling away from the sun", () => {
    const west = sun(270, 20);
    const t = Math.tan((20 * Math.PI) / 180);
    const tree = treeAt(0, 0);
    // Falling 0.2 m per m along the shadows, so the crown's middle, 6 m up, lands 6 / (t - 0.2) m away.
    const falling = new FormulaGround([[-100, 30], [100, -10]]);
    const index = createShadowIndex([], west, {
      reference: REF, trees: { trees: [tree], date: summer }, terrain: { ground: falling, floorM: -10 },
    });
    const under: MetricPoint = [6 / (t - 0.2), 0];
    expect(under[0]).toBeGreaterThan(6 / t + Math.hypot(3, 3 / t) + 5);
    expect(pointUnderCrown(under, falling.at(...under), crownOn(tree, falling), west, DEFAULT_MAX_SHADOW_LENGTH_M)).toBe(true);
    expect(shadeOf(index, under, under, falling)).toBe(index.treeShadows[0]?.opacity);
  });

  it("tests a tree on level ground by its flat shadow polygon, to the bit", () => {
    const next = random(2718);
    const trees = Array.from({ length: 12 }, () => treeAt((next() - 0.5) * 60, (next() - 0.5) * 60));
    for (const sun of SUNS) {
      const flat = createShadowIndex([], sun, { reference: REF, trees: { trees, date: summer } });
      const level = createShadowIndex([], sun, { reference: REF, trees: { trees, date: summer }, terrain: { ground: PLANE, floorM: 12 } });
      for (let k = 0; k < 100; k++) {
        const a: MetricPoint = [(next() - 0.3) * 120, (next() - 0.5) * 120];
        const b: MetricPoint = [(next() - 0.3) * 120, (next() - 0.5) * 120];
        expect(shadeOf(level, a, b, PLANE)).toBe(shadedFractionBetween(a, b, flat));
      }
    }
  });
});

describe("3D building shade on real data (skipped without local building and terrain tiles)", () => {
  const localFetch = (read: (path: string) => Promise<Uint8Array | null>): Fetch => async (url) => {
    const bytes = await read(url.replace(/\?.*$/, ""));
    return bytes === null ? new Response(null, { status: 404 }) : new Response(Uint8Array.from(bytes));
  };

  /**
   * Each point, at its time, as a zero-length segment: shaded in 3D (buildings only; the terrain's own shadow is tested in `src/terrainShadow.test.ts`)
   * and on flat ground, as `.scratch/3d-design/ref3d.py` sampled them for the design.
   */
  const cases: Array<{ name: string; lng: number; lat: number; at: string; in3d: number; flat: number }> = [
    { name: "Morningside, Oct 15 5 pm", lng: -73.95805, lat: 40.8065, at: "2026-10-15T17:00:00-04:00", in3d: 1, flat: 0 },
    { name: "Morningside, Oct 15 5 pm", lng: -73.95790, lat: 40.8065, at: "2026-10-15T17:00:00-04:00", in3d: 1, flat: 0 },
    { name: "Morningside, Jun 21 6:30 pm", lng: -73.95760, lat: 40.8065, at: "2026-06-21T18:30:00-04:00", in3d: 1, flat: 0 },
    { name: "Morningside, Jun 21 6:30 pm", lng: -73.95745, lat: 40.8065, at: "2026-06-21T18:30:00-04:00", in3d: 1, flat: 0 },
    { name: "Morningside cliff top, Oct 15 4 pm", lng: -73.95895, lat: 40.8065, at: "2026-10-15T16:00:00-04:00", in3d: 0, flat: 0 },
    { name: "Riverside, Oct 15 8:30 am", lng: -73.97575, lat: 40.7990, at: "2026-10-15T08:30:00-04:00", in3d: 1, flat: 0 },
    { name: "Riverside, Oct 15 8:30 am", lng: -73.97625, lat: 40.7990, at: "2026-10-15T08:30:00-04:00", in3d: 1, flat: 0 },
    { name: "Riverside, Jun 21 7 am", lng: -73.97400, lat: 40.7990, at: "2026-06-21T07:00:00-04:00", in3d: 1, flat: 0 },
    { name: "Riverside, Oct 15 9:30 am", lng: -73.97500, lat: 40.7990, at: "2026-10-15T09:30:00-04:00", in3d: 0, flat: 0 },
  ];

  it("shades the parks' points the design's reference found shaded only in 3D, and keeps the lit ones lit, as the 3D reference does", async (context) => {
    if (await readLocal("manifest.json") === null || await readLocalData("terrain", "manifest.json") === null) {
      context.skip();
      return;
    }
    const buildings = await loadBuildingData("", localFetch(readLocal), ROUTE_TILE_CACHE_CAPACITY);
    const terrain = await loadTerrainData("", localFetch((path) => readLocalData("terrain", path)), ROUTE_TILE_CACHE_CAPACITY);
    const results: string[] = [];
    for (const { name, lng, lat, at, in3d, flat } of cases) {
      const sun = sunPosition(new Date(at), lat, lng);
      const area = { west: lng - 1e-5, south: lat - 1e-5, east: lng + 1e-5, north: lat + 1e-5 };
      const planTerrain = await loadPlanTerrain(terrain, buildings, null, area, [sun]);
      if (planTerrain === null) {
        throw new Error(`no terrain at ${name}`);
      }
      const z = planTerrain.field.groundAt(lngToGrid(lng), latToGrid(lat));
      const segment: Segment = { from: [lng, lat], to: [lng, lat] };
      const found = await buildingsForArea(buildings, area, sun, MAX_DRAWN_SHADOW_M, planTerrain.reach);
      const index = createShadowIndex(found.buildings, sun, { maxShadowLengthM: MAX_DRAWN_SHADOW_M, terrain: planTerrain.index });
      const flatFound = await buildingsForArea(buildings, area, sun, MAX_DRAWN_SHADOW_M);
      const flatIndex = createShadowIndex(flatFound.buildings, sun, { maxShadowLengthM: MAX_DRAWN_SHADOW_M });
      const got3d = shadedFraction(segment, index, z, z);
      const gotFlat = shadedFraction(segment, flatIndex);
      // The 3D reference, on the same buildings, bases, and ground.
      const point = index.projection.project(lng, lat);
      const reference = found.buildings.some((building) => {
        if (!(building instanceof TileBuilding)) {
          return false;
        }
        const baseM = buildingBases(building.tile, planTerrain.field)[building.index] ?? NaN;
        if (Number.isNaN(baseM)) {
          return false;
        }
        const rings = building.rings.map((ring) => ring.map(([x, y]) => index.projection.project(x, y)));
        return pointInPrismShadow(point, z, { rings, roofM: baseM + building.heightM }, sun, MAX_DRAWN_SHADOW_M);
      });
      results.push(`${name} at ${String(lng)}: ground ${z.toFixed(1)} m, 3D ${String(got3d)} (reference ${String(reference)}), flat ${String(gotFlat)}`);
      expect(got3d, `${name} at ${String(lng)}: 3D against the reference`).toBe(reference ? 1 : 0);
      expect(got3d, `${name} at ${String(lng)}: 3D`).toBe(in3d);
      expect(gotFlat, `${name} at ${String(lng)}: flat`).toBe(flat);
    }
    console.log(results.join("\n"));
  });
});
