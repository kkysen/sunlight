import { describe, expect, it } from "vitest";
import { DEFAULT_MAX_SHADOW_LENGTH_M, shadowOffset } from "./shadow";
import { createShadowIndex, shadedFraction, type Segment } from "./shadowIndex";
import type { SunPosition } from "./sun";
import type { Tree } from "./treeTiles";
import {
  random,
  sampledShadedFraction,
  SHAPES,
  SUNS,
  toBuilding,
} from "./shadowReference";
import { projection, rectangle, REF } from "./testBuildings";

const sun = (azimuthDeg: number, altitudeDeg: number): SunPosition => ({ azimuthDeg, altitudeDeg });

/** A segment between two points given in local meters. */
function segment(x0: number, y0: number, x1: number, y1: number): Segment {
  return { from: projection.unproject(x0, y0), to: projection.unproject(x1, y1) };
}

const southSun = sun(180, 45);

describe("shadedFraction", () => {
  // Shadow of the cube covers x in [-5, 5], y in [-5, 15].
  const cube = rectangle(-5, -5, 5, 5, 10);
  const index = createShadowIndex([cube], southSun, { reference: REF });

  it("is 1 for a segment fully in shadow", () => {
    expect(shadedFraction(segment(-3, 8, 3, 12), index)).toBeCloseTo(1, 9);
  });

  it("is 0 for a segment fully in the sun", () => {
    expect(shadedFraction(segment(10, 0, 30, 0), index)).toBe(0);
    // South of the building, where a south sun leaves no shadow.
    expect(shadedFraction(segment(-20, -8, 20, -8), index)).toBe(0);
  });

  it("is 0.5 for a segment half in shadow", () => {
    // Runs east along y = 10 from x = 0 (in shadow) to x = 10 (out at x = 5): 5 of 10 m.
    expect(shadedFraction(segment(0, 10, 10, 10), index)).toBeCloseTo(0.5, 9);
    // Crosses the whole shadow: 10 of 30 m.
    expect(shadedFraction(segment(-15, 10, 15, 10), index)).toBeCloseTo(1 / 3, 9);
  });

  it("handles a diagonal segment crossing a corner", () => {
    // From (-10, 0) to (10, 20): inside x in [-5, 5] means t in [0.25, 0.75].
    expect(shadedFraction(segment(-10, 0, 10, 20), index)).toBeCloseTo(0.5, 9);
  });

  it("gives the same answer in either direction", () => {
    expect(shadedFraction(segment(10, 10, 0, 10), index)).toBeCloseTo(0.5, 9);
  });

  it("treats a zero-length segment as a point", () => {
    expect(shadedFraction(segment(0, 10, 0, 10), index)).toBe(1);
    expect(shadedFraction(segment(20, 10, 20, 10), index)).toBe(0);
  });

  it("is 0 when there are no buildings", () => {
    const empty = createShadowIndex([], southSun, { reference: REF });
    expect(shadedFraction(segment(0, 0, 10, 10), empty)).toBe(0);
  });

  it("is 1 everywhere when the sun is down", () => {
    const night = createShadowIndex([cube], sun(180, -5), { reference: REF });
    expect(night.allShade).toBe(true);
    expect(shadedFraction(segment(100, 100, 200, 200), night)).toBe(1);
    const horizon = createShadowIndex([cube], sun(180, 0), { reference: REF });
    expect(shadedFraction(segment(100, 100, 200, 200), horizon)).toBe(1);
  });

  it("does not double-count overlapping shadows of two buildings", () => {
    // Shadows cover y in [-5, 15] and [-3, 17]; the walk along x = 0 from y = -5 to y = 25
    // is in shadow for y in [-5, 17], so 22 of 30 m.
    const two = createShadowIndex([cube, rectangle(-5, -3, 5, 7, 10)], southSun, { reference: REF });
    expect(shadedFraction(segment(0, -5, 0, 25), two)).toBeCloseTo(22 / 30, 9);
  });

  it("adds up shadows of separate buildings", () => {
    const two = createShadowIndex(
      [rectangle(-5, -5, 5, 5, 10), rectangle(20, -5, 30, 5, 10)],
      southSun,
      { reference: REF },
    );
    // Along y = 0 from x = -10 to x = 40 (50 m): in shadow for [-5, 5] and [20, 30].
    expect(shadedFraction(segment(-10, 0, 40, 0), two)).toBeCloseTo(20 / 50, 9);
  });

  it("respects a courtyard hole", () => {
    // 40 m square with a 20 m courtyard, 4 m tall: shadows 4 m long, to the north.
    // Footprint covers x, y in [-20, 20] except the courtyard [-10, 10]^2, and the
    // courtyard's south edge casts a shadow over y in [-10, -6] inside it.
    const ring = rectangle(-20, -20, 20, 20, 4, [[-10, -10, 10, 10]]);
    const yard = createShadowIndex([ring], southSun, { reference: REF });
    // Along y = 0 (courtyard is lit there) from x = -30 to x = 30: shadow in [-20, -10] and [10, 20].
    expect(shadedFraction(segment(-30, 0, 30, 0), yard)).toBeCloseTo(20 / 60, 9);
    // Along y = -8: shadowed by the south wall's inner edge sweep across the courtyard too.
    expect(shadedFraction(segment(-30, -8, 30, -8), yard)).toBeCloseTo(40 / 60, 9);
    // Along y = 8, the courtyard is lit between x = -10 and 10.
    expect(shadedFraction(segment(-10, 8, 10, 8), yard)).toBe(0);
  });

  it("caps long shadows", () => {
    const low = createShadowIndex([cube], sun(180, 0.01), { reference: REF });
    // With the cap the shadow reaches y = 5 + 2000.
    expect(shadedFraction(segment(0, 1900, 0, 2000), low)).toBeCloseTo(1, 9);
    expect(shadedFraction(segment(0, 2000, 0, 2100), low)).toBeCloseTo(5 / 100, 6);
    const shorter = createShadowIndex([cube], sun(180, 0.01), { reference: REF, maxShadowLengthM: 50 });
    expect(shadedFraction(segment(0, 40, 0, 100), shorter)).toBeCloseTo(15 / 60, 9);
    expect(DEFAULT_MAX_SHADOW_LENGTH_M).toBe(2000);
  });

  it("shades with the sun in the east to the west of a building", () => {
    const east = createShadowIndex([cube], sun(90, 45), { reference: REF });
    expect(shadedFraction(segment(-15, 0, -5, 0), east)).toBeCloseTo(1, 9);
    expect(shadedFraction(segment(5, 0, 15, 0), east)).toBe(0);
  });
});

