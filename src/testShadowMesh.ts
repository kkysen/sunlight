import type { ShadowMesh } from "./shadowMesh";

/** The darkest shade of a mesh at a point, in meters from its reference point, as the graphics card keeps it; 0 in the sun. */
export function shadeAt({ positions, indices, ranges }: ShadowMesh, x: number, y: number): number {
  const at = (index: number): number => positions[index] ?? 0;
  /** Which side of the edge between vertices `p` and `q` the point is on. */
  const side = (p: number, q: number): number =>
    (at(2 * q) - at(2 * p)) * (y - at(2 * p + 1)) - (at(2 * q + 1) - at(2 * p + 1)) * (x - at(2 * p));
  let darkest = 0;
  for (const { shade, start, count, replaces } of ranges) {
    for (let i = start; (replaces || shade > darkest) && i < start + count; i += 3) {
      const [a = 0, b = 0, c = 0] = [indices[i], indices[i + 1], indices[i + 2]];
      const ab = side(a, b);
      const bc = side(b, c);
      const ca = side(c, a);
      if ((ab >= 0 && bc >= 0 && ca >= 0) || (ab <= 0 && bc <= 0 && ca <= 0)) {
        darkest = shade;
      }
    }
  }
  return darkest;
}
