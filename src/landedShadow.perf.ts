import { describe, it } from "vitest";
import { hillShadow, mergedLandedShadow } from "./landedShadow";
import { readLocalData } from "./localTiles";
import { createProjection } from "./projection";
import { loadPlanTerrain } from "./routePlanner";
import { mergedShadow } from "./shadow";
import { MAX_DRAWN_SHADOW_M } from "./shadowProtocol";
import { sunPosition } from "./sun";
import { TerrainShadow } from "./terrainShadow";
import { loadTerrainData } from "./terrainTiles";
import { buildingsForArea, loadBuildingData, type Bounds, type Fetch } from "./tileSource";
import { mergedTreeShadows } from "./treeShadow";
import { loadTreeData, treesForArea } from "./treeTiles";

const localFetch: Fetch = async (url) => {
  const [kind = "", ...path] = url.replace(/\?.*$/, "").split("/");
  const bytes = await readLocalData(kind, path.join("/"));
  return bytes === null ? new Response(null, { status: 404 }) : new Response(Uint8Array.from(bytes));
};

/** A phone-sized (390 by 844 CSS px) view at `zoom`, padded 10% like the shadow layer's. */
function phoneView(lng: number, lat: number, zoom: number): Bounds {
  const mPerPx = (40_075_016.686 * Math.cos((lat * Math.PI) / 180)) / (512 * 2 ** zoom);
  const dLng = ((390 / 2) * 1.2 * mPerPx) / (111_195 * Math.cos((lat * Math.PI) / 180));
  const dLat = ((844 / 2) * 1.2 * mPerPx) / 111_195;
  return { west: lng - dLng, south: lat - dLat, east: lng + dLng, north: lat + dLat };
}

/** The median of 5 runs, in ms, after one to warm up, with the last result. */
function timed<T>(run: () => T): { ms: number; result: T } {
  let result = run();
  const times: number[] = [];
  for (let i = 0; i < 5; i++) {
    const start = performance.now();
    result = run();
    times.push(performance.now() - start);
  }
  return { ms: times.sort((a, b) => a - b)[2] ?? 0, result };
}

function corners(polygons: ReadonlyArray<ReadonlyArray<ReadonlyArray<unknown>>>): number {
  return polygons.reduce((sum, polygon) => sum + polygon.reduce((all, ring) => all + ring.length, 0), 0);
}

describe("landed shadow performance", () => {
  it("times a map update on flat ground and on the terrain (informational, skipped without local tiles)", async (context) => {
    if (await readLocalData("buildings", "manifest.json") === null || await readLocalData("terrain", "manifest.json") === null) {
      context.skip();
      return;
    }
    const buildings = await loadBuildingData("buildings/", localFetch);
    const trees = await loadTreeData("trees/", localFetch);
    const terrain = await loadTerrainData("terrain/", localFetch);
    const places: Array<[string, number, number]> = [
      ["Morningside", -73.9585, 40.8065],
      ["Midtown", -73.9855, 40.758],
      ["Inwood", -73.9235, 40.868],
      ["Park Slope", -73.977, 40.672],
    ];
    const times = ["2026-07-01T13:00:00-04:00", "2026-10-15T17:00:00-04:00", "2026-10-15T17:50:00-04:00"];
    for (const [name, lng, lat] of places) {
      for (const time of times) {
        const date = new Date(time);
        const sun = sunPosition(date, lat, lng);
        const view = phoneView(lng, lat, 15);
        const options = { maxShadowLengthM: MAX_DRAWN_SHADOW_M };
        const flatFound = await buildingsForArea(buildings, view, sun, MAX_DRAWN_SHADOW_M);
        const flatTrees = await treesForArea(trees, view, sun, MAX_DRAWN_SHADOW_M);
        const loading = performance.now();
        const ground = await loadPlanTerrain(terrain, buildings, trees, view, [sun]);
        const loadMs = performance.now() - loading;
        if (ground === null) {
          throw new Error(`no terrain under ${name}`);
        }
        const found = await buildingsForArea(buildings, view, sun, MAX_DRAWN_SHADOW_M, ground.reach);
        const foundTrees = await treesForArea(trees, view, sun, MAX_DRAWN_SHADOW_M, ground.reach);
        const flat = timed(() => mergedShadow(flatFound.buildings, sun, options));
        const landed = timed(() => mergedLandedShadow(found.buildings, sun, ground.field, view, options));
        const projection = createProjection(lng, lat);
        const hills = timed(() => hillShadow(new TerrainShadow(ground.field, sun, MAX_DRAWN_SHADOW_M, projection), projection, view));
        const flatTree = timed(() => mergedTreeShadows(flatTrees.trees, sun, date, options));
        const landedTree = timed(() => mergedTreeShadows(foundTrees.trees, sun, date, options, ground.field));
        console.log(
          `${name}, sun ${sun.altitudeDeg.toFixed(1)}: buildings ${flatFound.buildings.length} -> ${found.buildings.length}, `
          + `${flat.ms.toFixed(0)} -> ${landed.ms.toFixed(0)} ms (hills ${hills.ms.toFixed(0)} ms, ${hills.result.length} patches, ${corners(hills.result)} corners), `
          + `corners ${flat.result.allShade ? 0 : corners(flat.result.polygons)} -> ${landed.result.allShade ? 0 : corners(landed.result.polygons)}; `
          + `trees ${flatTrees.trees.length} -> ${foundTrees.trees.length}, ${flatTree.ms.toFixed(0)} -> ${landedTree.ms.toFixed(0)} ms; `
          + `terrain ${ground.tiles} tiles in ${loadMs.toFixed(0)} ms`,
        );
      }
    }
  }, 600_000);
});
