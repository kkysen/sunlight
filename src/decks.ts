import Flatbush from "flatbush";
import type { LocalProjection } from "./projection";
import { makePiece, type MetricRing, type ShadowPiece } from "./shadow";
import type { SunPosition } from "./sun";
import { checkedDecoder, fetchManifest, intersects, type Bounds, type Fetch } from "./tileSource";

/**
 * The decks of viaducts and bridges: elevated tracks, highways, and footbridges,
 * from `pipeline/deckformat.py` (`data/decks/`), cut into pieces of one height each.
 * A deck is a slab in the air, so unlike a building's its shadow is apart from it,
 * and the ground right under it can be in the sun.
 */

/** A `beam` is a part of a bridge that isn't walked on: a block of its towers, trusses, or higher decks. */
export type DeckKind = "road" | "rail" | "foot" | "beam";
const DECK_KINDS: readonly DeckKind[] = ["road", "rail", "foot", "beam"];

/** A deck's depth with the beams under it, in meters. A `beam` has its own. */
const DECK_THICKNESS_M: Readonly<Record<Exclude<DeckKind, "beam">, number>> = { road: 2, rail: 2, foot: 1 };

export interface Deck {
  kind: DeckKind;
  /** Elevations, in meters, of its surface and of the bottom of its beams. */
  topM: number;
  bottomM: number;
  /** The ground's elevation under it, or the water's, for views drawn without the terrain. */
  groundM: number;
  /** `[0]` is the outer ring, the rest are holes, each of `[lng, lat]` (not closed). */
  rings: Array<Array<[lng: number, lat: number]>>;
}

/** The decks loaded so far. The same object is the same decks, so it can be part of a memo's key. */
export interface DeckData {
  /** In the order of the index's tiles, then of each tile's file, whatever order they loaded in. */
  decks: Deck[];
  /** R-tree over the decks' boxes, in degrees; null when there are none. */
  index: Flatbush | null;
  highestM: number;
}

/** A tile's line in `index.json`. */
interface DeckIndexTile extends Bounds {
  x: number;
  y: number;
  maxTopM: number;
  decks: number;
  bytes: number;
}

interface DeckTile extends Bounds {
  x: number;
  y: number;
  maxTopM: number;
  decks: Deck[];
}

const FORMAT = "decks3";
const DECK_ZOOM = 12;
/** Units per degree, per meter of a deck's top or a beam's bottom, and per meter of the ground under it. */
const DEGREE_UNITS = 1_000_000;
const TOP_UNITS = 2;
const GROUND_UNITS = 10;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const isInteger = (value: unknown): value is number => Number.isSafeInteger(value);

/** Read `index.json`, its tiles by `x` and then `y`; throws on anything unexpected. */
export function parseDeckIndex(json: unknown): DeckIndexTile[] {
  if (!isRecord(json) || json["format"] !== FORMAT || JSON.stringify(json["kinds"]) !== JSON.stringify(DECK_KINDS)
    || !Array.isArray(json["tiles"])) {
    throw new Error("not an index of decks");
  }
  return json["tiles"].map((tile: unknown): DeckIndexTile => {
    const field = (key: string): number => {
      const value = isRecord(tile) ? tile[key] : undefined;
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new Error(`deck index: ${key} is not a number`);
      }
      return value;
    };
    return {
      x: field("x"), y: field("y"),
      west: field("west"), south: field("south"), east: field("east"), north: field("north"),
      maxTopM: field("maxTopM"), decks: field("decks"), bytes: field("bytes"),
    };
  }).sort((a, b) => a.x - b.x || a.y - b.y);
}

