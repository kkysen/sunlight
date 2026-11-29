import { describe, it } from "vitest";
import { readLocal } from "./localTiles";
import type { Fetch } from "./tileSource";
import { mergedTreeShadows } from "./treeShadow";
import { loadTreeData, treesForArea } from "./treeTiles";

/** Serve `trees/...` from the local tree tiles, `.scratch/trees/tiles/`, next to `.scratch/buildings/tiles/`. */
const localFetch: Fetch = async (url) => {
  const path = url.replace(/\?.*$/, "").slice("trees/".length);
  const bytes = await readLocal(`../../trees/tiles/${path}`);
  return bytes === null ? new Response(null, { status: 404 }) : new Response(Uint8Array.from(bytes));
};

/** A phone-sized (390 by 844 CSS px) view at `zoom`, padded 10% like the shadow layer's. */
function phoneView(lng: number, lat: number, zoom: number): { west: number; south: number; east: number; north: number } {
  const mPerPx = (40_075_016.686 * Math.cos((lat * Math.PI) / 180)) / (512 * 2 ** zoom);
  const dLng = ((390 / 2) * 1.2 * mPerPx) / (111_195 * Math.cos((lat * Math.PI) / 180));
  const dLat = ((844 / 2) * 1.2 * mPerPx) / 111_195;
  return { west: lng - dLng, south: lat - dLat, east: lng + dLng, north: lat + dLat };
}

describe("tree shadow performance", () => {
  it("times loading and merging tree shadows for a view (informational, skipped without local tiles)",
    async (context) => {
      if (await readLocal("../../trees/tiles/manifest.json") === null) {
        context.skip();
        return;
      }
      const data = await loadTreeData("trees/", localFetch);
      const places: Array<[string, number, number]> = [
        ["Park Slope", -73.977, 40.672],
        ["Midtown", -73.9855, 40.758],
        ["Flushing", -73.81, 40.757],
      ];
      const summer = new Date("2026-07-01T13:00:00-04:00");
      const winter = new Date("2026-12-15T12:00:00-05:00");
      for (const [name, lng, lat] of places) {
        for (const [zoom, altitudeDeg] of [[15, 60], [15, 25], [16, 25], [15, 10]] as const) {
          const sun = { azimuthDeg: 200, altitudeDeg };
          const view = phoneView(lng, lat, zoom);
          let start = performance.now();
          const found = await treesForArea(data, view, sun, 1000);
          const loadMs = performance.now() - start;
          for (const [season, date] of [["summer", summer], ["winter", winter]] as const) {
            start = performance.now();
            const merged = mergedTreeShadows(found.trees, sun, date, { maxShadowLengthM: 1000 });
            const mergeMs = performance.now() - start;
            console.log(
              `${name}, z${zoom}, altitude ${altitudeDeg}, ${season}: ${found.trees.length} trees, `
              + `load ${loadMs.toFixed(0)} ms, merge ${mergeMs.toFixed(0)} ms, `
              + `opacities ${merged.map((m) => m.opacity.toFixed(2)).join("/")}`,
            );
          }
        }
      }
    }, 120_000);
});
