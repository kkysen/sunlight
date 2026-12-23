import { createProjection } from "./projection";
import { DEFAULT_MAX_SHADOW_LENGTH_M, isSunUp } from "./shadow";
import type { StreetCover } from "./streetCover";
import type { SunPosition } from "./sun";
import {
  checkedDecoder,
  dropM,
  fetchManifest,
  intersects,
  offsetDegrees,
  sweep,
  TILE_CACHE_CAPACITY,
  TileCache,
  tilesReaching,
  versionedTileFetcher,
  type Bounds,
  type Fetch,
  type ReachManifest,
  type ReachTerrain,
  type TileExtent,
  type TileGetter,
} from "./tileSource";
import { gridToLat, gridToLng, Reader, TILE_UNITS, TILE_ZOOM } from "./tiles";
import { EQUAL_AREA } from "./treeShadow";

/**
 * Street-tree tiles (`SLT1`, see `pipeline/TREES.md`): their decoder, manifest,
 * and which trees' shadows can reach an area.
 * `decodeTreeTile` is a line-by-line port of `pipeline/treeformat.py`'s `decode_tile`.
 */

/** One tree's crown: an ellipsoid over its trunk, from `baseM` up to `topM`. */
export interface Tree {
  lng: number;
  lat: number;
  radiusM: number;
  baseM: number;
  topM: number;
  /** Keeps its leaves or needles all year. */
  evergreen: boolean;
}

export interface DecodedTreeTile {
  x: number;
  y: number;
  trees: Tree[];
}

const MAGIC = [0x53, 0x4c, 0x54, 0x31];

/** Decode an `SLT1` tile. */
export function decodeTreeTile(data: Uint8Array): DecodedTreeTile {
  if (data.length < 4 || MAGIC.some((byte, i) => data[i] !== byte)) {
    throw new Error("not an SLT1 tile");
  }
  const r = new Reader(data);
  r.pos = 4;
  r.varint(); // zoom, always 15
  const x = r.varint();
  const y = r.varint();
  const count = r.varint();
  const originX = x * TILE_UNITS;
  const originY = y * TILE_UNITS;
  let cx = 0;
  let cy = 0;
  const trees: Tree[] = [];
  for (let i = 0; i < count; i++) {
    cx += r.svarint();
    cy += r.svarint();
    const radiusM = r.varint() / 10;
    const baseM = r.varint() / 10;
    const topM = baseM + r.varint() / 10;
    const kind = r.varint();
    if (kind > 1) {
      throw new Error(`unknown tree kind ${kind}`);
    }
    trees.push({
      lng: gridToLng(originX + cx),
      lat: gridToLat(originY + cy),
      radiusM,
      baseM,
      topM,
      evergreen: kind === 1,
    });
  }
  if (r.pos !== data.length) {
    throw new Error(`${data.length - r.pos} trailing bytes in SLT1 tile`);
  }
  return { x, y, trees };
}

/** One tile of the tree manifest: its content bounds, tree count, and size. */
export interface TreeManifestTile extends TileExtent {
  trees: number;
  bytes: number;
}

/** The parts of the tree manifest the app uses. */
export interface TreeManifest {
  /** The tallest treetop, in meters, which bounds how far a tree's shadow reaches. */
  maxTopM: number;
  /** The widest crown's radius, in meters. */
  maxRadiusM: number;
  tiles: TreeManifestTile[];
}

function numberField(record: object, key: string): number {
  const value: unknown = (record as Record<string, unknown>)[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`tree manifest: ${key} is not a number`);
  }
  return value;
}

/** Validate a parsed tree `manifest.json`; throws on anything this app can't read. */
export function parseTreeManifest(json: unknown): TreeManifest {
  if (typeof json !== "object" || json === null) {
    throw new Error("tree manifest: not an object");
  }
  const record = json as Record<string, unknown>;
  if (record["format"] !== "SLT1" || record["tileZoom"] !== TILE_ZOOM || record["coordZoom"] !== 31) {
    throw new Error("tree manifest: unsupported format");
  }
  const tiles = record["tiles"];
  if (!Array.isArray(tiles)) {
    throw new Error("tree manifest: tiles is not a list");
  }
  return {
    maxTopM: numberField(json, "maxTopM"),
    maxRadiusM: numberField(json, "maxRadiusM"),
    tiles: tiles.map((tile: unknown): TreeManifestTile => {
      if (typeof tile !== "object" || tile === null) {
        throw new Error("tree manifest: tile is not an object");
      }
      return {
        x: numberField(tile, "x"),
        y: numberField(tile, "y"),
        trees: numberField(tile, "trees"),
        bytes: numberField(tile, "bytes"),
        minX: numberField(tile, "minX"),
        minY: numberField(tile, "minY"),
        maxX: numberField(tile, "maxX"),
        maxY: numberField(tile, "maxY"),
      };
    }),
  };
}

/** The tree data of one release: its manifest, version, and tile cache. */
export interface TreeData {
  manifest: TreeManifest;
  /** The manifest's hash, appended to tile URLs as `?v=`. */
  version: string;
  tiles: TileCache<DecodedTreeTile>;
}

