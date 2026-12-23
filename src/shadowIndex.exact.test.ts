import { describe, expect, it } from "vitest";
import type { Building } from "./buildings";
import type { MetricPoint } from "./projection";
import type { FootprintCache } from "./shadow";
import { createShadowIndex, shadedFraction, shadedFractionBetween, type Blocker, type Segment, type ShadowIndex } from "./shadowIndex";
import { previousShadedFraction } from "./shadowIndexPrevious";
import { random, SHAPES, SUNS, toBuilding } from "./shadowReference";
import { projection, rectangle, REF } from "./testBuildings";
import type { Tree } from "./treeTiles";

/** A segment between two points given in local meters. */
function segment([x0, y0]: MetricPoint, [x1, y1]: MetricPoint): Segment {
  return { from: projection.unproject(x0, y0), to: projection.unproject(x1, y1) };
}

/** The local-meter points of an index's shadow pieces: their vertices, edge midpoints, and points just off them. */
function piecePoints(index: ShadowIndex): MetricPoint[] {
  const pieces = [...index.shadows.flatMap((shadow) => shadow.pieces), ...index.treeShadows.map((shadow) => shadow.piece)];
  const points: MetricPoint[] = [];
  for (const piece of pieces) {
    for (const ring of piece.rings) {
      ring.forEach((point, i) => {
        const next = ring[(i + 1) % ring.length] ?? point;
        points.push(point, [(point[0] + next[0]) / 2, (point[1] + next[1]) / 2], [point[0] + 1e-4, point[1] - 1e-4]);
      });
    }
  }
  return points;
}

/** Expect the sped-up `shadedFraction` to match the previous one to the bit on every segment. */
function expectSame(index: ShadowIndex, segments: ReadonlyArray<[MetricPoint, MetricPoint]>, name: string): void {
  for (const [a, b] of segments) {
    const s = segment(a, b);
    const got = shadedFraction(s, index);
    const want = previousShadedFraction(s, index);
    if (!Object.is(got, want)) {
      expect(got, `${name}: ${JSON.stringify([a, b])}`).toBe(want);
    }
  }
}

/** Segments between pairs of the points, and from each point to itself. */
function segmentsBetween(points: readonly MetricPoint[], next: () => number, count: number): Array<[MetricPoint, MetricPoint]> {
  const pick = (): MetricPoint => points[Math.floor(next() * points.length)] ?? [0, 0];
  const segments: Array<[MetricPoint, MetricPoint]> = [];
  for (let k = 0; k < count; k++) {
    const a = pick();
    segments.push([a, pick()], [a, a]);
  }
  return segments;
}

const treeAt = ([x, y]: MetricPoint, evergreen: boolean): Tree => {
  const [lng, lat] = projection.unproject(x, y);
  return { lng, lat, radiusM: 3, baseM: 2, topM: 8, evergreen };
};

