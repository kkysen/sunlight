/** A point in local meters: x east, y north, relative to a projection's reference point. */
export type MetricPoint = [x: number, y: number];

/** Mean Earth radius in meters (IUGG). */
export const EARTH_RADIUS_M = 6_371_008.8;
const METERS_PER_DEGREE = (EARTH_RADIUS_M * Math.PI) / 180;

/**
 * Equirectangular projection around a reference point.
 * Accurate to well under a percent within a few kilometers of the reference,
 * which is all the walking-scale shadow math needs.
 */
export interface LocalProjection {
  readonly refLng: number;
  readonly refLat: number;
  /** Longitude and latitude in degrees to local meters. */
  project(lng: number, lat: number): MetricPoint;
  /** Local meters back to `[lng, lat]` in degrees. */
  unproject(x: number, y: number): [lng: number, lat: number];
}

/** Build a projection whose origin (0, 0) is at the given longitude and latitude. */
export function createProjection(refLng: number, refLat: number): LocalProjection {
  const metersPerDegreeLng = METERS_PER_DEGREE * Math.cos((refLat * Math.PI) / 180);
  return {
    refLng,
    refLat,
    project: (lng, lat) => [
      (lng - refLng) * metersPerDegreeLng,
      (lat - refLat) * METERS_PER_DEGREE,
    ],
    unproject: (x, y) => [refLng + x / metersPerDegreeLng, refLat + y / METERS_PER_DEGREE],
  };
}
