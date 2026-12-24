import { describe, expect, it } from "vitest";
import type { Building } from "./buildings";
import { buildingShadow, buildingShadows, DEFAULT_MAX_SHADOW_LENGTH_M, makePiece, shadowOffset, SweptShadow, widenFrameBox } from "./shadow";
import type { MetricPoint } from "./projection";
import type { SunPosition } from "./sun";
import { SHAPES, SUNS, toBuilding } from "./shadowReference";
import { createProjection } from "./projection";
import { projection, rectangle } from "./testBuildings";

const sun = (azimuthDeg: number, altitudeDeg: number): SunPosition => ({ azimuthDeg, altitudeDeg });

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
