import { describe, expect, it } from "vitest";
import { encodeWalk } from "./testWalkTiles";
import { gridToLat, gridToLng, TILE_UNITS } from "./tiles";
import { addEndpoints, buildWalkGraph, snapEnds, snapToGraph } from "./walkGraph";
import { decodeWalkTile } from "./walkTiles";

const TX = 9650;
const TY = 12320;

/** `[lng, lat]` of a point given in tile (TX, TY)'s local units. */
function lngLat(x: number, y: number): [number, number] {
  return [gridToLng(TX * TILE_UNITS + x), gridToLat(TY * TILE_UNITS + y)];
}

describe("buildWalkGraph", () => {
  // Tile TX's edge ends on its east border, where tile TX + 1's edge starts: one shared node.
  const west = decodeWalkTile(encodeWalk(TX, TY, [[60000, 100], [65536, 100]], [[0, 1, 0, [[62000, 1100]]]]));
  const east = decodeWalkTile(encodeWalk(TX + 1, TY, [[0, 100], [5000, 100]], [[0, 1, 0, []]]));
  const [w, n] = lngLat(50000, -5000);
  const [e, s] = lngLat(2 * TILE_UNITS, 5000);
  const area = { west: w, south: s, east: e, north: n };

  it("merges nodes with equal world coordinates and drops edges outside the area", () => {
    const graph = buildWalkGraph([west, east], area);
    expect(graph.nodeX).toHaveLength(3);
    expect(graph.edgeA).toHaveLength(2);
    const shared = graph.adjacency.findIndex((edges) => edges.length === 2);
    expect(graph.nodeX[shared]).toBe((TX + 1) * TILE_UNITS);
    // About 1.1 cm per unit here: 5,000 units is about 56 m.
    expect(graph.edgeLengthM[1]).toBeCloseTo(5000 * graph.metersPerUnit, 6);

    const [smallEast] = lngLat(TILE_UNITS + 1000, 0);
    const small = buildWalkGraph([west, east], { ...area, east: smallEast });
    expect(small.edgeA).toHaveLength(1);
  });

  it("snaps to the nearest point of an edge and splits the edge there", () => {
    const graph = buildWalkGraph([west, east], area);
    const start = snapToGraph(graph, ...lngLat(61000, 1000));
    expect(start?.edge).toBe(0);
    const end = snapToGraph(graph, ...lngLat(64000, 700));
    if (start === null || end === null) {
      throw new Error("no snap");
    }
    expect(start.position).toBeGreaterThan(0);
    expect(start.position).toBeLessThan(1);
    const original = graph.edgeLengthM[0] ?? 0;
    const ids = addEndpoints(graph, start, end);
    // Each endpoint gets two pieces of edge 0, plus one between them.
    expect(graph.adjacency[ids.start]).toHaveLength(3);
    const [toA, toB, , endToB, direct] = graph.edgeLengthM.slice(2);
    expect((toA ?? 0) + (toB ?? 0)).toBeCloseTo(original, 6);
    expect((toA ?? 0) + (direct ?? 0) + (endToB ?? 0)).toBeCloseTo(original, 6);
  });

  it("starts and ends a walk on paths that join up", () => {
    // A street of two edges, and a path by its east end that nothing joins, about 45 m to the south.
    const tile = decodeWalkTile(encodeWalk(
      TX, TY,
      [[10000, 0], [30000, 0], [50000, 0], [45000, 4000], [50000, 4000]],
      [[0, 1, 0, []], [1, 2, 0, []], [3, 4, 0, []]],
    ));
    const [north, south] = [lngLat(0, -5000), lngLat(TILE_UNITS, 9000)];
    const graph = buildWalkGraph([tile], { west: north[0], north: north[1], east: south[0], south: south[1] });
    const street = lngLat(12000, 100);
    const cutOff = lngLat(48000, 3900);
    const edges = (from: [number, number], to: [number, number], maxM: number): (number | undefined)[] =>
      snapEnds(graph, from, to, maxM).map((snap) => snap?.edge);
    expect(snapToGraph(graph, ...cutOff)?.edge).toBe(2);
    expect(edges(street, cutOff, 250)).toEqual([0, 1]);
    expect(edges(cutOff, street, 250)).toEqual([1, 0]);
    // A walk within it stays there.
    expect(edges(cutOff, lngLat(46000, 3900), 250)).toEqual([2, 2]);
    // Too far from the street.
    expect(edges(street, cutOff, 20)).toEqual([0, 2]);
  });
});
