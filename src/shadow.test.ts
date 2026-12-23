import { union } from "polygon-clipping";
import { describe, expect, it, vi } from "vitest";
import type { Building } from "./buildings";
import { buildingShadow, buildingShadows, DEFAULT_MAX_SHADOW_LENGTH_M, makePiece, mergedShadow, safeUnion, shadowOffset, shadowOutlines, SweptShadow, twiceArea, widenFrameBox } from "./shadow";
import type { MultiPolygonCoordinates, PolygonClippingPolygon } from "./shadow";
import type { MetricPoint } from "./projection";
import type { SunPosition } from "./sun";
import { insideRings, pointInShadow, random, SHAPES, SUNS, toBuilding } from "./shadowReference";
import { createProjection } from "./projection";
import { projection, rectangle, REF } from "./testBuildings";

const sun = (azimuthDeg: number, altitudeDeg: number): SunPosition => ({ azimuthDeg, altitudeDeg });

/** Bounding box of lng/lat polygons, in local meters. */
function boundsM(polygons: MultiPolygonCoordinates): {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
} {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const polygon of polygons) {
    for (const ring of polygon) {
      for (const [lng, lat] of ring) {
        const [x, y] = projection.project(lng, lat);
        xs.push(x);
        ys.push(y);
      }
    }
  }
  return {
    minX: Math.min(...xs),
    minY: Math.min(...ys),
    maxX: Math.max(...xs),
    maxY: Math.max(...ys),
  };
}

/** Area of a lng/lat ring by the shoelace formula, in square meters. */
function ringAreaM2(ring: Array<[number, number]>): number {
  let sum = 0;
  for (let i = 0; i < ring.length; i++) {
    const [lng0, lat0] = ring[i] ?? [0, 0];
    const [lng1, lat1] = ring[(i + 1) % ring.length] ?? [0, 0];
    const [x0, y0] = projection.project(lng0, lat0);
    const [x1, y1] = projection.project(lng1, lat1);
    sum += x0 * y1 - x1 * y0;
  }
  return Math.abs(sum) / 2;
}

function totalAreaM2(polygons: MultiPolygonCoordinates): number {
  return polygons.reduce((total, polygon) => {
    const [outer, ...holes] = polygon;
    return total + ringAreaM2(outer ?? []) - holes.reduce((sum, ring) => sum + ringAreaM2(ring), 0);
  }, 0);
}

function merged(
  buildings: Building[],
  s: SunPosition,
  maxShadowLengthM?: number,
): MultiPolygonCoordinates {
  const result = mergedShadow(buildings, s, { reference: REF, maxShadowLengthM });
  if (result.allShade) {
    throw new Error("expected shadow polygons");
  }
  return result.polygons;
}

describe("shadowOffset", () => {
  it("is height / tan(altitude) long", () => {
    const [x, y] = shadowOffset(10, sun(180, 45));
    expect(x).toBeCloseTo(0, 9);
    expect(y).toBeCloseTo(10, 9);
  });

  it("points away from the sun for each compass direction", () => {
    const expectOffset = (azimuthDeg: number, x: number, y: number): void => {
      const [offsetX, offsetY] = shadowOffset(10, sun(azimuthDeg, 45));
      expect(offsetX).toBeCloseTo(x, 9);
      expect(offsetY).toBeCloseTo(y, 9);
    };
    expectOffset(0, 0, -10);
    expectOffset(90, -10, 0);
    expectOffset(180, 0, 10);
    expectOffset(270, 10, 0);
  });

  it("shortens as the sun climbs", () => {
    const [, low] = shadowOffset(10, sun(180, 20));
    const [, high] = shadowOffset(10, sun(180, 70));
    expect(low).toBeGreaterThan(high);
  });

  it("caps the length", () => {
    const [, y] = shadowOffset(100, sun(180, 0.01));
    expect(y).toBe(DEFAULT_MAX_SHADOW_LENGTH_M);
    const [, custom] = shadowOffset(100, sun(180, 0.01), 300);
    expect(custom).toBeCloseTo(300, 9);
  });
});

