import { describe, expect, it } from "vitest";
import type { Building } from "./buildings";
import {
  decksAt, decksForArea, deckOutline, decodeDeckTile, indexDecks, loadDeckSource, parseDeckIndex, type Deck, type DeckData, type DeckSource,
} from "./decks";
import { WalkGround } from "./ground";
import { readLocalData } from "./localTiles";
import { createProjection, type MetricPoint } from "./projection";
import { shadowDirection } from "./shadow";
import { createShadowIndex, shadedFractionBetween } from "./shadowIndex";
import { shadowMesh } from "./shadowMesh";
import { insideRings, random } from "./shadowReference";
import type { SunPosition } from "./sun";
import { CELL_UNITS, decodeTerrainTile, TerrainField } from "./terrainTiles";
import { shadeAt } from "./testShadowMesh";
import { encodeTerrain, terrainGrid } from "./testTerrainTiles";
import { gridToLat, gridToLng, TILE_UNITS } from "./tiles";
import { addEdge, addNode, buildWalkGraph, latToGrid, lngToGrid, metersPerUnit } from "./walkGraph";
import { WALK_FLAGS, WALK_KINDS } from "./walkTiles";

const TX = 9649;
const TY = 12315;
const CELLS = TILE_UNITS / CELL_UNITS;
const projection = createProjection(gridToLng((TX + 0.5) * TILE_UNITS), gridToLat((TY + 0.5) * TILE_UNITS));
const CELL_M = CELL_UNITS * metersPerUnit(projection.refLat);
const REFERENCE = { lng: projection.refLng, lat: projection.refLat };

function fieldOf(heightM: (x: number, y: number) => number): TerrainField {
  return new TerrainField([decodeTerrainTile(encodeTerrain(TX, TY, terrainGrid((row, col) =>
    Math.round(10 * heightM((col - 0.5 * CELLS) * CELL_M, (0.5 * CELLS - row) * CELL_M)))))]);
}

/** A deck with its outline in local meters. */
function deckOf(kind: Deck["kind"], topM: number, ...rings: MetricPoint[][]): Deck {
  return { kind, topM, bottomM: topM - (kind === "foot" ? 1 : 2), groundM: 5, rings: rings.map((ring) => ring.map(([x, y]) => projection.unproject(x, y))) };
}

function dataOf(...decks: Deck[]): DeckData {
  return indexDecks(decks);
}

const [west, south] = projection.unproject(-200, -200);
const [east, north] = projection.unproject(200, 200);
const area = { west, south, east, north };

/** By brute force: whether a ray toward the sun from `(x, y)` at elevation `z`, below the deck, passes through it. */
function underDeck(x: number, y: number, z: number, deck: Deck, sun: SunPosition): boolean {
  if (z > deck.bottomM) {
    return false;
  }
  const [dx, dy] = shadowDirection(sun);
  const tan = Math.tan((sun.altitudeDeg * Math.PI) / 180);
  const { rings } = deckOutline(deck, projection);
  const from = (deck.bottomM - z) / tan;
  const to = (deck.topM - z) / tan;
  for (let i = 0; i <= 200; i++) {
    const s = from + ((to - from) * i) / 200;
    if (insideRings(x - s * dx, y - s * dy, rings)) {
      return true;
    }
  }
  return false;
}

