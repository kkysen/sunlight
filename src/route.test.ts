import { describe, expect, it } from "vitest";
import { chooseRoute, edgeShadeFromIndexes, findRoute, SLICE_M, type EdgeShade } from "./route";
import { createShadowIndex } from "./shadowIndex";
import { addEdge, addNode, type WalkGraph } from "./walkGraph";
import { WALK_FLAGS } from "./walkTiles";

/** A graph with 1 m per grid unit (the routing only needs consistent lengths). */
function emptyGraph(): WalkGraph {
  return {
    nodeX: [],
    nodeY: [],
    adjacency: [],
    edgeA: [],
    edgeB: [],
    edgeFlags: [],
    edgeLengthM: [],
    edgeGeometry: [],
    metersPerUnit: 1,
  };
}

/**
 * From `approach` meters west of S, to S, then to E 100 m east of S,
 * either directly (edge `direct`) or over M (edges `detourA` and `detourB`, about 120 m).
 */
function twoWays(approach: number) {
  const graph = emptyGraph();
  const origin = addNode(graph, -approach, 0);
  const s = addNode(graph, 0, 0);
  const m = addNode(graph, 50, 33);
  const e = addNode(graph, 100, 0);
  const toS = addEdge(graph, origin, s, 0, [-approach, 0, 0, 0]);
  const direct = addEdge(graph, s, e, 0, [0, 0, 100, 0]);
  const detourA = addEdge(graph, s, m, 0, [0, 0, 50, 33]);
  const detourB = addEdge(graph, m, e, 0, [50, 33, 100, 0]);
  return { graph, origin, s, e, toS, direct, detourA, detourB };
}

describe("chooseRoute", () => {
  const { graph, s, e, direct } = twoWays(10);
  /** The direct way is shaded, the detour sunny. */
  const shade: EdgeShade = (edge) => (edge === direct ? 1 : 0);

  it("takes a sunny detour in Sun mode only when it's within the allowed detour", async () => {
    const wide = await chooseRoute(graph, s, e, "sun", 0.3, shade);
    expect(wide?.route.lengthM).toBeCloseTo(2 * Math.hypot(50, 33), 6);
    expect(wide?.route.targetM).toBeCloseTo(wide?.route.lengthM ?? 0, 6);
    expect(wide?.shortest.lengthM).toBeCloseTo(100, 6);
    expect(wide?.shortest.targetM).toBe(0);
    const narrow = await chooseRoute(graph, s, e, "sun", 0.1, shade);
    expect(narrow?.route.lengthM).toBeCloseTo(100, 6);
  });

  it("prefers shade in Shade mode", async () => {
    const shady = await chooseRoute(graph, s, e, "shade", 0.3, (edge) => (edge === direct ? 0 : 1));
    expect(shady?.route.lengthM).toBeCloseTo(2 * Math.hypot(50, 33), 6);
    expect(shady?.route.targetM).toBeCloseTo(shady?.route.lengthM ?? 0, 6);
  });
});

describe("findRoute", () => {
  it("takes each edge's shade in the time slice the walk reaches it", () => {
    // S is reached in the second slice, when the direct way is sunny and the detour shaded.
    const { graph, origin, e, direct, toS } = twoWays(SLICE_M + 10);
    const slices: number[] = [];
    const shade: EdgeShade = (edge, slice) => {
      if (edge !== toS) {
        slices.push(slice);
      }
      return (edge === direct) === (slice === 0) ? 1 : 0;
    };
    const route = findRoute(graph, origin, e, "sun", 4, shade);
    expect(route?.edges).toEqual([toS, direct]);
    expect(route?.targetM).toBeCloseTo(SLICE_M + 10 + 100, 6);
    expect(new Set(slices)).toEqual(new Set([1]));
  });
});

describe("edgeShadeFromIndexes", () => {
  it("counts covered, tunnel, and indoor edges as shaded, and others by their shadows", () => {
    const graph = emptyGraph();
    const a = addNode(graph, 0, 0);
    const b = addNode(graph, 100, 0);
    const open = addEdge(graph, a, b, 0, [0, 0, 100, 0]);
    const tunnel = addEdge(graph, a, b, WALK_FLAGS.tunnel, [0, 0, 100, 0]);
    const noBuildings = createShadowIndex([], { azimuthDeg: 180, altitudeDeg: 30 });
    const shade = edgeShadeFromIndexes(graph, [noBuildings]);
    expect(shade(open, 0)).toBe(0);
    expect(shade(tunnel, 3)).toBe(1);
  });
});
