import type { Building } from "./buildings";
import { createProjection } from "./projection";

/** Reference point used by the shadow tests. */
export const REF = { lng: 13.4, lat: 52.5 };
export const projection = createProjection(REF.lng, REF.lat);

type LngLat = [lng: number, lat: number];

/** An axis-aligned rectangle ring in local meters around `REF`, closed, as `[lng, lat]`. */
export function rectangleRing(minX: number, minY: number, maxX: number, maxY: number): LngLat[] {
  const corners: Array<[number, number]> = [
    [minX, minY],
    [maxX, minY],
    [maxX, maxY],
    [minX, maxY],
    [minX, minY],
  ];
  return corners.map(([x, y]) => projection.unproject(x, y));
}

/** An axis-aligned rectangle building given in local meters around `REF`, with optional holes. */
export function rectangle(
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
  heightM: number,
  holes: Array<[number, number, number, number]> = [],
): Building {
  return {
    rings: [
      rectangleRing(minX, minY, maxX, maxY),
      ...holes.map(([a, b, c, d]) => rectangleRing(a, b, c, d)),
    ],
    heightM,
  };
}