describe("mergedShadow", () => {
  const cube = rectangle(-5, -5, 5, 5, 10);

  it("casts a 10 m cube's shadow 10 m north with the sun due south at 45 degrees", () => {
    const polygons = merged([cube], sun(180, 45));
    const bounds = boundsM(polygons);
    expect(bounds.minY).toBeCloseTo(-5, 3);
    expect(bounds.maxY).toBeCloseTo(15, 3);
    expect(bounds.minX).toBeCloseTo(-5, 3);
    expect(bounds.maxX).toBeCloseTo(5, 3);
    expect(totalAreaM2(polygons)).toBeCloseTo(200, 2);
  });

  it("casts the shadow west when the sun is in the east", () => {
    const bounds = boundsM(merged([cube], sun(90, 45)));
    expect(bounds.minX).toBeCloseTo(-15, 3);
    expect(bounds.maxX).toBeCloseTo(5, 3);
    expect(bounds.minY).toBeCloseTo(-5, 3);
    expect(bounds.maxY).toBeCloseTo(5, 3);
  });

  it("casts the shadow south for a sun in the north and east for a sun in the west", () => {
    expect(boundsM(merged([cube], sun(0, 45))).minY).toBeCloseTo(-15, 3);
    expect(boundsM(merged([cube], sun(270, 45))).maxX).toBeCloseTo(15, 3);
  });

  it("handles a diagonal sun", () => {
    const bounds = boundsM(merged([cube], sun(225, 45)));
    expect(bounds.maxX).toBeCloseTo(5 + 10 * Math.SQRT1_2, 3);
    expect(bounds.maxY).toBeCloseTo(5 + 10 * Math.SQRT1_2, 3);
    expect(bounds.minX).toBeCloseTo(-5, 3);
    expect(bounds.minY).toBeCloseTo(-5, 3);
    // The 10 x 10 footprint swept by (7.07, 7.07): 100 + 10 * 7.07 + 10 * 7.07.
    expect(totalAreaM2(merged([cube], sun(225, 45)))).toBeCloseTo(100 + 20 * 10 * Math.SQRT1_2, 2);
  });

  it("reports everything in shade when the sun is at or below the horizon", () => {
    expect(mergedShadow([cube], sun(180, 0), { reference: REF })).toEqual({ allShade: true });
    expect(mergedShadow([cube], sun(180, -12), { reference: REF })).toEqual({ allShade: true });
  });

  it("caps long shadows", () => {
    const bounds = boundsM(merged([cube], sun(180, 0.01)));
    expect(bounds.maxY).toBeCloseTo(5 + DEFAULT_MAX_SHADOW_LENGTH_M, 0);
    const short = boundsM(merged([cube], sun(180, 0.01), 100));
    expect(short.maxY).toBeCloseTo(105, 3);
  });

  it("leaves just the footprint with the sun overhead or a zero-height building", () => {
    expect(totalAreaM2(merged([cube], sun(180, 90)))).toBeCloseTo(100, 2);
    expect(totalAreaM2(merged([rectangle(-5, -5, 5, 5, 0)], sun(180, 45)))).toBeCloseTo(100, 2);
  });

  it("does not double-count overlapping shadows of two buildings", () => {
    // Shadows span y in [-5, 15] and [-3, 17], both x in [-5, 5]: the union is y in [-5, 17].
    const second = rectangle(-5, -3, 5, 7, 10);
    expect(totalAreaM2(merged([cube, second], sun(180, 45)))).toBeCloseTo(10 * 22, 2);
  });

  it("merges many buildings", () => {
    const row = Array.from({ length: 450 }, (_, i) => rectangle(i * 12, 0, i * 12 + 10, 10, 10));
    // Each shadow is 10 wide and 20 deep (footprint plus 10 north), separated by 2 m gaps.
    expect(totalAreaM2(merged(row, sun(180, 45)))).toBeCloseTo(450 * 200, 0);
  });

  it("returns no polygons for no buildings", () => {
    expect(mergedShadow([], sun(180, 45))).toEqual({ allShade: false, polygons: [] });
  });

  it("keeps a courtyard that the shadow does not fully cover", () => {
    // 40 m square with a 20 m courtyard, 4 m tall, sun due south at 45 degrees: 4 m shadows
    // to the north. Footprint ring area is 1600 - 400 = 1200. The outer north wall adds
    // 40 x 4 = 160 beyond the footprint. Inside the courtyard, the south wall's inner edge
    // (y = -10) sweeps y in [-10, -6]: 20 x 4 = 80 of the courtyard. The courtyard's north
    // inner edge (y = 10) sweeps over footprint, already counted.
    expect(totalAreaM2(merged([rectangle(-20, -20, 20, 20, 4, [[-10, -10, 10, 10]])], sun(180, 45)))).toBeCloseTo(
      1200 + 160 + 80,
      2,
    );
  });
});

