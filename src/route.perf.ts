import { describe, expect, it } from "vitest";
import { loadDeckSource, type DeckSource } from "./decks";
import { readLocal } from "./localTiles";
import { emptyTimings, planRoute, type PlanTimings, type RoutePlan, type RoutePlanRequest } from "./routePlanner";
import { loadShedData, type ShedData } from "./sheds";
import { loadTerrainData, type TerrainData } from "./terrainTiles";
import { loadBuildingData, ROUTE_TILE_CACHE_CAPACITY, type Fetch } from "./tileSource";
import { loadTreeData, type TreeData } from "./treeTiles";
import { loadWalkData } from "./walkGraph";

/**
 * Serve `buildings/...` from the local building tiles, and `walk/...`, `trees/...`, `terrain/...`, and `sheds/...`
 * from the local walking, tree, and terrain tiles and shed bands
 * (`.scratch/walk/tiles/`, `.scratch/trees/tiles/`, `.scratch/terrain/tiles/`, and `.scratch/sheds/out/`,
 * next to `.scratch/buildings/tiles/`), ignoring `?v=`.
 */
const localFetch: Fetch = async (url) => {
  const path = url.replace(/\?.*$/, "");
  const bytes = path.startsWith("walk/")
    ? await readLocal(`../../walk/tiles/${path.slice("walk/".length)}`)
    : path.startsWith("terrain/")
    ? await readLocal(`../../terrain/tiles/${path.slice("terrain/".length)}`)
    : path.startsWith("trees/")
    ? await readLocal(`../../trees/tiles/${path.slice("trees/".length)}`)
    : path.startsWith("decks/")
    ? await readLocal(`../../decks/tiles/${path.slice("decks/".length)}`)
    : path.startsWith("sheds/")
    ? await readLocal(`../../sheds/out/${path.slice("sheds/".length)}`)
    : await readLocal(path.slice("buildings/".length));
  return bytes === null ? new Response(null, { status: 404 }) : new Response(Uint8Array.from(bytes));
};

const never = (): Promise<boolean> => Promise.resolve(false);

const HOUR_MS = 60 * 60 * 1000;

/** One line of where a plan's time went. */
function phases(t: PlanTimings): string {
  const ms = (value: number): string => value.toFixed(0);
  return `graph ${ms(t.graphMs)}, shortest ${ms(t.shortestMs)}, `
    + (t.terrainTiles > 0 ? `terrain ${ms(t.terrainMs)} for ${String(t.terrainTiles)} tiles, ` : "")
    + `buildings ${ms(t.buildingsMs)} and shadows ${ms(t.shadowsMs)} for ${String(t.indexes)} indexes, `
    + `edge shade ${ms(t.shade.ms)} for ${String(t.shade.computed)}`
    + (t.shade.profiles > 0 ? ` (of which ground profiles ${ms(t.shade.profileMs)} for ${String(t.shade.profiles)})` : "")
    + `, search ${ms(t.searchMs)}`;
}

