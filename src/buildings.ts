/**
 * A building footprint extruded to a height.
 * Decoded tiles give `TileBuilding`s (`src/tiles.ts`), which read their rings and height from the tile's arrays.
 */
export interface Building {
  /**
   * Footprint rings as `[lng, lat]` pairs.
   * `rings[0]` is the outer ring; the rest are holes (courtyards).
   * A ring may repeat its first point at the end, as in GeoJSON.
   */
  rings: Array<Array<[lng: number, lat: number]>>;
  /** Height of the roof above the ground, in meters. */
  heightM: number;
}
