import { describe, it } from "vitest";
import { readLocal } from "./localTiles";
import { mergedShadow } from "./shadow";
import { buildingsReaching, parseManifest, tilesReaching, type Bounds } from "./tileSource";
import { decodeTile, gridToLat, gridToLng, TILE_UNITS, type DecodedTile } from "./tiles";

/** Meters per CSS pixel at zoom 15 and 40.7 degrees north (MapLibre's 512 px tiles). */
const M_PER_PX_Z15 = (40_075_016.686 * Math.cos((40.7 * Math.PI) / 180)) / (512 * 2 ** 15);

const MAX_SHADOW_M = 1000;

/** A phone-sized (390 by 844 CSS px) view at `zoom` around a point. */
function phoneView(lng: number, lat: number, zoom: number): Bounds {
  const scale = M_PER_PX_Z15 / 2 ** (zoom - 15);
  const halfW = (390 / 2) * scale;
  const halfH = (844 / 2) * scale;
  const dLng = halfW / (111_195 * Math.cos((lat * Math.PI) / 180));
  const dLat = halfH / 111_195;
  return { west: lng - dLng, south: lat - dLat, east: lng + dLng, north: lat + dLat };
}

describe("tile shadow performance", () => {
  it("times decoding and merging real tiles (informational, skipped without local tiles)",
    async (context) => {
      const manifestBytes = await readLocal("manifest.json");
      if (manifestBytes === null) {
        context.skip();
        return;
      }
      const manifest = parseManifest(JSON.parse(new TextDecoder().decode(manifestBytes)));
      // The tile with the most buildings (small houses in Queens), and Midtown's towers.
      const densest = manifest.tiles.reduce((a, b) => (b.buildings > a.buildings ? b : a));
      const places: Array<[name: string, lng: number, lat: number]> = [
        [
          `densest tile 15/${densest.x}/${densest.y} (${densest.buildings} buildings)`,
          gridToLng((densest.x + 0.5) * TILE_UNITS),
          gridToLat((densest.y + 0.5) * TILE_UNITS),
        ],
        ["Midtown", -73.9855, 40.758],
      ];

      const cache = new Map<string, DecodedTile>();
      let decodeMs = 0;
      let decodeBytes = 0;
      const load = async (x: number, y: number): Promise<DecodedTile | null> => {
        const key = `${x}/${y}`;
        const hit = cache.get(key);
        if (hit !== undefined) {
          return hit;
        }
        const bytes = await readLocal(`15/${x}/${y}.bin`);
        if (bytes === null) {
          return null;
        }
        const start = performance.now();
        const tile = decodeTile(bytes);
        decodeMs += performance.now() - start;
        decodeBytes += bytes.length;
        cache.set(key, tile);
        return tile;
      };

      const runs = [[15, 30], [15, 10], [16, 30], [16, 10], [17, 10]] as const;
      for (const [name, lng, lat] of places) {
        for (const [zoom, altitudeDeg] of runs) {
          const view = phoneView(lng, lat, zoom);
          const sun = { azimuthDeg: 200, altitudeDeg };
          const tiles: DecodedTile[] = [];
          for (const entry of tilesReaching(manifest, view, sun, MAX_SHADOW_M)) {
            const tile = await load(entry.x, entry.y);
            if (tile !== null) {
              tiles.push(tile);
            }
          }
          let start = performance.now();
          const buildings = buildingsReaching(tiles, view, sun, MAX_SHADOW_M);
          const filterMs = performance.now() - start;
          start = performance.now();
          const merged = mergedShadow(buildings, sun, { maxShadowLengthM: MAX_SHADOW_M });
          const mergeMs = performance.now() - start;
          const polygons = merged.allShade ? 0 : merged.polygons.length;
          console.log(
            `${name}, z${zoom}, altitude ${altitudeDeg}: ${tiles.length} tiles, `
            + `${buildings.length} buildings, filter ${filterMs.toFixed(1)} ms, `
            + `mergedShadow ${mergeMs.toFixed(0)} ms, ${polygons} polygons`,
          );
        }
      }
      console.log(
        `decoded ${cache.size} tiles, ${(decodeBytes / 1e6).toFixed(2)} MB, in ${decodeMs.toFixed(0)} ms`,
      );
    }, 120_000);
});
