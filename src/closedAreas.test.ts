import { describe, expect, it } from "vitest";
import { addClosedPaths, areasWith, closedAreaAt, loadClosedAreas, parseClosedAreas, type ClosedData, type LngLat } from "./closedAreas";
import { findRoute } from "./route";
import { encodeWalk } from "./testWalkTiles";
import { gridToLat, gridToLng, TILE_UNITS } from "./tiles";
import { buildWalkGraph, lngToGrid, type WalkGraph } from "./walkGraph";
import { decodeWalkTile } from "./walkTiles";

const TX = 9650;
const TY = 12320;

/** A point given in tile (TX, TY)'s units, as the file's steps of a degree. */
function steps(x: number, y: number): [number, number] {
  return [Math.round(gridToLng(TX * TILE_UNITS + x) * 1e5), Math.round(gridToLat(TY * TILE_UNITS + y) * 1e5)];
}

function lngLat(x: number, y: number): LngLat {
  return [gridToLng(TX * TILE_UNITS + x), gridToLat(TY * TILE_UNITS + y)];
}

function flat(points: Array<[number, number]>): number[] {
  let last = [0, 0];
  return points.map(([x, y]) => steps(x, y)).flatMap(([x, y]) => {
    const change = [x - (last[0] ?? 0), y - (last[1] ?? 0)];
    last = [x, y];
    return change;
  });
}

const [north, south] = [lngLat(0, 0), lngLat(TILE_UNITS, TILE_UNITS)];
const AREA = { west: north[0], north: north[1], east: south[0], south: south[1] };

/** A street, then a long way around to another behind it. A closed path cuts through, past a gate halfway. */
function graph(): WalkGraph {
  return buildWalkGraph([decodeWalkTile(encodeWalk(
    TX, TY,
    [[10000, 1000], [60000, 1000], [60000, 21000], [10000, 21000]],
    [[0, 1, 0, []], [1, 2, 0, []], [2, 3, 0, []]],
  ))], AREA);
}

const FILE = {
  format: "closed-1",
  areas: [
    {
      inside: [[flat([[20000, 3000], [30000, 3000], [30000, 10000], [20000, 10000]]), flat([[24000, 6000], [26000, 6000], [26000, 8000]])]],
      paths: [[0, ...flat([[25000, 1000], [25000, 11000]])]],
      joins: flat([[25000, 1000]]),
      through: null,
    },
    {
      inside: [[flat([[20000, 12000], [30000, 12000], [30000, 19000], [20000, 19000]])]],
      paths: [[0, ...flat([[25000, 11000], [25000, 21000]])]],
      joins: flat([[25000, 21000]]),
      through: null,
    },
  ],
};
const DATA: ClosedData = { version: "1", areas: parseClosedAreas(FILE) };
const [FRONT, BACK] = [lngLat(21000, 4000), lngLat(21000, 15000)];

describe("closed areas", () => {
  it("finds the one a place is inside", () => {
    expect(closedAreaAt(DATA, FRONT)).toBe(DATA.areas[0]);
    expect(closedAreaAt(DATA, BACK)).toBe(DATA.areas[1]);
    expect(closedAreaAt(DATA, lngLat(25500, 6500))).toBeNull();
    expect(closedAreaAt(DATA, lngLat(21000, 11000))).toBeNull();
    expect(areasWith(DATA, [FRONT, BACK], AREA)).toEqual(DATA.areas);
    expect(areasWith(DATA, [BACK], AREA)).toEqual([DATA.areas[1]]);
    expect(areasWith(DATA, [FRONT, BACK], { ...AREA, west: AREA.east, east: AREA.east + 1 })).toEqual([]);
  });

  it("lets a walk through only once every area on the way is open", () => {
    const lengthWith = (points: LngLat[]): number => {
      const opened = graph();
      addClosedPaths(opened, areasWith(DATA, points, AREA), AREA);
      for (let edge = 0; edge < opened.edgeA.length; edge++) {
        // Every edge starts and ends at its nodes, and they know of it.
        const geometry = opened.edgeGeometry[edge] ?? [];
        const [a = -1, b = -1] = [opened.edgeA[edge], opened.edgeB[edge]];
        expect(geometry.slice(0, 2)).toEqual([opened.nodeX[a], opened.nodeY[a]]);
        expect(geometry.slice(-2)).toEqual([opened.nodeX[b], opened.nodeY[b]]);
        expect(opened.adjacency[a]).toContain(edge);
        expect(opened.adjacency[b]).toContain(edge);
      }
      expect(opened.adjacency.flat()).toHaveLength(2 * opened.edgeA.length);
      const end = opened.nodeX.findIndex((X, i) => X === TX * TILE_UNITS + 10000 && opened.nodeY[i] === TY * TILE_UNITS + 21000);
      return (findRoute(opened, 0, end, "sun", 0, () => 1)?.lengthM ?? 0) / opened.metersPerUnit / 1000;
    };
    expect(lengthWith([])).toBeCloseTo(120, 0);
    expect(lengthWith([FRONT])).toBeCloseTo(120, 0);
    expect(lengthWith([FRONT, BACK])).toBeCloseTo(50, 0);
  });

  it("opens the way out of an area with it", () => {
    const [front, back] = parseClosedAreas({ ...FILE, areas: [FILE.areas[0], { ...FILE.areas[1], joins: [], through: 0 }] });
    if (front === undefined || back === undefined) {
      throw new Error("no areas");
    }
    const data = { version: "2", areas: [front, back] };
    expect(areasWith(data, [BACK], AREA)).toEqual([front, back]);
    expect(areasWith(data, [FRONT], AREA)).toEqual([front]);
  });

  it("is loaded by the version in the walking manifest, if there is one", async () => {
    const asked: string[] = [];
    const serve = (manifest: object) => (url: string): Promise<Response> => {
      asked.push(url);
      return Promise.resolve(new Response(JSON.stringify(url.endsWith("manifest.json") ? manifest : FILE)));
    };
    expect(await loadClosedAreas("/walk/", serve({ closed: "abc" }))).toEqual({ ...DATA, version: "abc" });
    expect(asked).toEqual(["/walk/manifest.json", "/walk/closed.json?v=abc"]);
    expect((await loadClosedAreas("/walk/", serve({}))).areas).toEqual([]);
    expect(asked).toHaveLength(3);
  });

  it("refuses a malformed file", () => {
    for (const file of [null, { format: "closed-2", areas: [] }, { format: "closed-1", areas: [{ inside: [[[1, 2, 3]]], paths: [], joins: [] }] }]) {
      expect(() => parseClosedAreas(file)).toThrow("closed areas");
    }
    expect(lngToGrid(DATA.areas[0]?.joins[0]?.[0] ?? 0) / TILE_UNITS).toBeCloseTo(TX + 25000 / TILE_UNITS, 3);
  });
});
