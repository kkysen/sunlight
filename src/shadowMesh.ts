import earcut from "earcut";
import type { Building } from "./buildings";
import { buildingBaseReader } from "./ground";
import { hillShadow, wallLandings } from "./landedShadow";
import { createProjection, EARTH_RADIUS_M, type LocalProjection, type MetricPoint } from "./projection";
import { buildingFootprint, isSunUp, shadowDirection, shadowOffset, twiceArea, type MetricRing } from "./shadow";
import type { SunPosition } from "./sun";
import { TerrainShadow } from "./terrainShadow";
import type { TerrainField } from "./terrainTiles";
import type { Bounds } from "./tileSource";
import { landedRing, treeShadows, treeSun } from "./treeShadow";
import type { Tree } from "./treeTiles";
import { latToGrid, lngToGrid } from "./walkGraph";

/**
 * Shadows as triangles for the graphics card to draw (`src/shadowGl.ts`).
 * They overlap freely, since it keeps the darkest shade at each pixel, so nothing is merged here.
 */

/** Triangles with one shade, a run of a {@link ShadowMesh}'s indices. */
export interface ShadeRange {
  /** Share of the full building shade, from 0 to 1. */
  shade: number;
  start: number;
  count: number;
  /** Whether these are the buildings' footprints. */
  roofs: boolean;
}

export interface ShadowMesh {
  /** The point the positions are relative to. */
  refLng: number;
  refLat: number;
  /** `x, y` of each vertex: Web Mercator east and north, scaled to be meters at the reference point. */
  positions: Float32Array<ArrayBuffer>;
  /** Three vertices per triangle. */
  indices: Uint32Array<ArrayBuffer>;
  ranges: ShadeRange[];
}

/** Collects triangles, given in the local meters of `projection`. */
export class MeshBuilder {
  private positions = new Float32Array(1 << 16);
  private indices = new Uint32Array(1 << 16);
  private vertexCount = 0;
  private indexCount = 0;
  private readonly ranges: ShadeRange[] = [];
  /** Factors of the square and cube of the distance north in Web Mercator's stretch around the reference point. */
  private readonly square: number;
  private readonly cube: number;

  constructor(private readonly projection: LocalProjection) {
    const tan = Math.tan((projection.refLat * Math.PI) / 180);
    this.square = tan / (2 * EARTH_RADIUS_M);
    this.cube = (1 + 2 * tan * tan) / (6 * EARTH_RADIUS_M ** 2);
  }

  /** Give everything added since the last call this shade. */
  endRange(shade: number, roofs = false): void {
    const last = this.ranges[this.ranges.length - 1];
    const start = last === undefined ? 0 : last.start + last.count;
    if (this.indexCount > start) {
      this.ranges.push({ shade, start, count: this.indexCount - start, roofs });
    }
  }

  /** Add a vertex and return its index. The series is within 1 cm of Web Mercator 50 km from the reference point. */
  vertex(x: number, y: number): number {
    if (2 * this.vertexCount + 2 > this.positions.length) {
      const grown = new Float32Array(2 * this.positions.length);
      grown.set(this.positions);
      this.positions = grown;
    }
    this.positions[2 * this.vertexCount] = x;
    this.positions[2 * this.vertexCount + 1] = y + y * y * (this.square + y * this.cube);
    return this.vertexCount++;
  }

  triangle(a: number, b: number, c: number): void {
    if (this.indexCount + 3 > this.indices.length) {
      const grown = new Uint32Array(2 * this.indices.length);
      grown.set(this.indices);
      this.indices = grown;
    }
    this.indices[this.indexCount++] = a;
    this.indices[this.indexCount++] = b;
    this.indices[this.indexCount++] = c;
  }

  convex(ring: MetricRing): void {
    const first = this.vertexCount;
    for (const [x, y] of ring) {
      this.vertex(x, y);
    }
    for (let i = 2; i < ring.length; i++) {
      this.triangle(first, first + i - 1, first + i);
    }
  }

  /** A polygon of any shape: its outer ring, then its holes. */
  polygon(rings: readonly MetricRing[]): void {
    const first = this.vertexCount;
    const coords: number[] = [];
    const holes: number[] = [];
    for (const [r, ring] of rings.entries()) {
      if (r > 0) {
        holes.push(coords.length / 2);
      }
      for (const [x, y] of ring) {
        coords.push(x, y);
        this.vertex(x, y);
      }
    }
    const triangles = earcut(coords, holes);
    for (let i = 0; i < triangles.length; i += 3) {
      this.triangle(first + (triangles[i] as number), first + (triangles[i + 1] as number), first + (triangles[i + 2] as number));
    }
  }

  build(): ShadowMesh {
    return {
      refLng: this.projection.refLng,
      refLat: this.projection.refLat,
      positions: this.positions.slice(0, 2 * this.vertexCount),
      indices: this.indices.slice(0, this.indexCount),
      ranges: this.ranges,
    };
  }
}

