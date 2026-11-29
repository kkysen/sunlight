import { describe, expect, it } from "vitest";
import { BARE_OPACITY, crownOpacity, LEAF_ON_OPACITY, leafCover } from "./leaves";

const at = (iso: string): Date => new Date(iso);

describe("leaf cover", () => {
  it("is bare in winter and full in summer", () => {
    expect(leafCover(at("2026-01-15T12:00:00-05:00"))).toBe(0);
    expect(leafCover(at("2026-04-10T12:00:00-04:00"))).toBe(0);
    expect(leafCover(at("2026-07-01T12:00:00-04:00"))).toBe(1);
    expect(leafCover(at("2026-10-10T12:00:00-04:00"))).toBe(1);
    expect(leafCover(at("2026-11-28T12:00:00-05:00"))).toBe(0);
  });

  it("ramps up through leaf-out and down through leaf-fall", () => {
    // Half way through April 15 to June 4, and October 15 to November 25.
    expect(leafCover(at("2026-05-10T12:00:00-04:00"))).toBeCloseTo(0.5, 1);
    expect(leafCover(at("2026-11-04T12:00:00-05:00"))).toBeCloseTo(0.5, 1);
    const days = Array.from({ length: 60 }, (_, i) => leafCover(new Date(Date.UTC(2026, 3, 10 + i, 17))));
    for (let i = 1; i < days.length; i++) {
      expect(days[i]).toBeGreaterThanOrEqual(days[i - 1] ?? 0);
    }
  });
});

describe("crown opacity", () => {
  it("drops to bare branches' share in winter for deciduous trees only", () => {
    const summer = at("2026-07-01T12:00:00-04:00");
    const winter = at("2026-12-15T12:00:00-05:00");
    expect(crownOpacity(false, summer)).toBe(LEAF_ON_OPACITY);
    expect(crownOpacity(false, winter)).toBe(BARE_OPACITY);
    expect(crownOpacity(true, winter)).toBe(LEAF_ON_OPACITY);
    expect(crownOpacity(false, at("2026-11-04T12:00:00-05:00"))).toBeCloseTo(0.72, 1);
  });
});
