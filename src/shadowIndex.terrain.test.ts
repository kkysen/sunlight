import { describe, expect, it } from "vitest";
import type { MetricPoint } from "./projection";
import { DEFAULT_MAX_SHADOW_LENGTH_M } from "./shadow";
import { createShadowIndex, shadedFractionBetween, type ShadowIndex } from "./shadowIndex";
import {
  bisectedFraction,
  pointInPrismShadow,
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
import { gridToLat, gridToLng } from "./tiles";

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