describe("shadedFraction through polygon vertices", () => {
  it("does not miss crossings at a vertex of a rotated courtyard building", () => {
    const outer: Array<[number, number]> = [[0, -20], [20, 0], [0, 20], [-20, 0]];
    const hole: Array<[number, number]> = [[0, -8], [8, 0], [0, 8], [-8, 0]];
    const building = {
      rings: [outer, hole].map((ring) => ring.map(([x, y]) => projection.unproject(x, y))),
      heightM: 6,
    };
    const diagonalSun = sun(135, 45);
    const index = createShadowIndex([building], diagonalSun, { reference: REF });
    const [dx, dy] = shadowOffset(6, diagonalSun);
    // A line through the outer vertex (-20, 0) and the hole's shifted vertex (8 + dx, dy), extended by half.
    const [vx, vy] = [-20, 0];
    const [wx, wy] = [8 + dx, dy];
    const from: [number, number] = [vx - (wx - vx) * 0.5, vy - (wy - vy) * 0.5];
    const to: [number, number] = [wx + (wx - vx) * 0.5, wy + (wy - vy) * 0.5];
    // Point-sampled reference was 0.52175; without the tolerance this came out as 0.7717.
    expect(shadedFraction(segment(...from, ...to), index)).toBeCloseTo(0.52175, 2);
  });
});