/**
 * Load the tree manifest under `dataUrl` (e.g. `/sunlight/data/trees/`),
 * fetching tiles as `<dataUrl>15/<x>/<y>.bin?v=<version>` like the building tiles.
 * Rejects when the manifest is missing or unreadable.
 */
export async function loadTreeData(
  dataUrl: string,
  fetchFn: Fetch = (url, init) => fetch(url, init),
  capacity: number = TILE_CACHE_CAPACITY,
  onMismatch?: () => void,
): Promise<TreeData> {
  const { text, version } = await fetchManifest(dataUrl, fetchFn);
  const manifest = parseTreeManifest(JSON.parse(text));
  const decode = checkedDecoder(manifest.tiles, decodeTreeTile, (tile, entry) => tile.trees.length === entry.trees, onMismatch);
  const tiles = new TileCache(versionedTileFetcher(dataUrl, version, fetchFn), capacity, decode);
  return { manifest, version, tiles };
}

/** Trees that can shade an area, and how many of the tiles needed couldn't be loaded. */
export interface AreaTrees {
  trees: Tree[];
  failedTiles: number;
}

/**
 * How far past its ellipse's box (the crown's box swept by the top's shadow, `lengthM`)
 * a tree's shadow polygon can reach, in meters, in any direction.
 * `treeShadowPiece` scales the ellipse by {@link EQUAL_AREA} about its center,
 * which moves a point by at most `EQUAL_AREA - 1` times the ellipse's longer half axis,
 * itself at most `radiusM + lengthM`.
 * At a 1 degree sun this is about 27 m for a 20 m tree with a 3 m crown;
 * the polygon's back end, toward the sun, then reaches about 10 m past the box.
 */
export function treeOvershootM(radiusM: number, lengthM: number): number {
  return (EQUAL_AREA - 1) * (radiusM + lengthM);
}

/**
 * The tree manifest as {@link tilesReaching} takes it: trees' tops stand in for the buildings' heights,
 * and each tile's content grows by the largest crown's {@link treeOvershootM}.
 */
export function treeReachManifest(trees: Pick<TreeData, "manifest">): ReachManifest {
  const { maxTopM, maxRadiusM, tiles } = trees.manifest;
  return { maxHeightM: maxTopM, tiles, slackM: (lengthM) => treeOvershootM(maxRadiusM, lengthM) };
}

/**
 * Fetch (or reuse) every tile reaching `area` and pick the trees whose shadows can reach it,
 * with `reach`, lengthened by the ground's drop from their trunk to the area's lowest ground,
 * and with `cover`, only those whose shadow may reach one of its streets.
 */
export async function treesForArea(
  data: { manifest: TreeManifest; tiles: TileGetter<DecodedTreeTile> },
  area: Bounds,
  sun: SunPosition,
  maxShadowLengthM: number = DEFAULT_MAX_SHADOW_LENGTH_M,
  reach?: ReachTerrain,
  cover?: StreetCover,
): Promise<AreaTrees> {
  if (!isSunUp(sun)) {
    return { trees: [], failedTiles: 0 };
  }
  const entries = tilesReaching(treeReachManifest(data), area, sun, maxShadowLengthM, reach);
  const results = await Promise.allSettled(entries.map((entry) => data.tiles.get(entry.x, entry.y)));
  const lat = (area.south + area.north) / 2;
  const tanAltitude = Math.tan((sun.altitudeDeg * Math.PI) / 180);
  const [unitLng, unitLat] = offsetDegrees(1, { ...sun, altitudeDeg: 45 }, Infinity, lat);
  const [lngPerM, latPerM] = createProjection(0, lat).unproject(1, 1);
  const latPerMeter = latPerM - lat;
  const trees: Tree[] = [];
  let failedTiles = 0;
  for (const result of results) {
    if (result.status === "rejected") {
      failedTiles += 1;
      continue;
    }
    const tile = result.value;
    const bases = reach?.treeBases(tile);
    for (let i = 0; i < tile.trees.length; i++) {
      const tree = tile.trees[i] as Tree;
      // The crown's box, swept by its top's shadow (the farthest any of the ellipse reaches),
      // grown by the polygon's overshoot (see `treeOvershootM`).
      const topM = bases === undefined ? tree.topM : tree.topM + dropM(bases[i] ?? NaN, reach);
      const length = Math.min(topM / tanAltitude, maxShadowLengthM);
      const halfM = tree.radiusM + treeOvershootM(tree.radiusM, length);
      const box: Bounds = {
        west: tree.lng - halfM * lngPerM,
        south: tree.lat - halfM * latPerMeter,
        east: tree.lng + halfM * lngPerM,
        north: tree.lat + halfM * latPerMeter,
      };
      if (intersects(sweep(box, [unitLng * length, unitLat * length]), area)
          && (cover === undefined || cover.reaches(box.west, box.south, box.east, box.north, length))) {
        trees.push(tree);
      }
    }
  }
  return { trees, failedTiles };
}