describe("buildingShadow", () => {
  it("returns null without a usable outer ring", () => {
    expect(buildingShadow({ rings: [], heightM: 10 }, projection, [0, 5])).toBeNull();
    expect(
      buildingShadow({ rings: [[[13.4, 52.5], [13.4001, 52.5]]], heightM: 10 }, projection, [0, 5]),
    ).toBeNull();
  });

  it("accepts rings with or without a repeated closing point", () => {
    const closed = rectangle(-5, -5, 5, 5, 10);
    const open: Building = { ...closed, rings: [(closed.rings[0] ?? []).slice(0, 4)] };
    expect(buildingShadow(open, projection, [3, 10])?.pieces).toHaveLength(5);
    expect(buildingShadow(closed, projection, [3, 10])?.pieces).toHaveLength(5);
  });

  it("boxes each wall as makePiece does, and shares each moved corner between its two walls", () => {
    for (const shape of SHAPES) {
      for (const sun of SUNS) {
        const shadow = buildingShadow(toBuilding(shape), projection, shadowOffset(shape.heightM, sun));
        const pieces = shadow?.pieces ?? [];
        for (const piece of pieces) {
          expect(piece).toStrictEqual(makePiece(piece.rings, piece.convex));
        }
        // With no wall parallel to the offset, wall i's moved start is wall i - 1's moved end.
        const walls = pieces.slice(1, 1 + (shape.rings[0]?.length ?? 0));
        walls.forEach((wall, i) => {
          const previous = walls[(i + walls.length - 1) % walls.length];
          expect(wall.rings[0]?.[3]).toBe(previous?.rings[0]?.[2]);
        });
      }
    }
  });

  it("skips edges parallel to the offset", () => {
    // Two of the four edges run north-south, parallel to a due-north offset.
    const shadow = buildingShadow(rectangle(-5, -5, 5, 5, 10), projection, [0, 10]);
    expect(shadow?.pieces).toHaveLength(1 + 2);
  });
});