describe("shadedFraction against point sampling", () => {
  it("matches the reference for non-rectangular shapes under diagonal suns", () => {
    const next = random(12345);
    const coordinate = () => (next() - 0.5) * 120;
    for (const shape of SHAPES) {
      for (const sunPosition of SUNS) {
        const index = createShadowIndex([toBuilding(shape)], sunPosition, { reference: REF });
        for (let k = 0; k < 15; k++) {
          const from: [number, number] = [coordinate(), coordinate()];
          const to: [number, number] = [coordinate(), coordinate()];
          const got = shadedFraction(segment(...from, ...to), index);
          const want = sampledShadedFraction(from, to, shape, sunPosition);
          // The reference samples 1000 points, so it is only good to a few thousandths.
          expect(Math.abs(got - want), `${shape.name} ${JSON.stringify(sunPosition)}`).toBeLessThan(0.005);
        }
      }
    }
  });
});

describe("shadedFraction with trees", () => {
  // A crown 3 m in radius from 2 to 8 m up; under a south sun at 45 degrees its shadow is centered
  // 5 m north of the trunk, and through its center it spans 3 m east and west, scaled to the 12-gon's area.
  const across = 3 * Math.sqrt((2 * Math.PI) / (12 * Math.sin((2 * Math.PI) / 12)));
  const treeAt = (x: number, y: number): Tree => {
    const [lng, lat] = projection.unproject(x, y);
    return { lng, lat, radiusM: 3, baseM: 2, topM: 8, evergreen: false };
  };
  const summer = new Date("2026-07-01T12:00:00-04:00");
  const winter = new Date("2026-12-15T12:00:00-05:00");
  const cube = rectangle(-5, -5, 5, 5, 10);

  it("counts a tree's shadow by the share of sun it blocks on the day", () => {
    const trees = [treeAt(0, 50)];
    const inLeaf = createShadowIndex([], southSun, { reference: REF, trees: { trees, date: summer } });
    const bare = createShadowIndex([], southSun, { reference: REF, trees: { trees, date: winter } });
    expect(shadedFraction(segment(-1, 55, 1, 55), inLeaf)).toBeCloseTo(0.95, 9);
    expect(shadedFraction(segment(-1, 55, 1, 55), bare)).toBeCloseTo(0.5, 9);
    // Two overlapping bare crowns let through half of half the sun.
    const two = createShadowIndex([], southSun, {
      reference: REF,
      trees: { trees: [...trees, ...trees], date: winter },
    });
    expect(shadedFraction(segment(-1, 55, 1, 55), two)).toBeCloseTo(0.75, 9);
  });

  it("adds tree shade to building shade along an edge without counting overlaps twice", () => {
    // Along y = 10: building shadow for x in [0, 5], sun, then the tree's shadow from 10 - across to 10.
    const index = createShadowIndex([cube], southSun, {
      reference: REF,
      trees: { trees: [treeAt(10, 5)], date: winter },
    });
    expect(shadedFraction(segment(0, 10, 10, 10), index)).toBeCloseTo((5 + across * 0.5) / 10, 9);
    // A tree whose shadow falls inside the building's adds nothing.
    const inside = createShadowIndex([cube], southSun, {
      reference: REF,
      trees: { trees: [treeAt(0, 0)], date: summer },
    });
    expect(shadedFraction(segment(-1, 5, 1, 5), inside)).toBeCloseTo(1, 9);
  });

  it("counts a stretch under a sidewalk shed as shaded, whatever the sun does", () => {
    // A shed band south of the cube, x in [-5, 5], y in [-10, -5], where a south sun leaves no shadow.
    const corners: Array<[number, number]> = [[-5, -10], [5, -10], [5, -5], [-5, -5]];
    const band = [corners.map(([x, y]) => projection.unproject(x, y))];
    const index = createShadowIndex([cube], southSun, { reference: REF, sheds: [band] });
    // Along y = -8 from x = -5 to 15: under the shed for 10 of 20 m.
    expect(shadedFraction(segment(-5, -8, 15, -8), index)).toBeCloseTo(0.5, 9);
    // The building's own shadow still counts, and the shed doesn't reach past its band.
    expect(shadedFraction(segment(-3, 8, 3, 12), index)).toBeCloseTo(1, 9);
    expect(shadedFraction(segment(10, 0, 30, 0), index)).toBe(0);
    // Without the shed, that stretch is in the sun.
    const bare = createShadowIndex([cube], southSun, { reference: REF });
    expect(shadedFraction(segment(-5, -8, 15, -8), bare)).toBe(0);
  });
});