/** The projection for the shadows drawn over `area`: around its middle. */
export function areaProjection(area: Bounds): LocalProjection {
  return createProjection((area.west + area.east) / 2, (area.south + area.north) / 2);
}

/**
 * Add each building's footprint, as one range, then the shadow of every wall facing away from the sun, which must be up.
 * (The other walls add nothing: their shadow first falls on the building, and leaves it through these.)
 * With `terrain`, a wall's shadow ends where it lands, and without it, or on unknown ground, it's as on flat ground.
 */
export function addBuildingShadows(
  mesh: MeshBuilder,
  buildings: readonly Building[],
  sun: SunPosition,
  projection: LocalProjection,
  maxShadowLengthM: number,
  terrain: { field: TerrainField; shadow: TerrainShadow } | null,
): void {
  const [dx, dy] = shadowDirection(sun);
  const baseOf = terrain === null ? null : buildingBaseReader(terrain.field);
  const footprints: Array<{ building: Building; rings: readonly MetricRing[] }> = [];
  for (const building of buildings) {
    const footprint = buildingFootprint(building, projection);
    if (footprint !== null) {
      mesh.polygon(footprint.rings);
      footprints.push({ building, rings: footprint.rings });
    }
  }
  mesh.endRange(1, true);
  for (const { building, rings } of footprints) {
    const flatM = Math.hypot(...shadowOffset(building.heightM, sun, maxShadowLengthM));
    const baseM = baseOf === null ? Number.NaN : baseOf(building);
    const roofM = baseM + building.heightM;
    const landing = terrain?.shadow;
    const reachAt = landing === undefined || !Number.isFinite(baseM)
      ? null
      : (x: number, y: number): number => {
        const [lng, lat] = projection.unproject(x, y);
        return landing.landingM(lngToGrid(lng), latToGrid(lat), roofM, maxShadowLengthM, baseM);
      };
    for (const [r, ring] of rings.entries()) {
      // With the building on the left, so that one side of every wall is known to be outdoors.
      const outdoors = (twiceArea(ring) > 0) === (r === 0) ? 1 : -1;
      let a = ring[ring.length - 1] as MetricPoint;
      for (const b of ring) {
        const alongX = b[0] - a[0];
        const alongY = b[1] - a[1];
        if (outdoors * (alongX * dy - alongY * dx) < 0) {
          const landings = reachAt === null ? [{ w: 0, reachM: flatM }, { w: 1, reachM: flatM }] : wallLandings(a, b, reachAt);
          let near = -1;
          let far = -1;
          for (const { w, reachM } of landings) {
            const x = a[0] + w * alongX;
            const y = a[1] + w * alongY;
            const nextNear = mesh.vertex(x, y);
            const nextFar = mesh.vertex(x + reachM * dx, y + reachM * dy);
            if (near >= 0) {
              mesh.triangle(near, far, nextNear);
              mesh.triangle(far, nextFar, nextNear);
            }
            near = nextNear;
            far = nextFar;
          }
        }
        a = b;
      }
    }
  }
}

/** What {@link shadowMesh} draws, all of it reaching `area`. */
export interface ShadowScene {
  buildings: readonly Building[];
  trees: readonly Tree[];
  sun: SunPosition;
  /** The date the trees' leaves are for. */
  date: Date;
  /** The ground, or null to draw as on flat ground. */
  field: TerrainField | null;
  area: Bounds;
  maxShadowLengthM: number;
}

/** Building shade is 1, and a tree's is `treeShade` times the share of sun it blocks. The sun must be up. */
export function shadowMesh(scene: ShadowScene, treeShade: number): ShadowMesh {
  const { buildings, trees, sun, date, field, area, maxShadowLengthM } = scene;
  const projection = areaProjection(area);
  const mesh = new MeshBuilder(projection);
  if (!isSunUp(sun)) {
    return mesh.build();
  }
  const terrain = field === null ? null : { field, shadow: new TerrainShadow(field, sun, maxShadowLengthM, projection) };
  addBuildingShadows(mesh, buildings, sun, projection, maxShadowLengthM, terrain);
  if (terrain !== null) {
    for (const polygon of hillShadow(terrain.shadow, projection, area)) {
      mesh.polygon(polygon);
    }
  }
  mesh.endRange(1);
  const shadows = treeShadows(trees, projection, sun, date, maxShadowLengthM);
  const shared = treeSun(sun);
  for (const opacity of new Set(shadows.map((shadow) => shadow.opacity))) {
    for (const [i, shadow] of shadows.entries()) {
      if (shadow.opacity === opacity) {
        const ring = shadow.piece.rings[0] as MetricRing;
        mesh.convex(terrain === null
          ? ring
          : landedRing(ring, trees[i] as Tree, terrain.field, terrain.shadow, projection, shared, maxShadowLengthM));
      }
    }
    mesh.endRange(treeShade * opacity);
  }
  return mesh.build();
}