describe("SweptShadow", () => {
  /** Buildings with holes, and offsets along their edges, besides the reference shapes and suns. */
  const cases: Array<[Building, MetricPoint]> = [
    ...SHAPES.flatMap((shape) => SUNS.map((sun): [Building, MetricPoint] => [toBuilding(shape), shadowOffset(shape.heightM, sun)])),
    ...([[0, 10], [10, 0], [3, 7], [-4, -9], [0, 0]] as MetricPoint[]).flatMap((offset): Array<[Building, MetricPoint]> => [
      [rectangle(-5, -5, 5, 5, 10), offset],
      [rectangle(-20, -20, 20, 20, 10, [[-5, -5, 5, 5], [8, 8, 12, 15]]), offset],
      // A hole reaching past the outer ring, as bad data can have.
      [rectangle(-20, -20, 20, 20, 10, [[10, 10, 30, 30]]), offset],
      [rectangle(-20, -20, 20, 20, 10, [[-30, -30, -10, -10]]), offset],
    ]),
  ];

  it("boxes itself, before sweeping, as its pieces box", () => {
    for (const [building, offset] of cases) {
      const shadow = buildingShadow(building, projection, offset);
      expect(shadow).toBeInstanceOf(SweptShadow);
      const box = shadow === null ? [] : [shadow.minX, shadow.minY, shadow.maxX, shadow.maxY];
      const pieces = shadow?.pieces ?? [];
      const expected = [
        Math.min(...pieces.map((piece) => piece.minX)),
        Math.min(...pieces.map((piece) => piece.minY)),
        Math.max(...pieces.map((piece) => piece.maxX)),
        Math.max(...pieces.map((piece) => piece.maxY)),
      ];
      box.forEach((value, i) => expect(value).toBe(expected[i]));
    }
  });

  it("boxes itself in a turned frame, before sweeping, as its pieces' outer rings box", () => {
    for (const [building, offset] of cases) {
      for (const angle of [0, 0.3, 1, 2.5, 4, 5.9]) {
        const [ux, uy] = [Math.sin(angle), Math.cos(angle)];
        const shadow = buildingShadow(building, projection, offset);
        if (!(shadow instanceof SweptShadow)) {
          throw new Error("expected a swept shadow");
        }
        const box = Float64Array.of(Infinity, Infinity, -Infinity, -Infinity);
        shadow.frameBox(ux, uy, box);
        const expected = Float64Array.of(Infinity, Infinity, -Infinity, -Infinity);
        for (const piece of shadow.pieces) {
          for (const [x, y] of piece.rings[0] ?? []) {
            widenFrameBox(expected, x, y, ux, uy);
          }
        }
        box.forEach((value, i) => expect(value).toBe(expected[i]));
      }
    }
  });

  it("sweeps its pieces once", () => {
    const shadow = buildingShadow(rectangle(-5, -5, 5, 5, 10), projection, [3, 7]);
    expect(shadow?.pieces).toBe(shadow?.pieces);
  });
});

describe("buildingShadows with a footprint cache", () => {
  it("casts the same shadows, projecting each footprint once per projection origin", () => {
    const buildings = [...SHAPES.map(toBuilding), rectangle(-20, -20, 20, 20, 10, [[-5, -5, 5, 5]])];
    const cache = new Map();
    const other = createProjection(projection.refLng + 0.001, projection.refLat);
    for (const p of [projection, other, projection]) {
      for (const sun of SUNS) {
        const cached = buildingShadows(buildings, p, sun, DEFAULT_MAX_SHADOW_LENGTH_M, cache) ?? [];
        const fresh = buildingShadows(buildings, p, sun) ?? [];
        expect(cached.map((shadow) => shadow.pieces)).toStrictEqual(fresh.map((shadow) => shadow.pieces));
        expect(cached.map((shadow) => [shadow.minX, shadow.minY, shadow.maxX, shadow.maxY]))
          .toStrictEqual(fresh.map((shadow) => [shadow.minX, shadow.minY, shadow.maxX, shadow.maxY]));
      }
    }
    expect(cache.size).toBe(2);
    const [first, second] = [SUNS[0], SUNS[1]];
    if (first !== undefined && second !== undefined) {
      const a = buildingShadows(buildings, projection, first, DEFAULT_MAX_SHADOW_LENGTH_M, cache) ?? [];
      const b = buildingShadows(buildings, projection, second, DEFAULT_MAX_SHADOW_LENGTH_M, cache) ?? [];
      a.forEach((shadow, i) => expect(shadow.pieces[0]).toBe(b[i]?.pieces[0]));
    }
  });
});