/** Read a tile's file; throws on anything unexpected. */
export function decodeDeckTile(data: Uint8Array): DeckTile {
  const json: unknown = JSON.parse(new TextDecoder().decode(data));
  if (!isRecord(json) || json["format"] !== FORMAT || !isInteger(json["x"]) || !isInteger(json["y"]) || !Array.isArray(json["decks"])) {
    throw new Error("not a tile of decks");
  }
  // Each point is from the one before, over the whole file.
  let lng = 0;
  let lat = 0;
  const readRing = (flat: unknown): Array<[number, number]> => {
    if (!Array.isArray(flat) || flat.length < 6 || flat.length % 2 !== 0 || !flat.every(isInteger)) {
      throw new Error("decks: not a ring");
    }
    const ring: Array<[number, number]> = [];
    for (let i = 0; i < flat.length; i += 2) {
      lng += flat[i] as number;
      lat += flat[i + 1] as number;
      ring.push([lng / DEGREE_UNITS, lat / DEGREE_UNITS]);
    }
    return ring;
  };
  const tile: DeckTile = {
    x: json["x"], y: json["y"], west: Infinity, south: Infinity, east: -Infinity, north: -Infinity, maxTopM: -Infinity, decks: [],
  };
  for (const row of json["decks"] as unknown[]) {
    const [kindIndex, top, ground, flatRings, bottom] = Array.isArray(row) ? row as unknown[] : [];
    const kind = isInteger(kindIndex) ? DECK_KINDS[kindIndex] : undefined;
    if (kind === undefined || !isInteger(top) || !isInteger(ground) || !Array.isArray(flatRings) || flatRings.length === 0
      || (kind === "beam" ? !isInteger(bottom) || bottom >= top : bottom !== undefined)) {
      throw new Error("decks: not a deck");
    }
    const topM = top / TOP_UNITS;
    const bottomM = kind === "beam" ? (bottom as number) / TOP_UNITS : topM - DECK_THICKNESS_M[kind];
    const rings = flatRings.map(readRing);
    const { minX, minY, maxX, maxY } = makePiece(rings);
    tile.west = Math.min(tile.west, minX);
    tile.south = Math.min(tile.south, minY);
    tile.east = Math.max(tile.east, maxX);
    tile.north = Math.max(tile.north, maxY);
    tile.maxTopM = Math.max(tile.maxTopM, topM);
    tile.decks.push({ kind, topM, bottomM, groundM: ground / GROUND_UNITS, rings });
  }
  return tile;
}

/** Index decks to be searched, in the order given. */
export function indexDecks(decks: Deck[]): DeckData {
  let index: Flatbush | null = null;
  let highestM = -Infinity;
  if (decks.length > 0) {
    index = new Flatbush(decks.length);
    for (const deck of decks) {
      highestM = Math.max(highestM, deck.topM);
      const { minX, minY, maxX, maxY } = makePiece(deck.rings);
      index.add(minX, minY, maxX, maxY);
    }
    index.finish();
  }
  return { decks, index, highestM };
}

/** Meters in a degree of latitude. */
const METERS_PER_DEGREE = 111_195;

/**
 * One release's decks, loaded a tile at a time and kept from then on:
 * all of both cities' are a few megabytes, and dropping some would change the {@link DeckData} that plans are kept for.
 */
export class DeckSource {
  /** By `<x>/<y>`. */
  private readonly loaded = new Map<string, Deck[]>();
  private readonly loading = new Map<string, Promise<void>>();
  /** All of `loaded`, indexed when it had `dataTiles` tiles. */
  private data = indexDecks([]);
  private dataTiles = 0;

  constructor(
    private readonly tiles: readonly DeckIndexTile[],
    readonly version: string,
    /** Fetch and check a tile, or reject. */
    private readonly fetchTile: (x: number, y: number) => Promise<DeckTile>,
  ) {}

  /**
   * Load every tile with a deck within `reachM` of `area`, whatever way the sun is, and give all the decks loaded so far,
   * the same object as the last time if no more were.
   * Never rejects: `failedTiles` of those near `area` couldn't be loaded, and are tried again the next time.
   */
  async near(area: Bounds, reachM: number): Promise<{ data: DeckData; failedTiles: number }> {
    const dLat = reachM / METERS_PER_DEGREE;
    const dLng = dLat / Math.cos((Math.max(Math.abs(area.south), Math.abs(area.north)) * Math.PI) / 180);
    const reached = { west: area.west - dLng, south: area.south - dLat, east: area.east + dLng, north: area.north + dLat };
    const wanted = this.tiles.filter((tile) => intersects(tile, reached));
    const results = await Promise.allSettled(wanted.map(({ x, y }) => this.load(x, y)));
    if (this.dataTiles !== this.loaded.size) {
      this.data = indexDecks(this.tiles.flatMap(({ x, y }) => this.loaded.get(`${x}/${y}`) ?? []));
      this.dataTiles = this.loaded.size;
    }
    return { data: this.data, failedTiles: results.filter(({ status }) => status === "rejected").length };
  }

  /** Load a tile unless it's loaded, sharing a load already going. */
  private load(x: number, y: number): Promise<void> {
    const key = `${x}/${y}`;
    if (this.loaded.has(key)) {
      return Promise.resolve();
    }
    let loading = this.loading.get(key);
    if (loading === undefined) {
      loading = this.fetchTile(x, y)
        .then(({ decks }) => {
          this.loaded.set(key, decks);
        })
        .finally(() => {
          this.loading.delete(key);
        });
      this.loading.set(key, loading);
    }
    return loading;
  }
}

/**
 * Fetch and read `<dataUrl>index.json`, and set up loading its tiles, `<dataUrl>12/<x>/<y>.json?v=<version>`.
 * A tile that disagrees with the index isn't used, and calls `onMismatch` (see `checkedDecoder` in `src/tileSource.ts`).
 */
