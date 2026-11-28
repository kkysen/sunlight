import { describe, expect, it } from "vitest";
import type { Building } from "./buildings";
import { mergedShadow } from "./shadow";
import { createShadowIndex, shadedFraction, type Segment } from "./shadowIndex";
import { projection, rectangle, REF } from "./testBuildings";

/** Small deterministic PRNG (mulberry32) so runs are comparable. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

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
    const merged = mergedShadow(buildings, sun, { reference: REF });
    const mergeMs = performance.now() - start;

    console.log(
      `[perf] index of 5000 buildings: ${indexMs.toFixed(0)} ms; ` +
        `shadedFraction x 10000: ${queryMs.toFixed(0)} ms (mean shaded ${(shaded / segments.length).toFixed(3)}); ` +
        `mergedShadow of 5000 buildings: ${mergeMs.toFixed(0)} ms`,
    );
    expect(shaded / segments.length).toBeGreaterThan(0);
    expect(merged.allShade).toBe(false);
  });
});