describe("mergedShadow against point sampling", () => {
  it("contains the points the reference puts in shadow, for non-rectangular shapes", () => {
    const next = random(777);
    for (const shape of SHAPES) {
      for (const sunPosition of SUNS) {
        const result = mergedShadow([toBuilding(shape)], sunPosition, { reference: REF });
        if (result.allShade) {
          throw new Error("the sun is up");
        }
        const metric = result.polygons.map((polygon) =>
          polygon.map((ring) => ring.map(([lng, lat]) => projection.project(lng, lat))),
        );
        const total = 1500;
        let mismatches = 0;
        for (let i = 0; i < total; i++) {
          const point: [number, number] = [(next() - 0.5) * 160, (next() - 0.5) * 160];
          const inMerged = metric.some((rings) => insideRings(point[0], point[1], rings));
          if (inMerged !== pointInShadow(point, shape, sunPosition)) {
            mismatches++;
          }
        }
        // Points within a hair of an edge may differ; anything beyond that is a real error.
        expect(mismatches, `${shape.name} ${JSON.stringify(sunPosition)}`).toBeLessThanOrEqual(2);
      }
    }
  });
});

describe("shadowOutlines", () => {
  it("draws a building with one run of walls away from the sun as one polygon, whichever way it winds", () => {
    for (const ring of [[[0, 0], [10, 0], [10, 10], [0, 10]], [[0, 10], [10, 10], [10, 0], [0, 0]]] satisfies MetricPoint[][]) {
      const outlines = shadowOutlines(makePiece([ring]), [3, 4], (a, b) => [[a[0] + 3, a[1] + 4], [b[0] + 3, b[1] + 4]]);
      expect(outlines).toHaveLength(1);
      expect(Math.abs(twiceArea(outlines[0]?.[0] ?? [])) / 2).toBeCloseTo(100 + 30 + 40, 9);
    }
  });
});

describe("mergedShadow with a clip", () => {
  it("draws the same shadows inside the box, and nothing outside", () => {
    const next = random(5);
    const buildings = SHAPES.map(toBuilding);
    const [west, south] = projection.unproject(-20, -35);
    const [east, north] = projection.unproject(45, 25);
    const inside = (x: number, y: number, polygons: MultiPolygonCoordinates): boolean =>
      polygons.some((polygon) => insideRings(x, y, polygon.map((ring) => ring.map(([lng, lat]) => projection.project(lng, lat)))));
    for (const sunPosition of SUNS) {
      for (const building of buildings) {
        const whole = merged([building], sunPosition);
        const cut = mergedShadow([building], sunPosition, { reference: REF, clip: { west, south, east, north } });
        const polygons = cut.allShade ? [] : cut.polygons;
        for (let i = 0; i < 300; i++) {
          const x = (next() - 0.5) * 160;
          const y = (next() - 0.5) * 160;
          const within = x > -20 && x < 45 && y > -35 && y < 25;
          expect(inside(x, y, polygons), `${x}, ${y}`).toBe(within && inside(x, y, whole));
        }
      }
    }
  });
});

describe("safeUnion", () => {
  const square = (x: number): PolygonClippingPolygon => [[[x, 0], [x + 1, 0], [x + 1, 1], [x, 1]]];

  it("unions the rest of a group when some of it fails", () => {
    const squares = [0, 0.5, 5, 10, 10.5].map(square);
    // Fails on any group with the first and last squares together.
    const failing: typeof union = (first, ...rest) => {
      const xs = [first, ...rest].flat(3);
      if (JSON.stringify(xs).includes("[0,0]") && JSON.stringify(xs).includes("[10.5,0]")) {
        throw new Error("Unable to complete output ring");
      }
      return union(first, ...rest);
    };
    expect(safeUnion(squares, failing)).toHaveLength(3);
    expect(safeUnion(squares)).toHaveLength(3);
  });

  it("leaves a polygon it can't union as it is", () => {
    const failing: typeof union = () => {
      throw new Error("Unable to find segment");
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(safeUnion([square(0), square(5)], failing)).toEqual([square(0), square(5)].map((polygon) => polygon.map((ring) => [...ring, ...ring.slice(0, 1)])));
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});