describe("deck shade", () => {
  const decks = [
    deckOf("rail", 14, [[-100, -5], [100, 15], [100, 25], [-100, 5]]),
    deckOf("road", 22, [[-60, -80], [-40, -80], [-30, 0], [-40, 80], [-60, 80], [-50, 0]]),
    // An interchange's loop.
    deckOf("road", 17, [[30, -90], [90, -90], [90, -40], [30, -40]], [[40, -80], [80, -80], [80, -50], [40, -50]]),
  ];
  const suns: SunPosition[] = [
    { azimuthDeg: 200, altitudeDeg: 50 },
    { azimuthDeg: 130, altitudeDeg: 25 },
    { azimuthDeg: 265, altitudeDeg: 9 },
  ];
  const field = fieldOf((x, y) => 5 + 0.01 * x + 0.005 * y);

  it("is where the reference has it, for routes and on the map", () => {
    const next = random(21);
    for (const sun of suns) {
      const index = createShadowIndex([], sun, { reference: REFERENCE, maxShadowLengthM: 1000, terrain: { ground: field, floorM: 2 }, decks });
      const mesh = shadowMesh({ buildings: [], trees: [], decks, sun, date: new Date(0), field, area, maxShadowLengthM: 1000 }, 1);
      const groundAt = (x: number, y: number): number => {
        const [lng, lat] = projection.unproject(x, y);
        return field.groundAt(lngToGrid(lng), latToGrid(lat));
      };
      const want = (x: number, y: number): boolean => decks.some((deck) => underDeck(x, y, groundAt(x, y), deck, sun));
      const seen = [0, 0];
      for (let i = 0; i < 1500; i++) {
        const x = -150 + 300 * next();
        const y = -150 + 300 * next();
        const shaded = want(x, y);
        if (Array.from({ length: 8 }, (_, k) => want(x + Math.cos((k * Math.PI) / 4), y + Math.sin((k * Math.PI) / 4))).some((other) => other !== shaded)) {
          continue;
        }
        seen[Number(shaded)] = (seen[Number(shaded)] ?? 0) + 1;
        const at = `${x}, ${y} under a sun at ${sun.altitudeDeg}`;
        const z = groundAt(x, y);
        expect(shadedFractionBetween([x, y], [x, y], index, z, z), at).toBe(Number(shaded));
        // The map takes the shade away from under a road.
        const cleared = decks.some((deck) => deck.kind !== "rail" && insideRings(x, y, deckOutline(deck, projection).rings));
        expect(shadeAt(mesh, x, y) > 0, at).toBe(shaded && !cleared);
      }
      expect(Math.min(...seen)).toBeGreaterThan(50);
    }
  });

  it("covers the fraction of a stretch that points along it do", () => {
    const next = random(4);
    for (const sun of suns) {
      const index = createShadowIndex([], sun, { reference: REFERENCE, maxShadowLengthM: 1000, terrain: { ground: field, floorM: 2 }, decks });
      let partial = 0;
      for (let i = 0; i < 200; i++) {
        const [ax, ay, bx, by] = [-120 + 240 * next(), -120 + 240 * next(), -120 + 240 * next(), -120 + 240 * next()];
        // From the street up past the lowest deck.
        const [zA, zB] = [5, 5 + 12 * next()];
        let shaded = 0;
        for (let k = 0; k < 400; k++) {
          const w = (k + 0.5) / 400;
          shaded += Number(decks.some((deck) => underDeck(ax + w * (bx - ax), ay + w * (by - ay), zA + w * (zB - zA), deck, sun)));
        }
        const fraction = shadedFractionBetween([ax, ay], [bx, by], index, zA, zB);
        partial += Number(fraction > 0.02 && fraction < 0.98);
        expect(Math.abs(fraction - shaded / 400), `${ax}, ${ay} to ${bx}, ${by}`).toBeLessThan(0.02);
      }
      expect(partial).toBeGreaterThan(50);
    }
  });

  it("leaves the street right under a deck in the sun, and the shade beside it", () => {
    // Level ground at 5 m, a deck from 13 to 15 m up over it running north, and a sun 30 degrees up in the west.
    const deck = deckOf("rail", 20, [[-5, -100], [5, -100], [5, 100], [-5, 100]]);
    const sun = { azimuthDeg: 270, altitudeDeg: 30 };
    const index = createShadowIndex([], sun, { reference: REFERENCE, decks: [deck], terrain: { ground: fieldOf(() => 5), floorM: 5 } });
    // The underside's shadow is from 13 / tan(30) - 5 = 17.5 m east of the middle, and the surface's to 15 / tan(30) + 5 = 31.0 m.
    expect([0, 17, 18, 30.5, 31.5].map((x) => shadedFractionBetween([x, 0], [x, 0], index, 5, 5))).toEqual([0, 0, 1, 1, 0]);
    // A path of unknown height may be on the deck.
    expect(shadedFractionBetween([-50, 0], [50, 0], index)).toBe(0);
  });

  it("isn't cast on the map at the cap when the sun is too low for it", () => {
    const deck = deckOf("rail", 42, [[-180, -100], [-160, -100], [-160, 100], [-180, 100]]);
    const shadeWith = (altitudeDeg: number, field: TerrainField | null): boolean => {
      const mesh = shadowMesh({
        buildings: [], trees: [], decks: [deck], sun: { azimuthDeg: 270, altitudeDeg }, date: new Date(0), field, area, maxShadowLengthM: 300,
      }, 1);
      return mesh.indices.length > 0;
    };
    // The underside, 35 m over the ground, reaches 300 m at 6.7 degrees.
    for (const field of [null, fieldOf(() => 5)]) {
      expect([6, 7.5].map((altitudeDeg) => shadeWith(altitudeDeg, field))).toEqual([false, true]);
    }
  });

  it("leaves a deck over a low building in the sun, but not one through a tall building", () => {
    // Level ground at 5 m, a footbridge at 15 m, and the sun nearly overhead.
    const deck = deckOf("foot", 15, [[-50, -5], [50, -5], [50, 5], [-50, 5]]);
    const sun = { azimuthDeg: 270, altitudeDeg: 85 };
    const buildingOf = (x: number, heightM: number): Building => ({
      rings: [([[x, -20], [x + 20, -20], [x + 20, 20], [x, 20]] as MetricPoint[]).map(([px, py]) => projection.unproject(px, py))], heightM,
    });
    const buildings = [buildingOf(-40, 9), buildingOf(10, 30)];
    const field = fieldOf(() => 5);
    const index = createShadowIndex(buildings, sun, { reference: REFERENCE, terrain: { ground: field, floorM: 5 }, decks: [deck] });
    const mesh = shadowMesh({ buildings, trees: [], decks: [deck], sun, date: new Date(0), field, area, maxShadowLengthM: 1000 }, 1);
    for (const [x, onDeck] of [[-30, 0], [0, 0], [20, 1]] as const) {
      expect(shadedFractionBetween([x, 0], [x, 0], index, 15, 15)).toBe(onDeck);
      expect(shadedFractionBetween([x - 5, 0], [x + 5, 0], index, 15, 15)).toBeCloseTo(onDeck);
      expect(shadeAt(mesh, x, 0)).toBe(onDeck);
    }
    // Beside the deck, and on the street, the low building shades as ever.
    expect(shadedFractionBetween([-30, 0], [-30, 0], index, 5, 5)).toBe(1);
    expect(shadeAt(mesh, -30, 15)).toBe(1);
    // A ramp from 5 m up to 15 m goes over the 14 m roof's 2 m of headroom at 12 m, 7 tenths of the way.
    const undecked = createShadowIndex(buildings, sun, { reference: REFERENCE, terrain: { ground: field, floorM: 5 } });
    expect(shadedFractionBetween([-39, 0], [-21, 0], undecked, 5, 15)).toBeCloseTo(0.7);
    expect(shadedFractionBetween([-21, 0], [-39, 0], undecked, 15, 5)).toBeCloseTo(0.7);
  });

  it("falls from tracks and higher roads onto a lower bridge, on the map where routes have it", () => {
    const next = random(11);
    const field = fieldOf(() => 5);
    const box = (x0: number, y0: number, x1: number, y1: number): MetricPoint[] => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
    const bridge = deckOf("road", 12, box(-150, -15, 150, 15));
    const upper = deckOf("road", 25, box(-60, -100, -40, 100));
    const tracks = deckOf("rail", 20, [[0, -100], [10, -100], [90, 100], [80, 100]]);
    const decks = [upper, bridge, tracks];
    for (const sun of [{ azimuthDeg: 250, altitudeDeg: 25 }, { azimuthDeg: 135, altitudeDeg: 60 }]) {
      const index = createShadowIndex([], sun, { reference: REFERENCE, terrain: { ground: field, floorM: 5 }, decks });
      const mesh = shadowMesh({ buildings: [], trees: [], decks, sun, date: new Date(0), field, area, maxShadowLengthM: 1000 }, 1);
      const seen = [0, 0];
      for (let i = 0; i < 1000; i++) {
        const [x, y] = [-149 + 298 * next(), -14.9 + 29.8 * next()];
        const shade = shadedFractionBetween([x, y], [x, y], index, 12, 12);
        // On top of the upper road, which is drawn over the bridge, nothing shades.
        const want = x > -60 && x < -40 ? 0 : shade;
        seen[want] = (seen[want] ?? 0) + 1;
        expect(shadeAt(mesh, x, y), `${x}, ${y} under a sun at ${sun.altitudeDeg}`).toBe(want);
      }
      expect(Math.min(...seen)).toBeGreaterThan(50);
    }
  });

  it("falls from a tower and a truss on the walkway between them", () => {
    const walkway = deckOf("foot", 20, [[-50, -2], [50, -2], [50, 2], [-50, 2]]);
    const beam = (bottomM: number, topM: number, x0: number, x1: number): Deck => ({ ...deckOf("rail", topM, [[x0, -8], [x1, -8], [x1, -6], [x0, -6]]), kind: "beam", bottomM });
    const sun = { azimuthDeg: 180, altitudeDeg: 45 };
    // The tower stands to the south from a head's height up; the truss's beam is 10 m up, so its shade falls past the walkway.
    const decks = [walkway, beam(22, 60, -30, -10), beam(30, 32, 10, 30)];
    const index = createShadowIndex([], sun, { reference: REFERENCE, terrain: { ground: fieldOf(() => 0), floorM: 0 }, decks });
    const mesh = shadowMesh({ buildings: [], trees: [], decks, sun, date: new Date(0), field: fieldOf(() => 0), area, maxShadowLengthM: 1000 }, 1);
    for (const [x, shaded] of [[-20, 1], [0, 0], [20, 0], [40, 0]] as const) {
      expect(shadedFractionBetween([x, 0], [x, 0], index, 20, 20), String(x)).toBe(shaded);
      expect(shadeAt(mesh, x, 0), String(x)).toBe(shaded);
    }
  });

  it("isn't cast on a walk on the deck", () => {
    const deck = deckOf("foot", 16, [[-50, -5], [50, -5], [50, 5], [-50, 5]]);
    const index = createShadowIndex([], { azimuthDeg: 270, altitudeDeg: 5 }, {
      reference: REFERENCE, terrain: { ground: fieldOf(() => 5), floorM: 5 }, decks: [deck],
    });
    expect(shadedFractionBetween([-40, 0], [40, 0], index, 16, 15.2)).toBe(0);
    expect(shadedFractionBetween([60, 0], [100, 0], index, 5, 5)).toBeGreaterThan(0);
  });
});

