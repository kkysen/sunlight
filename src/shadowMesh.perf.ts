import { describe, it } from "vitest";
import { hillShadow } from "./landedShadow";
import { readLocalData } from "./localTiles";
import { loadPlanTerrain } from "./routePlanner";
import { MAX_DRAWN_SHADOW_M } from "./shadowProtocol";
import { areaProjection, shadowMesh } from "./shadowMesh";
import { sunPosition } from "./sun";
import { TerrainShadow } from "./terrainShadow";
import { loadTerrainData } from "./terrainTiles";
import { buildingsForArea, loadBuildingData, type Bounds, type Fetch } from "./tileSource";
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

/** The median of 3 runs, in ms, after one to warm up, with the last result. */
function timed<T>(run: () => T): { ms: number; result: T } {
  let result = run();
  const times: number[] = [];
  for (let i = 0; i < 3; i++) {
    const start = performance.now();
    result = run();
    times.push(performance.now() - start);
  }
  return { ms: times.sort((a, b) => a - b)[1] ?? 0, result };
}

const PLACES = [["Morningside", -73.9583, 40.8065], ["Midtown", -73.984, 40.754], ["Park Slope", -73.978, 40.67]] as const;
const TIMES = ["2026-06-21T13:00:00-04:00", "2026-12-24T12:00:00-05:00", "2026-10-15T17:00:00-04:00"];

describe("shadow mesh performance", () => {
  it("times a map update's triangles at each zoom (informational, skipped without local tiles)", async (context) => {
    if (await readLocalData("buildings", "manifest.json") === null || await readLocalData("terrain", "manifest.json") === null
      || await readLocalData("trees", "manifest.json") === null) {
      context.skip();
      return;
    }
    for (const zoom of [15, 14, 13, 12]) {
      for (const [name, lng, lat] of PLACES) {
        for (const time of TIMES) {
          const buildings = await loadBuildingData("buildings/", localFetch);
          const trees = await loadTreeData("trees/", localFetch);
          const terrain = await loadTerrainData("terrain/", localFetch);
          const area = phoneView(lng, lat, zoom);
          const date = new Date(time);
          const sun = sunPosition(date, lat, lng);
          const loadStart = performance.now();
          const ground = await loadPlanTerrain(terrain, buildings, trees, area, [sun]);
          const found = await buildingsForArea(buildings, area, sun, MAX_DRAWN_SHADOW_M, ground?.reach);
          const foundTrees = await treesForArea(trees, area, sun, MAX_DRAWN_SHADOW_M, ground?.reach);
          const loadMs = performance.now() - loadStart;
          const scene = {
            buildings: found.buildings, trees: foundTrees.trees, sun, date, area, maxShadowLengthM: MAX_DRAWN_SHADOW_M,
          };
          const field = ground?.field ?? null;
          const landed = timed(() => shadowMesh({ ...scene, field }, 2 / 3));
          const flat = timed(() => shadowMesh({ ...scene, field: null }, 2 / 3));
          const flatBuildings = timed(() => shadowMesh({ ...scene, trees: [], field: null }, 2 / 3));
          const hills = timed(() => (field === null ? [] : hillShadow(
            new TerrainShadow(field, sun, MAX_DRAWN_SHADOW_M, areaProjection(area)), areaProjection(area), area)));
          console.log(
            `z${zoom} ${name}, sun ${sun.altitudeDeg.toFixed(0)}: ${found.buildings.length} buildings, ${foundTrees.trees.length} trees, `
            + `load ${loadMs.toFixed(0)} ms; on terrain ${landed.ms.toFixed(0)} ms (hills ${hills.ms.toFixed(0)}), `
            + `flat ${flat.ms.toFixed(0)} ms, flat buildings ${flatBuildings.ms.toFixed(0)} ms; `
            + `${(landed.result.indices.length / 3e3).toFixed(0)}k triangles, `
            + `${((landed.result.positions.byteLength + landed.result.indices.byteLength) / 1e6).toFixed(1)} MB; `
            + `flat buildings ${(flatBuildings.result.indices.length / 3e3).toFixed(0)}k`,
          );
        }
      }
    }
  }, 1_200_000);
});
