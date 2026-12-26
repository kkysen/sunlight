import { describe, expect, it } from "vitest";
import { BoxGrid } from "./boxGrid";
import { random } from "./shadowReference";

/** The boxes that overlap or touch the query, in order, by testing every one. */
function touching(boxes: Float64Array, [minX, minY, maxX, maxY]: readonly [number, number, number, number]): number[] {
  const found: number[] = [];
  for (let i = 0; i < boxes.length / 4; i++) {
    const [x0 = NaN, y0 = NaN, x1 = NaN, y1 = NaN] = boxes.subarray(4 * i, 4 * i + 4);
    if (x0 <= maxX && y0 <= maxY && x1 >= minX && y1 >= minY) {
      found.push(i);
    }
  }
  return found;
}

describe("BoxGrid", () => {
  it("finds each box that touches a query once, in order", () => {
    const next = random(1729);
    let found = 0;
    for (const { count, sizeX, sizeY, spread } of [
      { count: 1, sizeX: 5, sizeY: 5, spread: 100 },
      { count: 1, sizeX: 0, sizeY: 0, spread: 0 },
      { count: 500, sizeX: 10, sizeY: 10, spread: 300 },
      // Long and thin, as under a low sun.
      { count: 500, sizeX: 600, sizeY: 8, spread: 800 },
      // A few far apart, and many in one place, more than are sorted by insertion.
      { count: 5, sizeX: 1, sizeY: 1, spread: 1e6 },
      { count: 200, sizeX: 50, sizeY: 50, spread: 20 },
    ]) {
      const boxes = new Float64Array(4 * count);
      for (let i = 0; i < boxes.length; i += 4) {
        const x = (next() - 0.5) * spread;
        const y = (next() - 0.5) * spread;
        // Some much larger than the rest.
        const scale = next() < 0.02 ? 20 : next() * 2;
        boxes.set([x, y, x + sizeX * scale, y + sizeY * scale], i);
      }
      const grid = new BoxGrid(boxes);
      for (let k = 0; k < 400; k++) {
        const i = 4 * Math.floor(next() * count);
        // Around a box, exactly at its corner, or anywhere, also outside the grid.
        const near = k % 3 !== 2;
        const x = near ? boxes[i + 2] ?? 0 : (next() - 0.5) * 2 * spread;
        const y = near ? boxes[i + 3] ?? 0 : (next() - 0.5) * 2 * spread;
        const query = k % 3 === 0
          ? [x, y, x, y] as const
          : [x - next() * 40, y - next() * 40, x + next() * 40, y + next() * 40] as const;
        const hits = Array.from({ length: grid.search(...query) }, (_, h) => grid.hits[h]);
        expect(hits).toEqual(touching(boxes, query));
        found += hits.length;
      }
    }
    expect(found).toBeGreaterThan(10_000);
  });
});