describe("deck data", () => {
  it("rejects anything unexpected", () => {
    expect(() => parseDeckIndex({ format: "decks1", kinds: ["road", "rail", "foot", "beam"], tiles: [] })).toThrow();
    expect(() => parseDeckIndex({ format: "decks3", kinds: ["road"], tiles: [] })).toThrow();
    expect(() => parseDeckIndex({ format: "decks3", kinds: ["road", "rail", "foot", "beam"], tiles: [{ x: 1, y: 2 }] })).toThrow();
    const tile = (...decks: unknown[]): Uint8Array => new TextEncoder().encode(JSON.stringify({ format: "decks3", x: 1, y: 2, decks }));
    expect(decodeDeckTile(tile([0, 5, 1, [[0, 0, 1, 0, 0, 1]]])).decks).toHaveLength(1);
    // Only a beam has an underside of its own, under its top.
    const [beam] = decodeDeckTile(tile([3, 60, 0, [[0, 0, 1, 0, 0, 1]], 44])).decks;
    expect([beam?.kind, beam?.topM, beam?.bottomM]).toEqual(["beam", 30, 22]);
    const ring = [[0, 0, 1, 0, 0, 1]];
    for (const deck of [[0, 5, 1, []], [4, 5, 1, ring], [3, 5, 1, ring], [3, 5, 1, ring, 5], [0, 5, 1, ring, 3], [0, 5, 1, [[0, 0, 1, 0, 0]]], [0, 5, 1, [[0, 0, 1, 0, 0, 0.5]]], 7]) {
      expect(() => decodeDeckTile(tile(deck))).toThrow();
    }
    expect(dataOf().index).toBeNull();
  });

  it("finds the decks toward the sun whose shadows reach an area", () => {
    const near = deckOf("rail", 20, [[-230, 0], [-220, 0], [-220, 10]]);
    const far = deckOf("rail", 20, [[-330, 0], [-320, 0], [-320, 10]]);
    const data = dataOf(near, far);
    expect(decksForArea(data, area, { azimuthDeg: 270, altitudeDeg: 30 }, 1000)).toHaveLength(1);
    expect(decksForArea(data, area, { azimuthDeg: 270, altitudeDeg: 9 }, 1000)).toHaveLength(2);
    expect(decksForArea(data, area, { azimuthDeg: 90, altitudeDeg: 9 }, 1000)).toHaveLength(0);
  });

  it("finds the decks at a point, but never the tracks or beams", () => {
    const square = (halfM: number): MetricPoint[] => [[-halfM, -halfM], [halfM, -halfM], [halfM, halfM], [-halfM, halfM]];
    const data = dataOf(deckOf("rail", 9, square(40)), deckOf("road", 30, square(20)), deckOf("foot", 12, square(10)), { ...deckOf("rail", 14, square(40)), kind: "beam" });
    const at = (x: number): number[] => decksAt(data, ...projection.unproject(x, 0)).map((deck) => deck.topM).sort((m, n) => m - n);
    expect([at(0), at(15), at(30), at(50)]).toEqual([[12, 30], [30], [], []]);
  });

  it("puts a bridge on the footbridge there whatever its height, on the nearest of stacked roads, and over gaps in the data", () => {
    const box = (x0: number, x1: number): MetricPoint[] => [[x0, -5], [x1, -5], [x1, 5], [x0, 5]];
    /** Heights along a bridge from level ground at 5 m, with stairs at its start. */
    const heights = (xs: readonly number[], stairs: boolean, ...decks: Deck[]): number[] => {
      const graph = buildWalkGraph([], area);
      const nodes = [(xs[0] ?? 0) - 10, ...xs, (xs[xs.length - 1] ?? 0) + 10].map((x) => {
        const [lng, lat] = projection.unproject(x, 0);
        return addNode(graph, Math.round(lngToGrid(lng)), Math.round(latToGrid(lat)));
      });
      for (let i = 0; i + 1 < nodes.length; i++) {
        const [a, b] = [nodes[i] ?? 0, nodes[i + 1] ?? 0];
        const flags = i === 0 && stairs ? WALK_KINDS.steps : i === 0 || i === nodes.length - 2 ? 0 : WALK_FLAGS.bridge;
        addEdge(graph, a, b, flags, [graph.nodeX[a] ?? 0, graph.nodeY[a] ?? 0, graph.nodeX[b] ?? 0, graph.nodeY[b] ?? 0]);
      }
      const ground = new WalkGround(graph, fieldOf(() => 5), dataOf(...decks));
      return nodes.slice(1, -1).map((node) => Math.round(ground.nodeHeightM(node) * 10) / 10);
    };
    expect(heights([-20, 0, 20], false, deckOf("foot", 20, box(-25, 25)))).toEqual([20, 20, 20]);
    expect(heights([-20, 0, 20], false, deckOf("road", 20, box(-25, 25)))).toEqual([5, 5, 5]);
    expect(heights([-80, -40, 0, 40, 80], true, deckOf("road", 20, box(-85, 85)), deckOf("road", 12, box(-10, 85))))
      .toEqual([20, 20, 20, 20, 20]);
    expect(heights([-80, -40, 0, 40, 80], true, deckOf("road", 20, box(-85, -30)), deckOf("road", 22, box(30, 85))))
      .toEqual([20, 20, 21, 22, 22]);
  });

  it("puts a bridge reached by stairs at its deck, and a path under a highway not at the highway's", () => {
    // From the street, stairs up at x = 0, then 100 m of bridge, and stairs down; or a low bridge between two banks.
    const heightsWith = (kind: number, deck: Deck): number[] => {
      const graph = buildWalkGraph([], area);
      const nodes = [-20, 0, 50, 100, 120].map((x) => {
        const [lng, lat] = projection.unproject(x, 0);
        return addNode(graph, Math.round(lngToGrid(lng)), Math.round(latToGrid(lat)));
      });
      for (let i = 0; i + 1 < nodes.length; i++) {
        const flags = i === 1 || i === 2 ? WALK_FLAGS.bridge : kind;
        const [a, b] = [nodes[i] ?? 0, nodes[i + 1] ?? 0];
        addEdge(graph, a, b, flags, [graph.nodeX[a] ?? 0, graph.nodeY[a] ?? 0, graph.nodeX[b] ?? 0, graph.nodeY[b] ?? 0]);
      }
      const ground = new WalkGround(graph, fieldOf(() => 5), dataOf(deck));
      return nodes.map((node) => Math.round(ground.nodeHeightM(node) * 10) / 10);
    };
    const deck = deckOf("road", 14, [[-3, -5], [103, -5], [103, 5], [-3, 5]]);
    expect(heightsWith(WALK_KINDS.steps, deck)).toEqual([5, 14, 14, 14, 5]);
    expect(heightsWith(0, deck)).toEqual([5, 14, 14, 14, 5]);
    expect(heightsWith(0, { ...deck, topM: 20 })).toEqual([5, 5, 5, 5, 5]);
  });

  it("follows a deck past where its bridge is mapped, down to the ground, but not down stairs", () => {
    // A 5% ramp over level ground at 5 m from x = -200 up to 15 m at 0, level to 60; mapped as a bridge only from -40 to 60.
    const top = (x: number): number => 15 + 0.05 * Math.min(0, x);
    const pieces = Array.from({ length: 20 }, (_, i) => -140 + 10 * i)
      .map((x) => deckOf("road", Math.round(2 * top(x + 5)) / 2, [[x, -5], [x + 10, -5], [x + 10, 5], [x, 5]]));
    const graph = buildWalkGraph([], area);
    const nodeAt = (x: number, y = 0): number => {
      const [lng, lat] = projection.unproject(x, y);
      return addNode(graph, Math.round(lngToGrid(lng)), Math.round(latToGrid(lat)));
    };
    const link = (a: number, b: number, flags: number): number =>
      addEdge(graph, a, b, flags, [graph.nodeX[a] ?? 0, graph.nodeY[a] ?? 0, graph.nodeX[b] ?? 0, graph.nodeY[b] ?? 0]);
    const [street, low, end, middle, stairs] = [-155, -105, -45, 5, 45].map((x) => nodeAt(x)) as [number, number, number, number, number];
    const foot = nodeAt(45, 2);
    const ramp = link(street, low, 0);
    link(low, end, 0);
    link(end, middle, WALK_FLAGS.bridge);
    link(middle, stairs, WALK_FLAGS.bridge);
    // Stairs mapped as a bridge too, down to a path under the deck.
    link(stairs, foot, WALK_FLAGS.bridge | WALK_KINDS.steps);
    const under = nodeAt(5, 3);
    link(foot, under, 0);
    const ground = new WalkGround(graph, fieldOf(() => 5), dataOf(...pieces));
    const want = [5, top(-105), top(-45), 15, 15, 5, 5];
    for (const [i, node] of [street, low, end, middle, stairs, foot, under].entries()) {
      expect(Math.abs(ground.nodeHeightM(node) - (want[i] as number)), `node ${i}`).toBeLessThan(0.6);
    }
    const along = ground.profile(ramp).heightM;
    expect([along[0], along[along.length - 1]].map((heightM) => Math.round(heightM ?? 0))).toEqual([5, 10]);
  });

  it("has the city's viaducts at their heights (skipped without local data)", async (context) => {
    if (await readLocalData("decks", "index.json") === null) {
      context.skip();
      return;
    }
    const source = await loadDeckSource("", async (url) => {
      const bytes = await readLocalData("decks", url.replace(/\?.*$/, ""));
      return bytes === null ? new Response(null, { status: 404 }) : new Response(Uint8Array.from(bytes));
    });
    const { data, failedTiles } = await source.near({ west: -73.9969, south: 40.7061, east: -73.9969, north: 40.7061 }, 100);
    expect(failedTiles).toBe(0);
    // The middle of the Brooklyn Bridge's walkway clears the river by about 41 m.
    expect(decksAt(data, -73.9969, 40.7061)[0]?.topM).toBeGreaterThan(38);
    expect(decksAt(data, -73.9969, 40.7061)[0]?.topM).toBeLessThan(43);
  });
});

