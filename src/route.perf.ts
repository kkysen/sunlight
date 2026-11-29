import { describe, expect, it } from "vitest";
import { readLocal } from "./localTiles";
import { planRoute, type RoutePlan, type RoutePlanRequest } from "./routePlanner";
import { loadShedData, type ShedData } from "./sheds";
import { loadBuildingData, type Fetch } from "./tileSource";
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

describe("route performance", () => {
  it("times a 2 km Midtown walk, one departure and a 2-hour window, with tree and shed shade when their data is there "
    + "(informational, skipped without local tiles)",
    async (context) => {
      if (await readLocal("manifest.json") === null || await readLocal("../../walk/tiles/manifest.json") === null) {
        context.skip();
        return;
      }
      let walk = await loadWalkData("walk/", localFetch);
      let buildings = await loadBuildingData("buildings/", localFetch);
      const loadTrees = (): Promise<TreeData | null> => loadTreeData("trees/", localFetch).catch(() => null);
      let trees = await loadTrees();
      console.log(trees === null ? "without trees" : "with trees");
      const sheds: ShedData | null = await loadShedData("sheds/", localFetch).catch(() => null);
      console.log(sheds === null ? "without sheds" : `with ${String(sheds.polygons.length)} shed bands`);
      // Grand Central to Columbus Circle, leaving at 1 pm on a June day.
      const base: RoutePlanRequest = {
        from: [-73.9772, 40.7527],
        to: [-73.9819, 40.7681],
        mode: "sun",
        detour: 0.3,
        departureMs: Date.parse("2026-06-15T13:00:00-04:00"),
      };
      const window: RoutePlanRequest = { ...base, windowMs: 2 * 60 * 60 * 1000 };
      const time = async (name: string, request: RoutePlanRequest): Promise<RoutePlan | null> => {
        const start = performance.now();
        const plan = await planRoute(walk, buildings, request, never, trees, sheds);
        const ms = performance.now() - start;
        const detail = plan?.type === "route"
          ? `${plan.lengthM.toFixed(0)} m, ${(100 * plan.targetM / plan.lengthM).toFixed(0)}% in target, `
            + `load ${plan.loadMs.toFixed(0)} ms, route ${plan.routeMs.toFixed(0)} ms`
          : String(plan?.type);
        console.log(`${name}: ${ms.toFixed(0)} ms (${detail})`);
        if (plan?.type === "route" && plan.window !== undefined) {
          console.log(plan.window.departures
            .map((d) => `${new Date(d.departureMs).toISOString().slice(11, 16)}Z ${(100 * d.targetFraction).toFixed(0)}%`)
            .join(", "));
        }
        return plan;
      };
      // The first run also reads and decodes the tiles.
      await time("single departure, cold tiles", base);
      await time("single departure", base);
      for (const mode of ["sun", "shade"] as const) {
        const plan = await time(`2-hour window, ${mode}`, { ...window, mode });
        expect(plan?.type).toBe("route");
      }
      walk = await loadWalkData("walk/", localFetch);
      buildings = await loadBuildingData("buildings/", localFetch);
      trees = await loadTrees();
      await time("2-hour window, sun, cold tiles", window);
    }, 120_000);
});