describe("shadedFraction matches its previous implementation to the bit", () => {
  const summer = new Date("2026-07-01T12:00:00-04:00");
  const winter = new Date("2026-12-15T12:00:00-05:00");
  // Partly in leaf, so evergreen and deciduous trees block shares whose products depend on their order.
  const spring = new Date("2026-04-23T12:00:00-04:00");

  it("on segments through vertices, along edges, and touching pieces of buildings' shadows", () => {
    const next = random(271828);
    for (const shape of SHAPES) {
      for (const sun of SUNS) {
        const index = createShadowIndex([toBuilding(shape)], sun, { reference: REF });
        const points = piecePoints(index);
        // Vertex to vertex runs along edges (collinear) and across pieces;
        // vertex to edge midpoint touches a piece at a point.
        expectSame(index, segmentsBetween(points, next, 200), `${shape.name} ${JSON.stringify(sun)}`);
        const coordinate = (): number => (next() - 0.5) * 120;
        expectSame(
          index,
          Array.from({ length: 100 }, (): [MetricPoint, MetricPoint] => [[coordinate(), coordinate()], [coordinate(), coordinate()]]),
          `${shape.name} random`,
        );
      }
    }
  });

  it("on segments along the shared walls of touching buildings", () => {
    // Two boxes sharing a wall, and one sharing only a corner.
    const buildings: Building[] = [rectangle(0, 0, 10, 10, 20), rectangle(10, 0, 20, 10, 30), rectangle(20, 10, 30, 20, 10)];
    const next = random(314159);
    for (const sun of SUNS) {
      const index = createShadowIndex(buildings, sun, { reference: REF });
      const walls: Array<[MetricPoint, MetricPoint]> = [
        [[10, -5], [10, 15]], [[10, 0], [10, 10]], [[0, 10], [30, 10]], [[20, 10], [20, 10]], [[10, 10], [10, 10]],
        [[-5, 5], [35, 5]], [[20, 10], [30, 20]], [[0, 0], [30, 20]],
      ];
      expectSame(index, walls, `walls ${JSON.stringify(sun)}`);
      expectSame(index, segmentsBetween(piecePoints(index), next, 300), `touching ${JSON.stringify(sun)}`);
    }
  });

  it("on segments under many overlapping trees and buildings", () => {
    const next = random(161803);
    // A row of trees close enough that their shadows overlap, more than 64 stretches along the row,
    // and clusters of three trees at nearly one spot, few enough that the light through them isn't all but 0,
    // so its product depends on the order of their shares.
    const trees: Tree[] = [
      ...Array.from({ length: 80 }, (_, i) => treeAt([i * 2, 0], i % 3 === 0)),
      ...Array.from({ length: 39 }, (_, i) => treeAt([50 + Math.floor(i / 3) * 9 + (i % 3) * 0.37, 30], i % 3 === 0)),
    ];
    const buildings = [rectangle(20, -20, 30, -10, 15), rectangle(60, 20, 70, 25, 40)];
    for (const date of [summer, winter, spring]) {
      for (const sun of SUNS) {
        const index = createShadowIndex(buildings, sun, { reference: REF, trees: { trees, date } });
        expectSame(index, [[[-10, 5], [170, 5]], [[-10, 0], [170, 0]], [[50, 30], [50, 30]], [[40, 20], [60, 40]], [[40, 35], [170, 35]]], "rows");
        expectSame(index, segmentsBetween(piecePoints(index), next, 300), `trees ${JSON.stringify(sun)}`);
        const coordinate = (): number => (next() - 0.3) * 200;
        expectSame(
          index,
          Array.from({ length: 200 }, (): [MetricPoint, MetricPoint] => [[coordinate(), coordinate() / 4], [coordinate(), coordinate() / 4]]),
          `trees random ${JSON.stringify(sun)}`,
        );
      }
    }
  });

  it("with only trees, only buildings, and the sun down", () => {
    const trees = [treeAt([0, 0], false), treeAt([3, 1], true)];
    const cube = rectangle(-5, -5, 5, 5, 10);
    const next = random(57721);
    for (const sun of [...SUNS, { azimuthDeg: 180, altitudeDeg: -5 }]) {
      for (const options of [
        { reference: REF, trees: { trees, date: summer } },
        { reference: REF },
      ]) {
        const index = createShadowIndex(options.trees === undefined ? [cube] : [], sun, options);
        expectSame(index, segmentsBetween(piecePoints(index).concat([[0, 0], [20, 20]]), next, 200), "sparse");
      }
    }
  });

  it("whatever blocker is tried first", () => {
    const next = random(1123);
    const buildings = SHAPES.map((shape, i) => toBuilding({
      ...shape,
      rings: shape.rings.map((ring) => ring.map(([x, y]): MetricPoint => [x + (i % 4) * 25, y + Math.floor(i / 4) * 25])),
    }));
    const trees = Array.from({ length: 30 }, (_, i) => treeAt([i * 4, 10], i % 2 === 0));
    // The same footprints under every sun, as in a route, so a blocker carries over from one to the next.
    const footprints: FootprintCache = new Map();
    const blocker: Blocker = { footprint: null };
    let whole = 0;
    for (const sun of SUNS) {
      const index = createShadowIndex(buildings, sun, { reference: REF, footprints, trees: { trees, date: winter } });
      const coordinate = (): number => (next() - 0.2) * 150;
      for (let k = 0; k < 400; k++) {
        const a: MetricPoint = [coordinate(), coordinate()];
        const b: MetricPoint = k % 9 === 0 ? a : [a[0] + (next() - 0.5) * 20, a[1] + (next() - 0.5) * 20];
        const got = shadedFractionBetween(a, b, index, NaN, NaN, blocker);
        expect(got).toBe(shadedFractionBetween(a, b, index));
        whole += got === 1 ? 1 : 0;
      }
    }
    expect(whole).toBeGreaterThan(100);
    expect(blocker.footprint).not.toBeNull();
  });
});