describe("deck tiles", () => {
  /** A deck as a tile's file has it, by its middle: 0.002 degrees wide, and `top` half meters high. */
  interface Square { lng: number; lat: number; top: number }
  const square = (lng: number, lat: number, top: number): Square => ({ lng, lat, top });
  /** Three tiles side by side, their decks in the middle of each, all in reach of each other's edges. */
  const TILES: ReadonlyMap<string, Square[]> = new Map([
    ["1205/1540", [square(-74.04, 40.7, 20), square(-74.045, 40.7, 21)]],
    ["1206/1540", [square(-73.96, 40.7, 40)]],
    ["1207/1540", [square(-73.87, 40.7, 60)]],
  ]);
  const microdegrees = (degrees: number): number => Math.round(degrees * 1e6);

  function encode(key: string, squares: readonly Square[]): string {
    let [lng, lat] = [0, 0];
    const decks = squares.map((at) => {
      const [x, y] = [microdegrees(at.lng), microdegrees(at.lat)];
      const row = [0, at.top, 57, [[x - 1000 - lng, y - 1000 - lat, 2000, 0, 0, 2000, -2000, 0]]];
      [lng, lat] = [x - 1000, y + 1000];
      return row;
    });
    const [x, y] = key.split("/").map(Number);
    return JSON.stringify({ format: "decks3", x, y, decks });
  }

  /** Serves the tiles, holding or failing those in `held` and `failing`, and lists the URLs asked for. */
  function server(): { fetchFn: (url: string) => Promise<Response>; urls: string[]; failing: Set<string>; held: Map<string, Promise<void>>; files: Map<string, string> } {
    const files = new Map([...TILES].map(([key, squares]) => [key, encode(key, squares)]));
    const tiles = [...TILES].map(([key, squares]) => {
      const [x, y] = key.split("/").map(Number);
      const edge = (pick: (...values: number[]) => number, side: "lng" | "lat", by: number): number =>
        (pick(...squares.map((at) => microdegrees(at[side]))) + by) / 1e6;
      return {
        x, y,
        west: edge(Math.min, "lng", -1000), south: edge(Math.min, "lat", -1000), east: edge(Math.max, "lng", 1000), north: edge(Math.max, "lat", 1000),
        maxTopM: Math.max(...squares.map(({ top }) => top)) / 2, decks: squares.length, bytes: files.get(key)?.length,
      };
    });
    // The index's own order doesn't matter.
    const index = JSON.stringify({ format: "decks3", kinds: ["road", "rail", "foot", "beam"], tiles: tiles.reverse() });
    const urls: string[] = [];
    const failing = new Set<string>();
    const held = new Map<string, Promise<void>>();
    return {
      urls, failing, held, files,
      fetchFn: async (url) => {
        urls.push(url);
        if (url === "decks/index.json") {
          return new Response(index);
        }
        const key = /^decks\/12\/(\d+\/\d+)\.json\?v=./.exec(url)?.[1] ?? "";
        await held.get(key);
        const file = files.get(key);
        return file === undefined || failing.has(key) ? new Response(null, { status: 503 }) : new Response(file);
      },
    };
  }

  const around = (lng: number): { west: number; south: number; east: number; north: number } => ({ west: lng - 0.001, south: 40.699, east: lng + 0.001, north: 40.701 });
  const LEFT = around(-74.04);
  const MIDDLE = around(-73.96);
  const ALL = { ...LEFT, east: -73.87 };
  const tops = (decks: readonly Deck[]): number[] => decks.map((deck) => deck.topM);
  const topsNear = async (source: DeckSource, area: typeof LEFT): Promise<number[]> => tops((await source.near(area, 1000)).data.decks);

  it("reads a tile's decks as they were", () => {
    const { west, south, east, north, decks } = decodeDeckTile(new TextEncoder().encode(encode("1205/1540", TILES.get("1205/1540") ?? [])));
    expect([west, south, east, north]).toEqual([-74.046, 40.699, -74.039, 40.701]);
    expect(decks).toEqual([
      { kind: "road", topM: 10, bottomM: 8, groundM: 5.7, rings: [[[-74.041, 40.699], [-74.039, 40.699], [-74.039, 40.701], [-74.041, 40.701]]] },
      { kind: "road", topM: 10.5, bottomM: 8.5, groundM: 5.7, rings: [[[-74.046, 40.699], [-74.044, 40.699], [-74.044, 40.701], [-74.046, 40.701]]] },
    ]);
  });

  it("loads only the tiles within reach, once each, and gives the same object until there are more", async () => {
    const { fetchFn, urls } = server();
    const source = await loadDeckSource("decks/", fetchFn);
    const [first, again] = await Promise.all([source.near(LEFT, 1000), source.near(LEFT, 1000)]);
    expect(urls).toEqual(["decks/index.json", `decks/12/1205/1540.json?v=${source.version}`]);
    expect(first.failedTiles).toBe(0);
    expect(again.data).toBe(first.data);
    expect((await source.near(around(-74.5), 1000)).data).toBe(first.data);
    const more = await source.near(MIDDLE, 1000);
    expect(tops(more.data.decks)).toEqual([10, 10.5, 20]);
    // It only grows, so going back changes nothing.
    expect((await source.near(LEFT, 1000)).data).toBe(more.data);
    expect(urls).toHaveLength(3);
    // About 6.6 km from the middle one.
    expect(await topsNear(source, { ...MIDDLE, east: -73.95 })).toEqual([10, 10.5, 20]);
    expect(tops((await source.near(MIDDLE, 8000)).data.decks)).toEqual([10, 10.5, 20, 30]);
  });

  it("has the decks in one order whatever order their tiles load in", async () => {
    const forward = await loadDeckSource("decks/", server().fetchFn);
    await forward.near(LEFT, 1000);
    const want = await forward.near(ALL, 1000);
    const { fetchFn, held } = server();
    let release = (): void => undefined;
    held.set("1205/1540", new Promise((resolve) => {
      release = resolve;
    }));
    const backward = await loadDeckSource("decks/", fetchFn);
    const all = backward.near(ALL, 1000);
    // Another area's plan isn't kept waiting, and has none of the held tile.
    expect(await topsNear(backward, MIDDLE)).toEqual([20, 30]);
    release();
    const got = await all;
    expect(got.data.decks).toEqual(want.data.decks);
    const sun = { azimuthDeg: 270, altitudeDeg: 1 };
    expect(decksForArea(got.data, ALL, sun, 1000)).toEqual(decksForArea(want.data, ALL, sun, 1000));
    expect(decksForArea(got.data, LEFT, sun, 1000).map(({ topM }) => topM)).toEqual([10, 10.5]);
  });

  it("counts a tile that fails, and tries it again", async () => {
    const { fetchFn, failing } = server();
    failing.add("1206/1540");
    const source = await loadDeckSource("decks/", fetchFn);
    const partial = await source.near(ALL, 1000);
    expect([partial.failedTiles, tops(partial.data.decks)]).toEqual([1, [10, 10.5, 30]]);
    const still = await source.near(ALL, 1000);
    expect(still.failedTiles).toBe(1);
    expect(still.data).toBe(partial.data);
    expect((await source.near(LEFT, 1000)).failedTiles).toBe(0);
    failing.clear();
    const whole = await source.near(ALL, 1000);
    expect([whole.failedTiles, tops(whole.data.decks)]).toEqual([0, [10, 10.5, 20, 30]]);
    expect(whole.data).not.toBe(partial.data);
  });

  it("refuses a tile of another release", async () => {
    const { fetchFn, files } = server();
    files.set("1206/1540", encode("1206/1540", [square(-73.96, 40.7, 42)]));
    let mismatches = 0;
    const source = await loadDeckSource("decks/", fetchFn, () => {
      mismatches += 1;
    });
    const { data, failedTiles } = await source.near(MIDDLE, 1000);
    expect([failedTiles, data.decks.length, mismatches]).toEqual([1, 0, 1]);
  });
});
