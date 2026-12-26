import { dataFetch } from "./firstView";
import { fetchManifest, type Fetch } from "./tileSource";

/**
 * Search of a whole city's places, from `pipeline/place_build.py` (`data/places/`).
 * It runs on the device: only the file for the first two letters of one word is downloaded,
 * so what's typed goes nowhere else.
 */

const FORMAT = "places1";
const DEGREE_UNITS = 100_000;
/** Words that no file is made for, as in `place_build.py`, and that a name needn't have: it's "High Line", not "the High Line". */
const SKIPPED_WORDS = new Set(["the", "of", "and", "at", "in", "on", "for", "to"]);
/** Words shorter than this must be spelled right. */
const MIN_FORGIVING = 5;

export interface IndexedPlace {
  name: string;
  /** Words of its other names. */
  also: string;
  kind: string;
  point: [lng: number, lat: number];
  notable: boolean;
}

/** The words of a name or a query, without case, accents, or apostrophes. `place_build.py` splits them the same way. */
export function searchWords(text: string): string[] {
  return text.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f'\u2019.]/g, "").split(/[^a-z0-9]+/).filter((word) => word !== "");
}

/** The words of a query that a name must have. */
export function queryWords(text: string): string[] {
  const typed = searchWords(text);
  const telling = typed.filter((word) => !SKIPPED_WORDS.has(word));
  return telling.length > 0 ? telling : typed;
}

/** Whether `typed` starts `word`, but for one letter wrong, missing, extra, or swapped with the next. */
function nearlyStarts(typed: string, word: string): boolean {
  let i = 0;
  while (i < typed.length && typed[i] === word[i]) {
    i += 1;
  }
  const rest = typed.slice(i);
  return i >= 2 && (word.startsWith(rest.slice(1), i + 1) || word.startsWith(rest, i + 1) || word.startsWith(rest.slice(1), i)
    || (rest[0] === word[i + 1] && rest[1] === word[i] && word.startsWith(rest.slice(2), i + 2)));
}

/** Whether each word typed starts one of a name's, in any order; `forgiving` lets each longer word have one mistake. */
export function matchesWords(typed: readonly string[], name: readonly string[], forgiving = false): boolean {
  return typed.length > 0 && typed.every((part) =>
    name.some((word) => word.startsWith(part) || (forgiving && part.length >= MIN_FORGIVING && nearlyStarts(part, word))));
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

export function parsePlaces(json: unknown): IndexedPlace[] {
  if (!isRecord(json) || json["format"] !== FORMAT || !Array.isArray(json["kinds"]) || !Array.isArray(json["places"])) {
    throw new Error("not a file of places");
  }
  const kinds = json["kinds"] as unknown[];
  let x = 0;
  let y = 0;
  return (json["places"] as unknown[]).map((row) => {
    const [name, kindIndex, dx, dy, notable, also = ""] = Array.isArray(row) ? row as unknown[] : [];
    const kind = typeof kindIndex === "number" ? kinds[kindIndex] : undefined;
    if (typeof name !== "string" || typeof kind !== "string" || !Number.isSafeInteger(dx) || !Number.isSafeInteger(dy) || typeof also !== "string") {
      throw new Error("places: not a place");
    }
    // Each is from the one before.
    x += dx as number;
    y += dy as number;
    return { name, also, kind, point: [x / DEGREE_UNITS, y / DEGREE_UNITS], notable: notable === 1 };
  });
}

/** Finds the places in a city, by its directory of `data/places/`, that have every word of a query. Rejects if they can't be loaded. */
export function placeIndex(dataUrl: string, fetchFn: Fetch = dataFetch): (city: string, query: string) => Promise<IndexedPlace[]> {
  const manifests = new Map<string, Promise<{ files: Set<string>; version: string }>>();
  const files = new Map<string, Promise<IndexedPlace[]>>();

  /** Shares a load, and forgets it if it fails, so that the next search tries again. */
  function once<T>(loads: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> {
    let loading = loads.get(key);
    if (loading === undefined) {
      loading = load();
      loads.set(key, loading);
      loading.catch(() => loads.delete(key));
    }
    return loading;
  }

  async function loadManifest(city: string): Promise<{ files: Set<string>; version: string }> {
    const { text, version } = await fetchManifest(`${dataUrl}${city}/`, fetchFn);
    const json: unknown = JSON.parse(text);
    if (!isRecord(json) || json["format"] !== FORMAT || !Array.isArray(json["files"])) {
      throw new Error("not an index of places");
    }
    return { files: new Set(json["files"].filter((file) => typeof file === "string")), version };
  }

  async function loadFile(url: string): Promise<IndexedPlace[]> {
    const response = await fetchFn(url);
    if (!response.ok) {
      throw new Error(`places: HTTP ${response.status}`);
    }
    return parsePlaces(await response.json());
  }

  return async (city, query) => {
    const typed = queryWords(query);
    // The longest is likely the least common.
    const word = typed.filter((part) => part.length >= 2 && !SKIPPED_WORDS.has(part)).sort((a, b) => b.length - a.length)[0];
    if (word === undefined) {
      return [];
    }
    const manifest = await once(manifests, city, () => loadManifest(city));
    const start = word.slice(0, 2);
    if (!manifest.files.has(start)) {
      return [];
    }
    const url = `${dataUrl}${city}/${start}.json?v=${manifest.version}`;
    const places = await once(files, url, () => loadFile(url));
    const matching = (forgiving: boolean): IndexedPlace[] =>
      places.filter(({ name, also }) => matchesWords(typed, [...searchWords(name), ...also.split(" ")], forgiving));
    const exact = matching(false);
    return exact.length > 0 ? exact : matching(true);
  };
}
