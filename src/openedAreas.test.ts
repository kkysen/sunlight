import { describe, expect, it } from "vitest";
import type { ClosedArea } from "./closedAreas";
import { insideDetector, parseOpened } from "./openedAreas";
import type { Fix } from "./walkingSpeed";

const area = (): ClosedArea => ({ inside: [], paths: [], joins: [], through: null, bounds: { west: 0, south: 0, east: 0, north: 0 } });
const [HERE, THERE] = [area(), area()];

/** Whether a visitor counts as inside `HERE` at the last of these fixes, each at a second. */
function isInside(fixes: Array<[second: number, area: ClosedArea | null, fix?: Partial<Fix>]>): boolean {
  const detect = insideDetector();
  let found: ClosedArea | null = null;
  for (const [second, at, fix] of fixes) {
    found = detect({ lng: 0, lat: 0, accuracyM: 8, speedMps: null, timeMs: second * 1000, ...fix }, at);
  }
  return found === HERE;
}

describe("insideDetector", () => {
  it("takes several fixes over a while", () => {
    expect(isInside([[0, HERE], [10, HERE], [20, HERE]])).toBe(true);
    expect(isInside([[0, HERE], [30, HERE]])).toBe(false);
    expect(isInside([[0, HERE], [5, HERE], [10, HERE]])).toBe(false);
    expect(isInside([[0, HERE], [20, HERE], [20, HERE]])).toBe(false);
  });

  it("starts over after a fix elsewhere, a ride, or a gap, but not after a vague one", () => {
    expect(isInside([[0, HERE], [10, null], [20, HERE], [30, HERE]])).toBe(false);
    expect(isInside([[0, THERE], [10, HERE], [20, HERE]])).toBe(false);
    expect(isInside([[0, HERE], [10, HERE, { speedMps: 6 }], [20, HERE], [30, HERE]])).toBe(false);
    // Not every device measures the speed.
    expect(isInside([[0, HERE], [10, HERE, { lat: 0.0009 }], [20, HERE, { lat: 0.0018 }]])).toBe(false);
    expect(isInside([[0, HERE], [10, HERE, { lat: 0.0001 }], [20, HERE, { lat: 0.0002 }]])).toBe(true);
    expect(isInside([[0, HERE], [10, HERE], [90, HERE]])).toBe(false);
    expect(isInside([[0, HERE], [10, HERE], [15, null, { accuracyM: 60 }], [20, HERE]])).toBe(true);
    expect(isInside([[0, HERE], [10, HERE], [20, HERE, { accuracyM: 60 }]])).toBe(false);
  });
});

describe("parseOpened", () => {
  it("reads what was saved, and leaves out what it can't", () => {
    expect(parseOpened('{"opened":[[-77.03,38.89]],"closed":[]}')).toEqual({ opened: [[-77.03, 38.89]], closed: [] });
    for (const text of [null, "{", "[]", '{"opened":[["a",1],[1]],"closed":3}']) {
      expect(parseOpened(text)).toEqual({ opened: [], closed: [] });
    }
  });
});
