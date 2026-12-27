import earcut from "earcut";
import Flatbush from "flatbush";
import type { Building } from "./buildings";
import { deckOutline, type Deck } from "./decks";
import { buildingBaseReader } from "./ground";
import { hillShadow, wallLandings } from "./landedShadow";
import { createProjection, EARTH_RADIUS_M, type LocalProjection, type MetricPoint } from "./projection";
import { buildingFootprint, HEADROOM_M, isSunUp, makePiece, shadowDirection, shadowOffset, twiceArea, type MetricRing, type ShadowPiece } from "./shadow";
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
  /** Whether they replace the shade drawn before them, rather than darken it. */
  replaces: boolean;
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
  endRange(shade: number, { roofs = false, replaces = false } = {}): void {
    const last = this.ranges[this.ranges.length - 1];
    const start = last === undefined ? 0 : last.start + last.count;
    if (this.indexCount > start) {
      this.ranges.push({ shade, start, count: this.indexCount - start, roofs, replaces });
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

  /** A polygon of any shape: its outer ring, then its holes. Its corners go where `place` puts them. */
  polygon(rings: readonly MetricRing[], place: (point: MetricPoint) => MetricPoint = (point) => point): void {
    const first = this.vertexCount;
    const coords: number[] = [];
    const holes: number[] = [];
    for (const [r, ring] of rings.entries()) {
      if (r > 0) {
        holes.push(coords.length / 2);
      }
      for (const [x, y] of ring) {
        coords.push(x, y);
        this.vertex(...place([x, y]));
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
  mesh.endRange(1, { roofs: true });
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

/** Decks' edges are cut at least this often, in meters, so that a long one's shadow follows the ground. */
const DECK_SAMPLE_M = 20;

function resampled(ring: MetricRing): MetricRing {
  const points: MetricRing = [];
  let a = ring[ring.length - 1] as MetricPoint;
  for (const b of ring) {
    const pieces = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / DECK_SAMPLE_M));
    for (let i = 1; i <= pieces; i++) {
      points.push([a[0] + ((b[0] - a[0]) * i) / pieces, a[1] + ((b[1] - a[1]) * i) / pieces]);
    }
    a = b;
  }
  return points;
}

/**
 * Add the shadows of viaducts' and bridges' decks: each one's underside moved along the shadows to where it lands,
 * and from there out to where its surface does.
 * With the sun so low that an underside's shadow would be past `maxShadowLengthM`, there is none.
 */
export function addDeckShadows(
  mesh: MeshBuilder,
  decks: readonly Deck[],
  sun: SunPosition,
  projection: LocalProjection,
  maxShadowLengthM: number,
  terrain: { shadow: TerrainShadow } | null,
): void {
  const [dx, dy] = shadowDirection(sun);
  const tan = Math.tan((sun.altitudeDeg * Math.PI) / 180);
  for (const deck of decks) {
    const landingOf = (heightM: number) => ([x, y]: MetricPoint): MetricPoint => {
      let reachM = Math.min(maxShadowLengthM, Math.max(0, heightM - deck.groundM) / tan);
      if (terrain !== null) {
        const [lng, lat] = projection.unproject(x, y);
        reachM = terrain.shadow.landingM(lngToGrid(lng), latToGrid(lat), heightM, maxShadowLengthM, deck.groundM);
      }
      return [x + reachM * dx, y + reachM * dy];
    };
    const under = landingOf(deck.bottomM);
    const over = landingOf(deck.topM);
    const rings = deckOutline(deck, projection).rings.map((ring) => (terrain === null ? ring : resampled(ring)));
    if (rings.some((ring) => ring.some(([x, y]) => {
      const [toX, toY] = under([x, y]);
      return Math.hypot(toX - x, toY - y) >= maxShadowLengthM - 0.01;
    }))) {
      continue;
    }
    mesh.polygon(rings, under);
    for (const ring of rings) {
      const last = ring[ring.length - 1] as MetricPoint;
      let near = mesh.vertex(...under(last));
      let far = mesh.vertex(...over(last));
      for (const point of ring) {
        const nextNear = mesh.vertex(...under(point));
        const nextFar = mesh.vertex(...over(point));
        mesh.triangle(near, far, nextNear);
        mesh.triangle(far, nextFar, nextNear);
        near = nextNear;
        far = nextFar;
      }
    }
  }
  mesh.endRange(1);
}

/**
 * Clear the surfaces of the roads' and footbridges' decks, `surfaces`, which the map draws over the ground,
 * and add the shadows that other decks above cast on each, where they fall at its own height.
 * A level at a time, from the lowest, so that a deck also covers the shadows on those under it.
 */
export function addDeckSurfaces(
  mesh: MeshBuilder,
  decks: readonly Deck[],
  surfaces: readonly Deck[],
  sun: SunPosition,
  projection: LocalProjection,
  maxShadowLengthM: number,
): void {
  if (surfaces.length === 0) {
    return;
  }
  const [dx, dy] = shadowDirection(sun);
  const tan = Math.tan((sun.altitudeDeg * Math.PI) / 180);
  const lower = [...surfaces].sort((a, b) => a.topM - b.topM);
  const outlines = lower.map((deck) => deckOutline(deck, projection));
  const boxes = new Flatbush(lower.length);
  for (const { minX, minY, maxX, maxY } of outlines) {
    boxes.add(minX, minY, maxX, maxY);
  }
  boxes.finish();
  /** Each one's level: 0, or one more than that of any it may be over. */
  const levels: number[] = [];
  for (const [i, { bottomM }] of lower.entries()) {
    const { minX, minY, maxX, maxY } = outlines[i] as ShadowPiece;
    let level = 0;
    // Those lower come first, so theirs are known.
    boxes.search(minX, minY, maxX, maxY, (j) => {
      if ((lower[j] as Deck).topM <= bottomM) {
        level = Math.max(level, (levels[j] ?? 0) + 1);
      }
      return false;
    });
    levels.push(level);
  }
  /** Per surface, the shadows on it, in convex pieces. */
  const cast: MetricRing[][] = lower.map(() => []);
  const lowestM = (lower[0] as Deck).topM;
  for (const deck of decks) {
    if (deck.bottomM < lowestM) {
      continue;
    }
    const outline = deckOutline(deck, projection);
    const farthestM = Math.min(maxShadowLengthM, (deck.topM - lowestM) / tan);
    let triangles: MetricRing[] | null = null;
    boxes.search(
      outline.minX + Math.min(0, farthestM * dx),
      outline.minY + Math.min(0, farthestM * dy),
      outline.maxX + Math.max(0, farthestM * dx),
      outline.maxY + Math.max(0, farthestM * dy),
      (i) => {
        const { topM } = lower[i] as Deck;
        const nearM = (deck.bottomM - topM) / tan;
        if (nearM < 0 || nearM >= maxShadowLengthM) {
          return false;
        }
        const farM = Math.min(maxShadowLengthM, (deck.topM - topM) / tan);
        const onto = outlines[i] as ShadowPiece;
        const [nearX, nearY, farX, farY] = [nearM * dx, nearM * dy, farM * dx, farM * dy];
        if (outline.maxX + Math.max(nearX, farX) < onto.minX || outline.minX + Math.min(nearX, farX) > onto.maxX
          || outline.maxY + Math.max(nearY, farY) < onto.minY || outline.minY + Math.min(nearY, farY) > onto.maxY) {
          return false;
        }
        const shadows = cast[i] as MetricRing[];
        const add = (ring: MetricRing): void => {
          if (ringOverlaps(ring, onto)) {
            shadows.push(ring);
          }
        };
        triangles ??= trianglesOf(outline.rings);
        for (const triangle of triangles) {
          add(triangle.map(([x, y]) => [x + nearX, y + nearY]));
        }
        // Only the sides facing away from the sun: what the others shade, the underside or these do too.
        for (const [r, ring] of outline.rings.entries()) {
          const outside = (twiceArea(ring) > 0) === (r === 0) ? 1 : -1;
          let [ax, ay] = ring[ring.length - 1] as MetricPoint;
          for (const [bx, by] of ring) {
            if (outside * ((bx - ax) * dy - (by - ay) * dx) < 0) {
              add([[ax + nearX, ay + nearY], [bx + nearX, by + nearY], [bx + farX, by + farY], [ax + farX, ay + farY]]);
            }
            [ax, ay] = [bx, by];
          }
        }
        return false;
      },
    );
  }
  const highest = Math.max(...levels);
  for (let level = 0; level <= highest; level++) {
    for (const [i, { rings }] of outlines.entries()) {
      if (levels[i] === level) {
        mesh.polygon(rings);
      }
    }
    mesh.endRange(0, { replaces: true });
    for (const [i, { rings }] of outlines.entries()) {
      const shadows = cast[i] as MetricRing[];
      if (levels[i] !== level || shadows.length === 0) {
        continue;
      }
      // A bridge's towers and trusses can cast tens of thousands of these on its road, most of them far from any one triangle.
      const shadowBoxes = new Flatbush(shadows.length);
      for (const shadow of shadows) {
        const { minX, minY, maxX, maxY } = makePiece([shadow]);
        shadowBoxes.add(minX, minY, maxX, maxY);
      }
      shadowBoxes.finish();
      for (const triangle of trianglesOf(rings)) {
        const box = makePiece([triangle]);
        // In their own order, so that the mesh doesn't depend on the R-tree's.
        const near = shadowBoxes.search(box.minX, box.minY, box.maxX, box.maxY).sort((a, b) => a - b);
        // Many overlap on a bridge with a higher deck: one that covers all of the triangle is enough.
        if (near.some((k) => covers(shadows[k] as MetricRing, triangle))) {
          mesh.convex(triangle);
          continue;
        }
        for (const k of near) {
          const shadow = shadows[k] as MetricRing;
          const shaded = ringOverlaps(shadow, box) ? clipToTriangle(shadow, triangle) : [];
          if (shaded.length >= 3) {
            mesh.convex(shaded);
          }
        }
      }
    }
    mesh.endRange(1);
  }
}

/** A polygon as triangles. */
function trianglesOf(rings: readonly MetricRing[]): MetricRing[] {
  const points = rings.flat();
  const holes: number[] = [];
  let count = 0;
  for (const ring of rings) {
    if (count > 0) {
      holes.push(count);
    }
    count += ring.length;
  }
  const corners = earcut(points.flat(), holes);
  const triangles: MetricRing[] = [];
  for (let i = 0; i < corners.length; i += 3) {
    triangles.push([0, 1, 2].map((k) => points[corners[i + k] as number] as MetricPoint));
  }
  return triangles;
}

/** The part of a convex ring inside a triangle, side by side; under 3 points when there is none. */
function clipToTriangle(ring: MetricRing, triangle: MetricRing): MetricRing {
  const turn = Math.sign(twiceArea(triangle));
  let kept = ring;
  for (let i = 0; i < 3; i++) {
    const [px, py] = triangle[i] as MetricPoint;
    const [qx, qy] = triangle[(i + 1) % 3] as MetricPoint;
    const inside = ([x, y]: MetricPoint): number => turn * ((qx - px) * (y - py) - (qy - py) * (x - px));
    const next: MetricRing = [];
    for (const [k, b] of kept.entries()) {
      const a = kept[(k + kept.length - 1) % kept.length] as MetricPoint;
      const [sideA, sideB] = [inside(a), inside(b)];
      if (sideA >= 0 !== sideB >= 0) {
        const w = sideA / (sideA - sideB);
        next.push([a[0] + w * (b[0] - a[0]), a[1] + w * (b[1] - a[1])]);
      }
      if (sideB >= 0) {
        next.push(b);
      }
    }
    kept = next;
  }
  return kept;
}

/** Whether all of a triangle is inside a convex ring that turns either way. */
function covers(ring: MetricRing, triangle: MetricRing): boolean {
  const turn = Math.sign(twiceArea(ring));
  let [ax, ay] = ring[ring.length - 1] as MetricPoint;
  for (const [bx, by] of ring) {
    for (const [x, y] of triangle) {
      if (turn * ((bx - ax) * (y - ay) - (by - ay) * (x - ax)) <= 0) {
        return false;
      }
    }
    [ax, ay] = [bx, by];
  }
  return true;
}

function ringOverlaps(ring: MetricRing, { minX, minY, maxX, maxY }: ShadowPiece): boolean {
  return ring.some(([x]) => x >= minX) && ring.some(([x]) => x <= maxX) && ring.some(([, y]) => y >= minY) && ring.some(([, y]) => y <= maxY);
}

/**
 * Whether each building may be under a deck that the map draws over the ground: a road's or a footbridge's, not one of tracks,
 * which are drawn as thin lines, with the street under them in view.
 * By their boxes, as only the part of the building that the deck covers is then cleared (see {@link shadowMesh}).
 */
function underDecks(buildings: readonly Building[], decks: readonly Deck[], field: TerrainField | null): (building: Building) => boolean {
  if (decks.length === 0 || buildings.length === 0) {
    return () => false;
  }
  const boxes = new Flatbush(decks.length);
  for (const deck of decks) {
    const { minX, minY, maxX, maxY } = makePiece(deck.rings);
    boxes.add(minX, minY, maxX, maxY);
  }
  boxes.finish();
  const baseOf = field === null ? null : buildingBaseReader(field);
  return (building) => {
    const { minX, minY, maxX, maxY } = makePiece(building.rings);
    return boxes.search(minX, minY, maxX, maxY, (i) => {
      const deck = decks[i] as Deck;
      const baseM = baseOf === null ? Number.NaN : baseOf(building);
      return (Number.isFinite(baseM) ? baseM : deck.groundM) + building.heightM - HEADROOM_M < deck.topM;
    }).length > 0;
  };
}

/** What {@link shadowMesh} draws, all of it reaching `area`. */
export interface ShadowScene {
  buildings: readonly Building[];
  trees: readonly Tree[];
  decks?: readonly Deck[];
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
  const decks = scene.decks ?? [];
  addDeckShadows(mesh, decks, sun, projection, maxShadowLengthM, terrain);
  // The map draws roads' and footbridges' decks over the ground, so the shade beneath them, and the buildings there,
  // are taken away, as they would look to be on them.
  const over = decks.filter((deck) => deck.kind !== "rail");
  const isUnder = underDecks(buildings, over, field);
  const under = new Set(buildings.filter(isUnder));
  addBuildingShadows(mesh, [...under], sun, projection, maxShadowLengthM, terrain);
  addDeckSurfaces(mesh, decks, over, sun, projection, maxShadowLengthM);
  addBuildingShadows(mesh, buildings.filter((building) => !under.has(building)), sun, projection, maxShadowLengthM, terrain);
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
