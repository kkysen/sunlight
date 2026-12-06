import { describe, it } from "vitest";
import { buildingBases, WalkGround } from "./ground";
import { readLocal, readLocalData } from "./localTiles";
import { decodeTerrainTile, TerrainField, type DecodedTerrainTile } from "./terrainTiles";
import type { Bounds } from "./tileSource";
import { decodeTile, type DecodedTile } from "./tiles";
import { buildWalkGraph, tileRange } from "./walkGraph";
import { decodeWalkTile, type WalkTile } from "./walkTiles";

/** The budget for the bases of one dense building tile (design: 3 ms). */
const BASES_BUDGET_MS = 3;

function median(values: number[]): number {
  return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? NaN;
}

describe("ground height performance", () => {
  it("times the bases of the densest Midtown building tile (informational, skipped without local tiles)", async (context) => {
    const terrainTiles: DecodedTerrainTile[] = [];
    let densest: DecodedTile | null = null;
    for (let x = 9649; x <= 9654; x++) {
      for (let y = 12303; y <= 12312; y++) {
        const terrain = await readLocalData("terrain", `15/${x}/${y}.bin`);
        const buildings = await readLocal(`15/${x}/${y}.bin`);
        if (terrain !== null) {
          terrainTiles.push(decodeTerrainTile(terrain));
        }
        if (buildings !== null) {
          const tile = decodeTile(buildings);
          if (densest === null || tile.count > densest.count) {
            densest = tile;
          }
        }
      }
    }
    if (densest === null || terrainTiles.length === 0) {
      context.skip();
      return;
    }
    const times: number[] = [];
    for (let i = 0; i < 40; i++) {
      // A new field each time, so the cache never answers.
      const field = new TerrainField(terrainTiles);
      const start = performance.now();
      buildingBases(densest, field);
      times.push(performance.now() - start);
    }
    console.log(
      `building bases, densest Midtown tile ${densest.x}/${densest.y} (${densest.count} buildings, ${densest.pointStarts.length - 1} rings): `
        + `median ${median(times.slice(5)).toFixed(2)} ms, largest ${Math.max(...times.slice(5)).toFixed(2)} ms, budget ${BASES_BUDGET_MS} ms`,
    );
  });

  it("times the walk heights of the area of a 5 km Midtown walk (informational, skipped without local tiles)", async (context) => {
    // Washington Square to Columbus Circle, with a margin.
    const area: Bounds = { west: -74.01, south: 40.725, east: -73.965, north: 40.775 };
    const range = tileRange(area);
    const walk: WalkTile[] = [];
    const terrainTiles: DecodedTerrainTile[] = [];
    for (let x = range.minX - 1; x <= range.maxX + 1; x++) {
      for (let y = range.minY - 1; y <= range.maxY + 1; y++) {
        const walkBytes = await readLocalData("walk", `15/${x}/${y}.bin`);
        const terrainBytes = await readLocalData("terrain", `15/${x}/${y}.bin`);
        if (walkBytes !== null) {
          walk.push(decodeWalkTile(walkBytes));
        }
        if (terrainBytes !== null) {
          terrainTiles.push(decodeTerrainTile(terrainBytes));
        }
      }
    }
    if (walk.length === 0 || terrainTiles.length === 0) {
      context.skip();
      return;
    }
    const graph = buildWalkGraph(walk, area);
    const constructTimes: number[] = [];
    const allTimes: number[] = [];
    let breakpoints = 0;
    for (let i = 0; i < 7; i++) {
      const field = new TerrainField(terrainTiles);
      let start = performance.now();
      const ground = new WalkGround(graph, field);
      constructTimes.push(performance.now() - start);
      start = performance.now();
      for (let e = 0; e < graph.edgeA.length; e++) {
        const profile = ground.profile(e);
        if (i === 0) {
          breakpoints += profile.distanceM.length;
        }
      }
      allTimes.push(performance.now() - start);
    }
    // A route pays a profile only for each distinct edge its search reaches (made lazily, cached per edge),
    // so the cost to compare is the per-edge one, not this sum over every edge of the area.
    const perEdgeMs = median(allTimes.slice(2)) / graph.edgeA.length;
    console.log(
      `walk heights, ${graph.edgeA.length} edges, ${graph.nodeX.length} nodes in the 5 km area: `
        + `bridge chains ${median(constructTimes.slice(2)).toFixed(1)} ms, `
        + `all profiles median ${median(allTimes.slice(2)).toFixed(1)} ms (${(perEdgeMs * 1000).toFixed(1)} microseconds an edge, `
        + `${(breakpoints / graph.edgeA.length).toFixed(2)} breakpoints an edge)`,
    );
  });
});
