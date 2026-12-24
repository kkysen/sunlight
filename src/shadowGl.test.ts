import { describe, expect, it } from "vitest";
import { panOffset, texturePadding } from "./shadowGl";

/** A 640 by 384 screen at double density, with a perspective divisor of 512. */
function view(x = 0, y = 0) {
  const width = 1280;
  const height = 768;
  const w = 512;
  return {
    width, height, zoom: 14,
    matrix: new Float32Array([
      0.8, 0, 0, 0,
      0, 1.3, 0, 0,
      0, 0, 1, 0,
      x * 2 * w / width, y * 2 * w / height, 0, w,
    ]),
  };
}

describe("shadow texture", () => {
  it("reduces the extra margin at the viewport or texture limit", () => {
    expect(texturePadding(1280, 4096)).toBe(128);
    expect(texturePadding(4055, 4096)).toBe(20);
    expect(texturePadding(4096, 4096)).toBe(0);
  });

  it("samples the original texture at the opposite shift, in device pixels", () => {
    const original = view(-15, 6);
    expect(panOffset(original, original, 128, 76, false)).toEqual([128, 76]);
    expect(panOffset(original, view(-2.5, -27), 128, 76, true)).toEqual([115.5, 109]);
    expect(panOffset(original, view(-140, 6), 125, 76, true)).toEqual([250, 76]);
  });

  it("redraws at rest and outside the margin", () => {
    expect(panOffset(view(), view(0.5), 128, 76, false)).toBeNull();
    expect(panOffset(view(), view(129), 128, 76, true)).toBeNull();
    expect(panOffset(view(), view(0, -77), 128, 76, true)).toBeNull();
  });

  it("redraws for a resize, a zoom across the roof threshold, a rotation, or perspective", () => {
    expect(panOffset(view(), { ...view(), width: 1279 }, 128, 76, true)).toBeNull();
    expect(panOffset(view(), { ...view(), zoom: 13.999999999 }, 128, 76, true)).toBeNull();
    const rotated = view();
    rotated.matrix[1] = 0.5;
    expect(panOffset(view(), rotated, 128, 76, true)).toBeNull();
    const pitched = view();
    pitched.matrix[7] = 0.1;
    expect(panOffset(pitched, pitched, 128, 76, true)).toBeNull();
  });
});
