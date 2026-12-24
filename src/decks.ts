import Flatbush from "flatbush";
import type { LocalProjection } from "./projection";
import { makePiece, type MetricRing, type ShadowPiece } from "./shadow";
import type { SunPosition } from "./sun";
import { fetchManifest, type Bounds, type Fetch } from "./tileSource";

/**
 * The decks of viaducts and bridges: elevated tracks, highways, and footbridges,
 * from `pipeline/deck_build.py` (`data/decks/decks.json`), cut into pieces of one height each.
 * A deck is a slab in the air, so unlike a building's its shadow is apart from it,
 * and the ground right under it can be in the sun.
 */

export type DeckKind = "road" | "rail" | "foot";
const DECK_KINDS: readonly DeckKind[] = ["road", "rail", "foot"];

/** A deck's depth with the beams under it, in meters. */
const DECK_THICKNESS_M: Readonly<Record<DeckKind, number>> = { road: 2, rail: 2, foot: 1 };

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

export interface DeckData {
  version: string;
  decks: Deck[];
  /** R-tree over the decks' boxes, in degrees; null when there are none. */
  index: Flatbush | null;
  highestM: number;
}

function isPoint(value: unknown): value is [number, number] {
  return Array.isArray(value) && value.length === 2 && value.every((v) => typeof v === "number" && Number.isFinite(v));
}

function isRing(value: unknown): value is Array<[number, number]> {
  return Array.isArray(value) && value.length >= 3 && value.every(isPoint);
}

function parseDeck(value: unknown): Deck {
  if (Array.isArray(value)) {
    const [kindIndex, topM, groundM, rings] = value as unknown[];
    const kind = typeof kindIndex === "number" ? DECK_KINDS[kindIndex] : undefined;
    if (kind !== undefined && typeof topM === "number" && Number.isFinite(topM) && typeof groundM === "number" && Number.isFinite(groundM)
      && Array.isArray(rings) && rings.length > 0 && rings.every(isRing)) {
      return { kind, topM, bottomM: topM - DECK_THICKNESS_M[kind], groundM, rings };
    }
  }
  throw new Error("decks: not a deck");
}

/** Read `decks.json`; throws on anything unexpected. */
export function parseDeckData(json: unknown, version = ""): DeckData {
  if (typeof json !== "object" || json === null || !("format" in json) || json.format !== "decks1"
    || !("kinds" in json) || JSON.stringify(json.kinds) !== JSON.stringify(DECK_KINDS)
    || !("decks" in json) || !Array.isArray(json.decks)) {
    throw new Error("not a decks file");
  }
  const decks = json.decks.map(parseDeck);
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
  return { version, decks, index, highestM };
}

/** Fetch and read `<dataUrl>decks.json`. */
export async function loadDeckData(dataUrl: string, fetchFn: Fetch = (url, init) => fetch(url, init)): Promise<DeckData> {
  const { text, version } = await fetchManifest(dataUrl, fetchFn, "decks.json");
  return parseDeckData(JSON.parse(text), version);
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
  const perDegree = 111_195;
  const east = Math.sin(azimuth) / (perDegree * Math.cos((area.south * Math.PI) / 180));
  const north = Math.cos(azimuth) / perDegree;
  const reachM = lengthOf(data.highestM);
  const found = data.index.search(
    area.west + Math.min(0, reachM * east),
    area.south + Math.min(0, reachM * north),
    area.east + Math.max(0, reachM * east),
    area.north + Math.max(0, reachM * north),
  );
  // In the file's order, so that a plan doesn't depend on the R-tree's.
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

/** The decks over or under a point that a path can be on: not the tracks. */
export function decksAt(data: DeckData, lng: number, lat: number): Deck[] {
  return (data.index?.search(lng, lat, lng, lat) ?? [])
    .map((i) => data.decks[i] as Deck)
    .filter((deck) => deck.kind !== "rail" && insideRings(lng, lat, deck.rings));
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
