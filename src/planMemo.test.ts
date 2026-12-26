import { describe, expect, it } from "vitest";
import { walkGroundFor } from "./ground";
import { readLocal, readLocalData } from "./localTiles";
import { findRoute, routeBounds } from "./route";
import { edgeArea, emptyMemo, loadPlanTerrain, planRoute, walkArea, type RoutePlan, type RoutePlanRequest } from "./routePlanner";
import { usableEdges } from "./streetCover";
import { sunPosition } from "./sun";
import { loadTerrainData, TerrainField } from "./terrainTiles";
import { loadBuildingData, type Fetch } from "./tileSource";
import { loadTreeData } from "./treeTiles";
import { gridToLat, gridToLng, TILE_UNITS } from "./tiles";
import { addEndpoints, loadWalkData, snapToGraph, walkGraphForArea } from "./walkGraph";
import { WALK_FLAGS } from "./walkTiles";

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

const BRIDGE: Pick<RoutePlanRequest, "from" | "to"> = { from: [-73.99845919, 40.70736741], to: [-73.99349744, 40.70342050] };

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
      // Beside the Brooklyn Bridge, whose far end is outside what the last of these plans needs, after two that need more.
      { ...BRIDGE, detour: 0.5, departureMs: Date.parse("2026-12-21T09:00:00-05:00") },
      { ...BRIDGE, detour: 0.5, departureMs: Date.parse("2026-12-21T15:30:00-05:00") },
      { ...BRIDGE, detour: 0.1, departureMs: Date.parse("2026-12-21T15:30:00-05:00") },
      {},
      // A faster walk gets to streets that the earlier shadows left out.
      { speedMps: 1.6 },
      { speedMps: 1.6, mode: "sun" },
    ] satisfies Array<Partial<RoutePlanRequest>>) {
      const request = { ...base, ...change };
      const kept = await planRoute(walk, buildings, request, never, trees, null, null, terrain, memo);
      const fresh = await planRoute(walk, buildings, request, never, trees, null, null, terrain);
      expect(fresh?.type).toBe("route");
      expect(untimed(kept), JSON.stringify(change)).toEqual(untimed(fresh));
    }
  }, 60_000);

  it("knows the ground of every bridge a walk can use, though its end is far off (skipped without local tiles)", async (context) => {
    if (await readLocal("manifest.json") === null || await readLocalData("walk", "manifest.json") === null || await readLocalData("terrain", "manifest.json") === null) {
      context.skip();
      return;
    }
    const walk = await loadWalkData("", from((path) => readLocalData("walk", path)));
    const buildings = await loadBuildingData("", from(readLocal));
    const terrain = await loadTerrainData("", from((path) => readLocalData("terrain", path)));
    // By the Queensboro Bridge.
    const ends: [[number, number], [number, number]] = [[-73.95913939, 40.75876329], [-73.95608900, 40.75743990]];
    const { graph } = await walkGraphForArea(walk, walkArea(...ends));
    const [start, end] = ends.map((point) => snapToGraph(graph, ...point));
    if (start == null || end == null) {
      throw new Error("no walkable way there");
    }
    const added = addEndpoints(graph, start, end);
    const shortest = findRoute(graph, added.start, added.end, "sun", 0, () => 0);
    const { edges } = usableEdges(graph, routeBounds(graph, added.start, added.end, (shortest?.lengthM ?? 0) * 1.1));
    const area = edgeArea(graph, edges) ?? walkArea(...ends);
    const sun = sunPosition(new Date("2026-12-21T09:00:00-05:00"), ends[0][1], ends[0][0]);
    const plan = await loadPlanTerrain(terrain, buildings, null, area, [sun], { graph, edges });
    const ground = walkGroundFor(graph, plan?.field ?? new TerrainField([]));
    const bridges = edges.filter((edge) => ((graph.edgeFlags[edge] ?? 0) & WALK_FLAGS.bridge) !== 0);
    expect(bridges.length).toBeGreaterThan(0);
    for (const edge of bridges) {
      expect(ground.profile(edge).heightM[0], `edge ${edge}`).not.toBeNaN();
    }
  });

  it("keeps the ground of a tile that fails to load again (skipped without local tiles)", async (context) => {
    if (await readLocal("manifest.json") === null || await readLocalData("terrain", "manifest.json") === null) {
      context.skip();
      return;
    }
    const buildings = await loadBuildingData("", from(readLocal));
    const terrain = await loadTerrainData("", from((path) => readLocalData("terrain", path)));
    // Across three tiles by Morningside Park, the last with the lowest ground.
    const area = {
      west: gridToLng(9651.5 * TILE_UNITS), east: gridToLng(9653.5 * TILE_UNITS),
      north: gridToLat(12308.2 * TILE_UNITS), south: gridToLat(12308.8 * TILE_UNITS),
    };
    const first = await loadPlanTerrain(terrain, buildings, null, area, []);
    const offline = await loadTerrainData("", from((path) => path === "15/9653/12308.bin" ? Promise.resolve(null) : readLocalData("terrain", path)));
    const alone = await loadPlanTerrain(offline, buildings, null, area, []);
    const again = await loadPlanTerrain(offline, buildings, null, area, [], null, first?.field ?? null);
    expect(alone?.reach.floorM).toBeGreaterThan(first?.reach.floorM ?? NaN);
    expect(again?.reach.floorM).toBe(first?.reach.floorM);
  });
});
