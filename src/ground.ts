import type { TerrainField } from "./terrainTiles";
import { type DecodedTile } from "./tiles";
import { type DecodedTreeTile } from "./treeTiles";
import { latToGrid, lngToGrid } from "./walkGraph";

/**
 * Ground heights, in meters above NAVD88, under buildings, trees, and walks.
 * Each is `NaN` where the terrain isn't loaded, which every consumer treats as flat ground (today's behavior).
 * Nothing in shadows or routing uses these yet.
 */

/** Per terrain field, per building tile, the bases already computed. */
const buildingBaseCache = new WeakMap<TerrainField, WeakMap<DecodedTile, Float32Array>>();
const treeBaseCache = new WeakMap<TerrainField, WeakMap<DecodedTreeTile, Float32Array>>();

/**
 * The ground under each building of a tile: the mean of the terrain at the vertices of its outer ring
 * (each polygon of a multi-polygon building is its own building in a decoded tile, so it gets its own base),
 * `NaN` when any of them is outside the loaded terrain (or the building has no vertices).
 * Computed once per tile and terrain, then cached.
 */
export function buildingBases(tile: DecodedTile, terrain: TerrainField): Float32Array {
  const cached = cacheFor(buildingBaseCache, terrain).get(tile);
  if (cached !== undefined) {
    return cached;
  }
  const bases = new Float32Array(tile.count);
  for (let i = 0; i < tile.count; i++) {
    const ring = tile.ringStarts[i] ?? 0;
    const start = tile.pointStarts[ring] ?? 0;
    const end = tile.pointStarts[ring + 1] ?? 0;
    let sum = 0;
    for (let p = start; p < end; p++) {
      sum += terrain.groundAt(lngToGrid(tile.coords[2 * p] ?? 0), latToGrid(tile.coords[2 * p + 1] ?? 0));
    }
    bases[i] = end > start ? sum / (end - start) : NaN;
  }
  cacheFor(buildingBaseCache, terrain).set(tile, bases);
  return bases;
}

/** The terrain at each tree's trunk, `NaN` outside the loaded terrain; cached per tile and terrain. */
export function treeBases(tile: DecodedTreeTile, terrain: TerrainField): Float32Array {
  const cached = cacheFor(treeBaseCache, terrain).get(tile);
  if (cached !== undefined) {
    return cached;
  }
  const bases = new Float32Array(tile.trees.length);
  tile.trees.forEach((tree, i) => {
    bases[i] = terrain.groundAt(lngToGrid(tree.lng), latToGrid(tree.lat));
  });
  cacheFor(treeBaseCache, terrain).set(tile, bases);
  return bases;
}

function cacheFor<K extends object>(
  caches: WeakMap<TerrainField, WeakMap<K, Float32Array>>,
  terrain: TerrainField,
): WeakMap<K, Float32Array> {
  let cache = caches.get(terrain);
  if (cache === undefined) {
    cache = new WeakMap();
    caches.set(terrain, cache);
  }
  return cache;
}
