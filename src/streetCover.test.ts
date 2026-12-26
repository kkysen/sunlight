import { describe, expect, it } from "vitest";
import type { Building } from "./buildings";
import { createProjection } from "./projection";
import { edgeShadeFromIndexes, findRoute, routeBounds, sliceAt, type EdgeShade } from "./route";
import { createShadowIndex } from "./shadowIndex";
import { random } from "./shadowReference";
import { projectEdges, StreetCover, usableEdges } from "./streetCover";
import { addEdge, addNode, latToGrid, lngToGrid, metersPerUnit, type WalkGraph } from "./walkGraph";

const projection = createProjection(-73.98, 40.75);
const SPACING_M = 80;
const SIDE = 15;

/** A square grid of streets, `SIDE` by `SIDE` corners each {@link SPACING_M} apart and a little off, around the projection's origin. */
function streets(next: () => number): WalkGraph {
  const graph: WalkGraph = {
    nodeX: [], nodeY: [], adjacency: [], edgeA: [], edgeB: [], edgeFlags: [], edgeLengthM: [], edgeGeometry: [],
    metersPerUnit: metersPerUnit(40.75),
  };
  const jitter = (): number => (next() - 0.5) * 30;
  for (let i = 0; i < SIDE * SIDE; i++) {
    const x = (i % SIDE - (SIDE - 1) / 2) * SPACING_M + jitter();
    const y = (Math.floor(i / SIDE) - (SIDE - 1) / 2) * SPACING_M + jitter();
    const [lng, lat] = projection.unproject(x, y);
    addNode(graph, lngToGrid(lng), latToGrid(lat));
  }
  const connect = (a: number, b: number): void => {
    addEdge(graph, a, b, 0, [graph.nodeX[a] ?? 0, graph.nodeY[a] ?? 0, graph.nodeX[b] ?? 0, graph.nodeY[b] ?? 0]);
  };
  for (let i = 0; i < SIDE * SIDE; i++) {
    if (i % SIDE < SIDE - 1) {
      connect(i, i + 1);
    }
    if (i + SIDE < SIDE * SIDE) {
      connect(i, i + SIDE);
    }
  }
  return graph;
}

interface Box {
  box: [west: number, south: number, east: number, north: number];
  building: Building;
}

function randomBuilding(next: () => number): Box {
  const [west, south] = projection.unproject((next() - 0.5) * 1600, (next() - 0.5) * 1600);
  const [dLng, dLat] = projection.unproject(10 + next() * 40, 10 + next() * 40);
  const east = west + dLng - projection.refLng;
  const north = south + dLat - projection.refLat;
  return {
    box: [west, south, east, north],
    building: { rings: [[[west, south], [east, south], [east, north], [west, north], [west, south]]], heightM: 5 + next() * 60 },
  };
}

describe("StreetCover and usableEdges", () => {
  it("drop many buildings, but none that shades a street when a route can use it", () => {
    const next = random(7);
    const graph = streets(next);
    const start = SIDE * 3 + 3;
    const end = SIDE * 10 + 9;
    const shortest = findRoute(graph, start, end, "sun", 0, () => 0);
    const bounds = routeBounds(graph, start, end, (shortest?.lengthM ?? 0) * 1.3);
    const usable = usableEdges(graph, bounds);
    expect(usable.edges.length).toBeLessThan(0.7 * graph.edgeA.length);
    const points = projectEdges(graph, usable.edges, projection);
    const buildings = Array.from({ length: 300 }, () => randomBuilding(next));
    const reference = { lng: projection.refLng, lat: projection.refLat };
    for (const azimuthDeg of [35, 90, 170, 250, 331]) {
      const sun = { azimuthDeg, altitudeDeg: 20 };
      for (const slice of [0, 1]) {
        const during = (i: number): boolean => sliceAt(usable.earliestM[i] ?? 0) <= slice;
        const cover = new StreetCover(points, during, sun, projection);
        const kept = buildings.filter(({ box, building }) => cover.reaches(...box, building.heightM / Math.tan((20 * Math.PI) / 180)));
        expect(kept.length).toBeLessThan(0.8 * buildings.length);
        const all = createShadowIndex(buildings.map((b) => b.building), sun, { reference });
        const some = createShadowIndex(kept.map((b) => b.building), sun, { reference });
        const shadeOfAll = edgeShadeFromIndexes(graph, [all]);
        const shadeOfSome = edgeShadeFromIndexes(graph, [some]);
        usable.edges.forEach((edge, i) => {
          if (during(i)) {
            expect(shadeOfSome(edge, 0)).toBe(shadeOfAll(edge, 0));
          }
        });
      }
    }
  });

  it("list every edge that a search within the bounds asks the shade of, no later than it does", () => {
    const next = random(11);
    const graph = streets(next);
    const start = SIDE * 7 + 1;
    const end = SIDE * 6 + 12;
    const shades = graph.edgeA.map(() => next());
    const shortest = findRoute(graph, start, end, "sun", 0, () => 0);
    const maxLengthM = (shortest?.lengthM ?? 0) * 1.2;
    const bounds = routeBounds(graph, start, end, maxLengthM);
    const usable = usableEdges(graph, bounds);
    const at = new Map(usable.edges.map((edge, i) => [edge, i]));
    const shade: EdgeShade = (edge, slice) => {
      const i = at.get(edge) ?? -1;
      expect(i).toBeGreaterThanOrEqual(0);
      expect(slice).toBeGreaterThanOrEqual(sliceAt(usable.earliestM[i] ?? 0));
      return shades[edge] ?? 0;
    };
    for (const weight of [0.5, 1, 4]) {
      const route = findRoute(graph, start, end, "sun", weight, shade, bounds);
      const strict = findRoute(graph, start, end, "sun", weight, shade, bounds, true);
      expect(strict?.lengthM).toBeLessThanOrEqual(maxLengthM + 1e-6);
      // Where the best route of all is short enough, the bounds don't change it.
      const free = findRoute(graph, start, end, "sun", weight, (edge) => shades[edge] ?? 0);
      if (free !== null && free.lengthM <= maxLengthM) {
        expect(route).toEqual(free);
        expect(strict).toEqual(free);
      } else {
        expect(route?.lengthM).toBeGreaterThan(maxLengthM);
      }
    }
  });
});
