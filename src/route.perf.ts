import { describe, expect, it } from "vitest";
import { readLocal } from "./localTiles";
import { emptyTimings, planRoute, type PlanTimings, type RoutePlan, type RoutePlanRequest } from "./routePlanner";
import { loadShedData, type ShedData } from "./sheds";
import { loadBuildingData, ROUTE_TILE_CACHE_CAPACITY, type Fetch } from "./tileSource";
import { loadTreeData, type TreeData } from "./treeTiles";
import { loadWalkData } from "./walkGraph";

/**
 * Serve `buildings/...` from the local building tiles, and `walk/...`, `trees/...`, and `sheds/...`
 * from the local walking and tree tiles and shed bands
 * (`.scratch/walk/tiles/`, `.scratch/trees/tiles/`, and `.scratch/sheds/out/`,
 * next to `.scratch/buildings/tiles/`), ignoring `?v=`.
 */
const localFetch: Fetch = async (url) => {
  const path = url.replace(/\?.*$/, "");
  const bytes = path.startsWith("walk/")
    ? await readLocal(`../../walk/tiles/${path.slice("walk/".length)}`)
    : path.startsWith("trees/")
    ? await readLocal(`../../trees/tiles/${path.slice("trees/".length)}`)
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
    + `buildings ${ms(t.buildingsMs)} and shadows ${ms(t.shadowsMs)} for ${String(t.indexes)} indexes, `
    + `edge shade ${ms(t.shade.ms)} for ${String(t.shade.computed)}, search ${ms(t.searchMs)}`;
}

describe("route performance", () => {
  it("times a 2 km and a 5 km Midtown walk, one departure and a 2-hour window, at 1 pm and 6 pm in June, "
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
      const time = async (name: string, request: RoutePlanRequest): Promise<RoutePlan | null> => {
        const timings = emptyTimings();
        const start = performance.now();
        const plan = await planRoute(walk, buildings, request, never, trees, sheds, timings);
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
      // The first run also reads and decodes the tiles.
      await time("2 km, 1 pm, single departure, cold tiles", base);
      for (const { name, from, to } of walks) {
        for (const { name: at, departureMs } of departures) {
          const single: RoutePlanRequest = { from, to, mode: "sun", detour: 0.3, departureMs };
          // Warm the tiles this walk needs, since a longer walk can push out an earlier one's.
          await planRoute(walk, buildings, { ...single, windowMs: 2 * HOUR_MS }, never, trees, sheds);
          await time(`${name}, ${at}, single departure`, single);
          for (const mode of ["sun", "shade"] as const) {
            const plan = await time(`${name}, ${at}, 2-hour window, ${mode}`, { ...single, mode, windowMs: 2 * HOUR_MS });
            expect(plan?.type).toBe("route");
          }
        }
      }
      walk = await loadWalkData("walk/", localFetch);
      buildings = await loadBuildingData("buildings/", localFetch, ROUTE_TILE_CACHE_CAPACITY);
      trees = await loadTrees();
      await time("2 km, 1 pm, 2-hour window, sun, cold tiles", { ...base, windowMs: 2 * HOUR_MS });
    }, 600_000);
});
