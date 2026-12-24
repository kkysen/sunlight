import { describe, expect, it } from "vitest";
import type { Building } from "./buildings";
import { mergedLandedShadow } from "./landedShadow";
import { createProjection, type MetricPoint } from "./projection";
import { mergedShadow, type MergedShadow } from "./shadow";
import { meshMatrix } from "./shadowGl";
import { MeshBuilder, shadowMesh, type ShadowMesh, type ShadowScene } from "./shadowMesh";
import { insideRings, random } from "./shadowReference";
import type { SunPosition } from "./sun";
import { CELL_UNITS, decodeTerrainTile, TerrainField } from "./terrainTiles";
import { encodeTerrain, terrainGrid } from "./testTerrainTiles";
import { gridToLat, gridToLng, TILE_UNITS } from "./tiles";
import { mergedTreeShadows } from "./treeShadow";
import type { Tree } from "./treeTiles";
import { metersPerUnit } from "./walkGraph";

const TX = 9649;
const TY = 12315;
const CELLS = TILE_UNITS / CELL_UNITS;
const projection = createProjection(gridToLng((TX + 0.5) * TILE_UNITS), gridToLat((TY + 0.5) * TILE_UNITS));
const CELL_M = CELL_UNITS * metersPerUnit(projection.refLat);
const DATE = new Date("2026-06-21T13:00:00-04:00");
const TREE_SHADE = 2 / 3;

const rolling = new TerrainField([decodeTerrainTile(encodeTerrain(TX, TY, terrainGrid((row, col) => {
  const x = (col - 0.5 * CELLS) * CELL_M;
  const y = (0.5 * CELLS - row) * CELL_M;
  return Math.round(10 * (25 + 15 * Math.sin(x / 45) + 10 * Math.cos(y / 60 + x / 200)));
})))]);

const [west, south] = projection.unproject(-300, -300);
const [east, north] = projection.unproject(300, 300);
const area = { west, south, east, north };

/** Turned boxes, every third with a courtyard. */
function someBuildings(next: () => number): Building[] {
  return Array.from({ length: 25 }, (_, i) => {
    const [cx, cy, turn] = [-250 + 500 * next(), -250 + 500 * next(), Math.PI * next()];
    const [halfX, halfY] = [8 + 20 * next(), 8 + 10 * next()];
    const ring = (scale: number): Array<[number, number]> => ([[-1, -1], [1, -1], [1, 1], [-1, 1]] as const).map(([sx, sy]) => {
      const [x, y] = [scale * sx * halfX, scale * sy * halfY];
      return projection.unproject(cx + x * Math.cos(turn) - y * Math.sin(turn), cy + x * Math.sin(turn) + y * Math.cos(turn));
    });
    return { rings: i % 3 === 0 ? [ring(1), ring(0.6)] : [ring(1)], heightM: 5 + 40 * next() };
  });
}

function someTrees(next: () => number): Tree[] {
  return Array.from({ length: 200 }, (_, i) => {
    const [lng, lat] = projection.unproject(-250 + 500 * next(), -250 + 500 * next());
    return { lng, lat, radiusM: 2 + 4 * next(), baseM: 2 + next(), topM: 6 + 14 * next(), evergreen: i % 4 === 0 };
  });
}

/** The darkest shade at a point, as the graphics card keeps it. */
function shadeAt({ positions, indices, ranges }: ShadowMesh, x: number, y: number): number {
  let darkest = 0;
  for (const { shade, start, count } of ranges) {
    for (let i = start; shade > darkest && i < start + count; i += 3) {
      const [a, b, c] = [0, 1, 2].map((k): MetricPoint => {
        const at = 2 * (indices[i + k] ?? 0);
        return [positions[at] ?? 0, positions[at + 1] ?? 0];
      }) as [MetricPoint, MetricPoint, MetricPoint];
      const side = (p: MetricPoint, q: MetricPoint): number => (q[0] - p[0]) * (y - p[1]) - (q[1] - p[1]) * (x - p[0]);
      const [ab, bc, ca] = [side(a, b), side(b, c), side(c, a)];
      if ((ab >= 0 && bc >= 0 && ca >= 0) || (ab <= 0 && bc <= 0 && ca <= 0)) {
        darkest = shade;
      }
    }
  }
  return darkest;
}

