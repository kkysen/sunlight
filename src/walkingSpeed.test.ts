import { describe, expect, it } from "vitest";
import { WALK_SPEED_MPS } from "./route";
import { parseWalked, speedLearner, speedOf, type Fix, type Walked } from "./walkingSpeed";

const NOTHING: Walked = { meters: 0, seconds: 0 };

/** Heads north at `mps`, with a fix every `everyS` seconds. */
function walk(mps: number, seconds: number, { everyS = 2, onFoot = null, ...fix }: Partial<Fix> & { everyS?: number; onFoot?: boolean | null } = {}): number {
  const learn = speedLearner(NOTHING, () => onFoot);
  let walked = NOTHING;
  for (let t = 0; t <= seconds; t += everyS) {
    walked = learn({ lng: -75, lat: 40 + (mps * t) / 111_195, accuracyM: 8, speedMps: null, timeMs: t * 1000, ...fix }) ?? walked;
  }
  return speedOf(walked);
}

describe("speedLearner", () => {
  it("moves from the usual speed to the visitor's", () => {
    expect(walk(1.7, 0)).toBe(WALK_SPEED_MPS);
    expect(walk(1.7, 300)).toBeCloseTo((WALK_SPEED_MPS + 1.7) / 2, 2);
    expect(walk(1.7, 7200)).toBeGreaterThan(1.68);
    expect(walk(0.9, 7200)).toBeLessThan(0.92);
  });

  it("ignores standing, rides, vague fixes, and gaps", () => {
    expect(walk(0.1, 600)).toBe(WALK_SPEED_MPS);
    expect(walk(0.7, 600)).toBe(WALK_SPEED_MPS);
    expect(walk(1.7, 600, { speedMps: 0 })).toBe(WALK_SPEED_MPS);
    expect(walk(6, 600)).toBe(WALK_SPEED_MPS);
    expect(walk(1.7, 600, { speedMps: 5 })).toBe(WALK_SPEED_MPS);
    expect(walk(1.7, 600, { accuracyM: 60 })).toBe(WALK_SPEED_MPS);
    expect(walk(1.7, 600, { everyS: 20 })).toBe(WALK_SPEED_MPS);
  });

  it("goes by the steps where they're known", () => {
    expect(walk(1.7, 7200, { onFoot: true })).toBeGreaterThan(1.68);
    expect(walk(1.7, 7200, { onFoot: false })).toBe(WALK_SPEED_MPS);
  });

  it("follows a change of speed after a long time at another", () => {
    const learn = speedLearner({ meters: 7200, seconds: 7200 }, () => true);
    let walked: Walked = NOTHING;
    for (let t = 0; t <= 7200; t += 5) {
      walked = learn({ lng: -75, lat: 40 + (1.6 * t) / 111_195, accuracyM: 5, speedMps: 1.6, timeMs: t * 1000 }) ?? walked;
    }
    expect(walked.seconds).toBeLessThanOrEqual(7200);
    expect(speedOf(walked)).toBeGreaterThan(1.3);
  });
});

describe("parseWalked", () => {
  it("reads what was saved, and nothing else", () => {
    expect(parseWalked("[780,600]")).toEqual({ meters: 780, seconds: 600 });
    for (const text of [null, "", "{}", "[1]", "[9000,600]", "[0,600]", "[780,null]", "[13000,10000]"]) {
      expect(parseWalked(text)).toBeNull();
    }
  });
});
