import { describe, expect, it } from "vitest";
import type { Building } from "./buildings";
import { mergedShadow } from "./shadow";
import { random } from "./shadowReference";
import { createShadowIndex, shadedFraction, type Segment } from "./shadowIndex";
import type { Ground, GridBox } from "./terrainTiles";
import { projection, rectangle, REF } from "./testBuildings";
import { gridToLat, gridToLng } from "./tiles";

/** A plane rising 2 m per 100 m to the east and 1 m per 100 m to the north, in local meters around `REF`. */
function slopeAt(x: number, y: number): number {
  return 20 + 0.02 * x + 0.01 * y;
}

const SLOPE: Ground = {
  groundAt: (X, Y) => slopeAt(...projection.project(gridToLng(X), gridToLat(Y))),
  rangeIn: (box: GridBox) => {
    const [x0, y1] = projection.project(gridToLng(box.minX), gridToLat(box.minY));
    const [x1, y0] = projection.project(gridToLng(box.maxX), gridToLat(box.maxY));
    return { minM: slopeAt(x0, y0), maxM: slopeAt(x1, y1) };
  },
  lowestIn: (box: GridBox) => slopeAt(...projection.project(gridToLng(box.minX), gridToLat(box.maxY))),
};

const AREA_M = 3000;

describe("shadow performance", () => {
  it("times 5,000 buildings and 10,000 segments (informational, never fails on time)", () => {
    const next = random(42);
    const buildings: Building[] = [];
    for (let i = 0; i < 5000; i++) {
      const x = (next() - 0.5) * AREA_M;
      const y = (next() - 0.5) * AREA_M;
      buildings.push(rectangle(x, y, x + 8 + next() * 30, y + 8 + next() * 30, 6 + next() * 30));
    }
    const segments: Segment[] = [];
    for (let i = 0; i < 10_000; i++) {
      const x = (next() - 0.5) * AREA_M;
      const y = (next() - 0.5) * AREA_M;
      const angle = next() * 2 * Math.PI;
      const length = 20 + next() * 80;
      segments.push({
        from: projection.unproject(x, y),
        to: projection.unproject(x + length * Math.cos(angle), y + length * Math.sin(angle)),
      });
    }
    const sun = { azimuthDeg: 200, altitudeDeg: 30 };

    let start = performance.now();
    const index = createShadowIndex(buildings, sun, { reference: REF });
    const indexMs = performance.now() - start;

    start = performance.now();
    let shaded = 0;
    for (const segment of segments) {
      shaded += shadedFraction(segment, index);
    }
    const queryMs = performance.now() - start;

    start = performance.now();
    const sloped = createShadowIndex(buildings, sun, { reference: REF, terrain: { ground: SLOPE, floorM: slopeAt(-AREA_M, -AREA_M) } });
    const slopedIndexMs = performance.now() - start;
    const heights = segments.map((segment) => [segment.from, segment.to].map(([lng, lat]) => slopeAt(...projection.project(lng, lat))));
    start = performance.now();
    let slopedShaded = 0;
    segments.forEach((segment, i) => {
      slopedShaded += shadedFraction(segment, sloped, heights[i]?.[0], heights[i]?.[1]);
    });
    const slopedQueryMs = performance.now() - start;

    start = performance.now();
    const merged = mergedShadow(buildings, sun, { reference: REF });
    const mergeMs = performance.now() - start;

    console.log(
      `[perf] index of 5000 buildings: ${indexMs.toFixed(0)} ms; ` +
        `shadedFraction x 10000: ${queryMs.toFixed(0)} ms (mean shaded ${(shaded / segments.length).toFixed(3)}); ` +
        `mergedShadow of 5000 buildings: ${mergeMs.toFixed(0)} ms`,
    );
    console.log(
      `[perf] on a slope: index of 5000 buildings: ${slopedIndexMs.toFixed(0)} ms; ` +
        `shadedFraction x 10000: ${slopedQueryMs.toFixed(0)} ms (mean shaded ${(slopedShaded / segments.length).toFixed(3)})`,
    );
    expect(shaded / segments.length).toBeGreaterThan(0);
    expect(merged.allShade).toBe(false);
  });
});