describe("shadowMesh", () => {
  const suns: SunPosition[] = [
    { azimuthDeg: 270, altitudeDeg: 12.85 },
    { azimuthDeg: 130, altitudeDeg: 25 },
    { azimuthDeg: 215, altitudeDeg: 55 },
  ];

  for (const [name, field] of [["flat ground", null], ["rolling ground", rolling]] as const) {
    it(`covers what the merged shadows do on ${name}, away from the edges`, () => {
      const next = random(5);
      const scene = { buildings: someBuildings(next), trees: someTrees(next), date: DATE, field, area, maxShadowLengthM: 1000 };
      const options = { reference: { lng: projection.refLng, lat: projection.refLat }, maxShadowLengthM: 1000 };
      const seen = { sun: 0, tree: 0, building: 0 };
      for (const sun of suns) {
        const mesh = shadowMesh({ ...scene, sun }, TREE_SHADE);
        const merged: MergedShadow = field === null
          ? mergedShadow(scene.buildings, sun, options)
          : mergedLandedShadow(scene.buildings, sun, field, area, options);
        const layers = [
          ...mergedTreeShadows(scene.trees, sun, DATE, options, field).map(({ opacity, polygons }) => ({ shade: TREE_SHADE * opacity, polygons })),
          { shade: 1, polygons: merged.allShade ? [] : merged.polygons },
        ].map(({ shade, polygons }) => ({
          shade,
          polygons: polygons.map((rings) => rings.map((ring) => ring.map(([lng, lat]) => projection.project(lng, lat)))),
        }));
        const want = (x: number, y: number): number => Math.max(
          0,
          ...layers.filter(({ polygons }) => polygons.some((rings) => insideRings(x, y, rings))).map(({ shade }) => shade),
        );
        for (let i = 0; i < 1500; i++) {
          const x = -280 + 560 * next();
          const y = -280 + 560 * next();
          const shade = want(x, y);
          const edge = Array.from({ length: 8 }, (_, k) => want(x + Math.cos((k * Math.PI) / 4), y + Math.sin((k * Math.PI) / 4)))
            .some((other) => other !== shade);
          if (!edge) {
            seen[shade === 1 ? "building" : shade > 0 ? "tree" : "sun"]++;
            expect(shadeAt(mesh, x, y), `${x}, ${y} under a sun at ${sun.altitudeDeg}`).toBeCloseTo(shade, 6);
          }
        }
      }
      expect(Math.min(seen.sun, seen.building)).toBeGreaterThan(300);
      expect(seen.tree).toBeGreaterThan(50);
    });
  }

  it("marks the footprints, and has nothing with the sun down", () => {
    const next = random(9);
    const scene: ShadowScene = {
      buildings: someBuildings(next), trees: [], sun: suns[0] as SunPosition, date: DATE, field: null, area, maxShadowLengthM: 1000,
    };
    expect(shadowMesh(scene, TREE_SHADE).ranges.map(({ roofs }) => roofs)).toEqual([true, false]);
    expect(shadowMesh({ ...scene, sun: { azimuthDeg: 270, altitudeDeg: -1 } }, TREE_SHADE).ranges).toEqual([]);
  });
});

describe("meshMatrix", () => {
  it("puts a mesh's positions where Web Mercator has them, 8 km from its reference point", () => {
    const mesh = new MeshBuilder(projection);
    const [lng, lat] = projection.unproject(8000, -8000);
    mesh.vertex(8000, -8000);
    const { positions } = mesh.build();
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const matrix = meshMatrix(identity, projection.refLng, projection.refLat);
    const [x = 0, y = 0] = positions;
    // A meter is 3e-8 of the world's width here; the matrix itself is in single precision, good to about 1e-7.
    expect(Math.abs((matrix[0] ?? 0) * x + (matrix[12] ?? 0) - (lng / 360 + 0.5))).toBeLessThan(1.5e-7);
    const mercatorY = 0.5 - Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) / (2 * Math.PI);
    expect(Math.abs((matrix[5] ?? 0) * y + (matrix[13] ?? 0) - mercatorY)).toBeLessThan(1.5e-7);
  });
});