export async function loadDeckSource(
  dataUrl: string,
  fetchFn: Fetch = (url, init) => fetch(url, init),
  onMismatch?: () => void,
): Promise<DeckSource> {
  const { text, version } = await fetchManifest(dataUrl, fetchFn, "index.json");
  const tiles = parseDeckIndex(JSON.parse(text));
  const decode = checkedDecoder(
    tiles,
    decodeDeckTile,
    (tile, entry) => tile.decks.length === entry.decks && tile.maxTopM === entry.maxTopM
      && tile.west === entry.west && tile.south === entry.south && tile.east === entry.east && tile.north === entry.north,
    onMismatch,
  );
  return new DeckSource(tiles, version, async (x, y) => {
    const response = await fetchFn(`${dataUrl}${DECK_ZOOM}/${x}/${y}.json?v=${version}`);
    if (!response.ok) {
      throw new Error(`deck tile ${x}/${y}: HTTP ${response.status}`);
    }
    return decode(new Uint8Array(await response.arrayBuffer()), x, y);
  });
}

/** The lowest water beside the city, in meters, below which no shadow is followed. */
const LOWEST_M = -2;

/** The decks whose shadows can reach `area`, whose lowest ground is `floorM`, no longer than `maxShadowLengthM`. The sun must be up. */
export function decksForArea(data: DeckData, area: Bounds, sun: SunPosition, maxShadowLengthM: number, floorM = LOWEST_M): Deck[] {
  if (data.index === null) {
    return [];
  }
  const tan = Math.tan((sun.altitudeDeg * Math.PI) / 180);
  const lengthOf = (topM: number): number => Math.min(maxShadowLengthM, Math.max(0, topM - floorM) / tan);
  // A deck `(east, north)` of a point, toward the sun, shades it.
  const azimuth = (sun.azimuthDeg * Math.PI) / 180;
  const east = Math.sin(azimuth) / (METERS_PER_DEGREE * Math.cos((area.south * Math.PI) / 180));
  const north = Math.cos(azimuth) / METERS_PER_DEGREE;
  const reachM = lengthOf(data.highestM);
  const found = data.index.search(
    area.west + Math.min(0, reachM * east),
    area.south + Math.min(0, reachM * north),
    area.east + Math.max(0, reachM * east),
    area.north + Math.max(0, reachM * north),
  );
  // In the decks' order, so that a plan doesn't depend on the R-tree's, nor on what else is loaded.
  return found.sort((a, b) => a - b).map((i) => data.decks[i] as Deck).filter((deck) => {
    const lengthM = lengthOf(deck.topM);
    const { minX, minY, maxX, maxY } = makePiece(deck.rings);
    return minX <= area.east + Math.max(0, lengthM * east) && maxX >= area.west + Math.min(0, lengthM * east)
      && minY <= area.north + Math.max(0, lengthM * north) && maxY >= area.south + Math.min(0, lengthM * north);
  });
}

function insideRings(x: number, y: number, rings: Deck["rings"]): boolean {
  let inside = false;
  for (const ring of rings) {
    let [px, py] = ring[ring.length - 1] ?? [0, 0];
    for (const [cx, cy] of ring) {
      if (py > y !== cy > y && x < ((cx - px) * (y - py)) / (cy - py) + px) {
        inside = !inside;
      }
      px = cx;
      py = cy;
    }
  }
  return inside;
}

/** Whether the map draws a deck over the ground, and a path can be on it: a road's or a footbridge's, not tracks or beams. */
export function isWalked(deck: Deck): boolean {
  return deck.kind === "road" || deck.kind === "foot";
}

/** The decks over or under a point that a path can be on, in the decks' order. */
export function decksAt(data: DeckData, lng: number, lat: number): Deck[] {
  return (data.index?.search(lng, lat, lng, lat) ?? [])
    .sort((a, b) => a - b)
    .map((i) => data.decks[i] as Deck)
    .filter((deck) => isWalked(deck) && insideRings(lng, lat, deck.rings));
}

const outlines = new WeakMap<Deck, { refLng: number; refLat: number; piece: ShadowPiece }>();

/** A deck's outline in local meters: the same object each time for the same origin, as a route's slices share it. */
export function deckOutline(deck: Deck, projection: LocalProjection): ShadowPiece {
  const { refLng, refLat } = projection;
  const known = outlines.get(deck);
  if (known !== undefined && known.refLng === refLng && known.refLat === refLat) {
    return known.piece;
  }
  const piece = makePiece(deck.rings.map((ring): MetricRing => ring.map(([lng, lat]) => projection.project(lng, lat))));
  outlines.set(deck, { refLng, refLat, piece });
  return piece;
}
