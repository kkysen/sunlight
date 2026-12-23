import { describe, expect, it } from "vitest";
import { readLocal, readLocalData } from "./localTiles";
import { emptyMemo, planRoute, type RoutePlan, type RoutePlanRequest } from "./routePlanner";
import { loadTerrainData } from "./terrainTiles";
import { loadBuildingData, type Fetch } from "./tileSource";
import { loadTreeData } from "./treeTiles";
import { loadWalkData } from "./walkGraph";

/** Reads a kind's local tiles. */
function from(read: (path: string) => Promise<Uint8Array | null>): Fetch {
  return async (url) => {
    const bytes = await read(url.replace(/\?.*$/, ""));
    return bytes === null ? new Response(null, { status: 404 }) : new Response(Uint8Array.from(bytes));
  };
}

/** A plan without how long it took. */
function untimed(plan: RoutePlan | null): unknown {
  return plan?.type === "route" ? { ...plan, loadMs: 0, routeMs: 0 } : plan;
}

describe("planRoute's memo", () => {
  it("gives the same plans as planning afresh, whatever changes between them (skipped without local tiles)", async (context) => {
    for (const manifest of [readLocal("manifest.json"), ...["walk", "trees", "terrain"].map((kind) => readLocalData(kind, "manifest.json"))]) {
      if (await manifest === null) {
        context.skip();
        return;
      }
    }
    const walk = await loadWalkData("", from((path) => readLocalData("walk", path)));
    const buildings = await loadBuildingData("", from(readLocal));
    const trees = await loadTreeData("", from((path) => readLocalData("trees", path)));
    const terrain = await loadTerrainData("", from((path) => readLocalData("terrain", path)));
    const base: RoutePlanRequest = {
      from: [-73.9590, 40.8075],
      to: [-73.9535, 40.8015],
      mode: "sun",
      detour: 0.3,
      departureMs: Date.parse("2026-10-15T16:00:00-04:00"),
    };
    const memo = emptyMemo();
    const never = (): Promise<boolean> => Promise.resolve(false);
    for (const change of [
      {},
      { mode: "shade" },
      { detour: 0.1 },
      { departureMs: base.departureMs - 3_600_000 },
      { windowMs: 3_600_000 },
      { windowMs: 3_600_000, mode: "shade" },
      { from: [-73.9720, 40.8010], to: [-73.9640, 40.8080] },
      {},
    ] satisfies Array<Partial<RoutePlanRequest>>) {
      const request = { ...base, ...change };
      const kept = await planRoute(walk, buildings, request, never, trees, null, null, terrain, memo);
      const fresh = await planRoute(walk, buildings, request, never, trees, null, null, terrain);
      expect(fresh?.type).toBe("route");
      expect(untimed(kept), JSON.stringify(change)).toEqual(untimed(fresh));
    }
  }, 60_000);
});