describe("route performance", () => {
  it("times a 2 km and a 5 km Midtown walk, one departure and a 2-hour window, at 1 pm and 6 pm in June, "
    + "and a 2 km walk across Morningside Park on Oct 15 at 4 pm, on flat ground and on the terrain, "
    + "with tree and shed shade when their data is there (informational, skipped without local tiles)",
    async (context) => {
      if (await readLocal("manifest.json") === null || await readLocal("../../walk/tiles/manifest.json") === null) {
        context.skip();
        return;
      }
      let walk = await loadWalkData("walk/", localFetch);
      let buildings = await loadBuildingData("buildings/", localFetch, ROUTE_TILE_CACHE_CAPACITY);
      const loadTrees = (): Promise<TreeData | null> => loadTreeData("trees/", localFetch, ROUTE_TILE_CACHE_CAPACITY).catch(() => null);
      let trees = await loadTrees();
      console.log(trees === null ? "without trees" : "with trees");
      const sheds: ShedData | null = await loadShedData("sheds/", localFetch).catch(() => null);
      console.log(sheds === null ? "without sheds" : `with ${String(sheds.polygons.length)} shed bands`);
      const decks: DeckSource | null = await loadDeckSource("decks/", localFetch).catch(() => null);
      console.log(decks === null ? "without decks" : "with decks");
      const loadTerrain = (): Promise<TerrainData | null> =>
        loadTerrainData("terrain/", localFetch, ROUTE_TILE_CACHE_CAPACITY).catch(() => null);
      let terrain = await loadTerrain();
      console.log(terrain === null ? "without terrain" : "with terrain");
      /** The terrain the runs use: none, for the flat timings, then the terrain. */
      let ground: TerrainData | null = null;
      const time = async (name: string, request: RoutePlanRequest): Promise<RoutePlan | null> => {
        const timings = emptyTimings();
        const start = performance.now();
        const plan = await planRoute(walk, buildings, request, never, trees, sheds, timings, ground, undefined, decks);
        const ms = performance.now() - start;
        const detail = plan?.type === "route"
          ? `${plan.lengthM.toFixed(0)} m, ${(100 * plan.targetM / plan.lengthM).toFixed(0)}% in target`
          : String(plan?.type);
        console.log(`${name}: ${ms.toFixed(0)} ms (${detail}; ${phases(timings)})`);
        if (plan?.type === "route" && plan.window !== undefined) {
          console.log(plan.window.departures
            .map((d) => `${new Date(d.departureMs).toISOString().slice(11, 16)}Z ${(100 * d.targetFraction).toFixed(0)}%`)
            .join(", "));
        }
        return plan;
      };
      // Grand Central to Columbus Circle (about 2 km), and Washington Square to Columbus Circle (about 5 km).
      const walks: Array<{ name: string; from: [number, number]; to: [number, number] }> = [
        { name: "2 km", from: [-73.9772, 40.7527], to: [-73.9819, 40.7681] },
        { name: "5 km", from: [-73.9973, 40.7308], to: [-73.9819, 40.7681] },
      ];
      // A high sun, and a low one.
      const departures = [
        { name: "1 pm", departureMs: Date.parse("2026-06-15T13:00:00-04:00") },
        { name: "6 pm", departureMs: Date.parse("2026-06-15T18:00:00-04:00") },
      ];
      const base: RoutePlanRequest = {
        from: [-73.9772, 40.7527],
        to: [-73.9819, 40.7681],
        mode: "sun",
        detour: 0.3,
        departureMs: Date.parse("2026-06-15T13:00:00-04:00"),
      };
      // Amsterdam Ave and 116th St to Frederick Douglass Blvd and 112th St, down Morningside Park's cliff.
      const hilly: RoutePlanRequest = {
        // The intersections' nodes in OpenStreetMap (about 640 m apart in a straight line).
        from: [-73.96106, 40.80683],
        to: [-73.95724, 40.80186],
        mode: "sun",
        detour: 0.3,
        departureMs: Date.parse("2026-10-15T16:00:00-04:00"),
      };
      for (const withTerrain of terrain === null ? [false] : [false, true]) {
        ground = withTerrain ? terrain : null;
        console.log(withTerrain ? "on the terrain" : "on flat ground");
        // The first run also reads and decodes the tiles.
        await time("2 km, 1 pm, single departure, cold tiles", base);
        for (const { name, from, to } of walks) {
          for (const { name: at, departureMs } of departures) {
            const single: RoutePlanRequest = { from, to, mode: "sun", detour: 0.3, departureMs };
            // Warm the tiles this walk needs, since a longer walk can push out an earlier one's.
            await planRoute(walk, buildings, { ...single, windowMs: 2 * HOUR_MS }, never, trees, sheds, null, ground, undefined, decks);
            await time(`${name}, ${at}, single departure`, single);
            for (const mode of ["sun", "shade"] as const) {
              const plan = await time(`${name}, ${at}, 2-hour window, ${mode}`, { ...single, mode, windowMs: 2 * HOUR_MS });
              expect(plan?.type).toBe("route");
            }
          }
        }
        await planRoute(walk, buildings, { ...hilly, windowMs: 2 * HOUR_MS }, never, trees, sheds, null, ground, undefined, decks);
        await time("Morningside 2 km, Oct 15 4 pm, single departure", hilly);
        await time("Morningside 2 km, Oct 15 4 pm, 2-hour window, sun", { ...hilly, windowMs: 2 * HOUR_MS });
        walk = await loadWalkData("walk/", localFetch);
        buildings = await loadBuildingData("buildings/", localFetch, ROUTE_TILE_CACHE_CAPACITY);
        trees = await loadTrees();
        terrain = await loadTerrain();
        ground = withTerrain ? terrain : null;
        await time("2 km, 1 pm, 2-hour window, sun, cold tiles", { ...base, windowMs: 2 * HOUR_MS });
      }
    }, 600_000);
});
