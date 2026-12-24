import { describe, expect, it } from "vitest";
import type { Building } from "./buildings";
import { createProjection, type MetricPoint } from "./projection";
import { meshMatrix } from "./shadowGl";
import { MeshBuilder, shadowMesh, type ShadowScene } from "./shadowMesh";
import { insideRings, pointInShadow, random, SHAPES, SUNS, toBuilding } from "./shadowReference";
import { projection, rectangle } from "./testBuildings";
import { shadeAt } from "./testShadowMesh";
import { treeShadowPiece } from "./treeShadow";
import type { Tree } from "./treeTiles";

const [west, south] = projection.unproject(-300, -300);
const [east, north] = projection.unproject(300, 300);

function scene(buildings: readonly Building[], trees: readonly Tree[] = []): Omit<ShadowScene, "sun"> {
  return { buildings, trees, date: new Date("2026-06-21T13:00:00-04:00"), field: null, area: { west, south, east, north }, maxShadowLengthM: 1000 };
}

/** Points 1 m around `(x, y)`. */
function around(x: number, y: number): MetricPoint[] {
  return Array.from({ length: 8 }, (_, k) => [x + Math.cos((k * Math.PI) / 4), y + Math.sin((k * Math.PI) / 4)]);
}

describe("shadowMesh", () => {
  it("covers the points the reference puts in shadow, whichever way a footprint winds", () => {
    const next = random(777);
    for (const shape of SHAPES) {
      const building = toBuilding(shape);
      const reversed = { ...building, rings: building.rings.map((ring) => [...ring].reverse()) };
      for (const sun of SUNS) {
        const meshes = [building, reversed].map((one) => shadowMesh({ ...scene([one]), sun }, 1));
        let mismatches = 0;
        for (let i = 0; i < 1500; i++) {
          const point: MetricPoint = [(next() - 0.5) * 160, (next() - 0.5) * 160];
          const want = pointInShadow(point, shape, sun);
          mismatches += meshes.filter((mesh) => shadeAt(mesh, ...point) > 0 !== want).length;
        }
        // Points within a hair of an edge may differ; anything beyond that is a real error.
        expect(mismatches, `${shape.name} ${JSON.stringify(sun)}`).toBeLessThanOrEqual(4);
      }
    }
  });

  it("caps long shadows", () => {
    const { positions } = shadowMesh({ ...scene([rectangle(-5, -5, 5, 5, 10)]), sun: { azimuthDeg: 180, altitudeDeg: 0.01 }, maxShadowLengthM: 100 }, 1);
    expect(Math.max(...positions.filter((_, i) => i % 2 === 1))).toBeCloseTo(105, 2);
  });

  it("shades trees by the sun they block, under the buildings' full shade", () => {
    const next = random(5);
    const trees = Array.from({ length: 200 }, (_, i): Tree => {
      const [lng, lat] = projection.unproject(-80 + 160 * next(), -80 + 160 * next());
      return { lng, lat, radiusM: 2 + 4 * next(), baseM: 2 + next(), topM: 6 + 14 * next(), evergreen: i % 4 === 0 };
    });
    const shape = SHAPES[1];
    const sun = { azimuthDeg: 130, altitudeDeg: 25 };
    if (shape === undefined) {
      throw new Error("no shape");
    }
    const winter = { ...scene([toBuilding(shape)], trees), date: new Date("2026-12-24T12:00:00-05:00"), sun };
    const crowns = trees.map((tree) => ({ rings: treeShadowPiece(tree, projection, sun, 1000).rings, shade: (2 / 3) * (tree.evergreen ? 0.95 : 0.5) }));
    const want = ([x, y]: MetricPoint): number => (pointInShadow([x, y], shape, sun)
      ? 1
      : crowns.reduce((darkest, { rings, shade }) => (shade > darkest && insideRings(x, y, rings) ? shade : darkest), 0));
    const mesh = shadowMesh(winter, 2 / 3);
    const seen = new Map<number, number>();
    for (let i = 0; i < 3000; i++) {
      const point: MetricPoint = [-100 + 200 * next(), -100 + 200 * next()];
      const shade = want(point);
      if (around(...point).every((other) => want(other) === shade)) {
        seen.set(shade, (seen.get(shade) ?? 0) + 1);
        expect(shadeAt(mesh, ...point), point.join(", ")).toBeCloseTo(shade, 6);
      }
    }
    // Sun, bare crowns, evergreens, and the building.
    expect(seen.size).toBe(4);
    expect(Math.min(...seen.values())).toBeGreaterThan(30);
  });

  it("marks the footprints, and has nothing with the sun down", () => {
    const one = scene([rectangle(-5, -5, 5, 5, 10)]);
    expect(shadowMesh({ ...one, sun: { azimuthDeg: 270, altitudeDeg: 30 } }, 1).ranges.map(({ roofs }) => roofs)).toEqual([true, false]);
    expect(shadowMesh({ ...one, sun: { azimuthDeg: 270, altitudeDeg: -1 } }, 1).ranges).toEqual([]);
  });
});

describe("meshMatrix", () => {
  // In New York, whose longitude is far from 0.
  const nyc = createProjection(-73.98, 40.75);

  it("puts a mesh's positions where Web Mercator has them, 8 km from its reference point", () => {
    const mesh = new MeshBuilder(nyc);
    const [lng, lat] = nyc.unproject(8000, -8000);
    mesh.vertex(8000, -8000);
    const { positions } = mesh.build();
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const matrix = meshMatrix(identity, nyc.refLng, nyc.refLat);
    const [x = 0, y = 0] = positions;
    // A meter is 3e-8 of the world's width here; the matrix itself is in single precision, good to about 1e-7.
    expect(Math.abs((matrix[0] ?? 0) * x + (matrix[12] ?? 0) - (lng / 360 + 0.5))).toBeLessThan(1.5e-7);
    const mercatorY = 0.5 - Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) / (2 * Math.PI);
    expect(Math.abs((matrix[5] ?? 0) * y + (matrix[13] ?? 0) - mercatorY)).toBeLessThan(1.5e-7);
  });
});
