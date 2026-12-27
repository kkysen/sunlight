import { dataFetch } from "./firstView";
import { cityFiles, DEGREE_UNITS, isRecord, MIN_FORGIVING, nearlyStarts, searchWords } from "./placeSearch";
import streetWordTable from "./streetWords.json";
import type { Fetch } from "./tileSource";

/**
 * Search of a whole city's street addresses, from `pipeline/address_build.py` (`data/places/<city>-addresses/`).
 * Like the search of places, it runs on the device: only the file for the start of one word of the street is downloaded.
 */

const FORMAT = "addresses1";
const KEY_LETTERS = 3;
const LONG = new Map(Object.entries({ ...streetWordTable.types, ...streetWordTable.directions, ...streetWordTable.others }));
/** Words that so many streets have that they don't tell which it is. */
const COMMON = new Set([...Object.values(streetWordTable.types), ...Object.values(streetWordTable.directions)]);
/** Starts of names that are written with a space or without: Mac Dougal is MacDougal. */
const JOINED = new Set(streetWordTable.joined);
const BOROUGHS = ["manhattan", "brooklyn", "queens", "bronx", "staten island"];
/** What can come after a street without a comma, the longest first. */
const AFTER_STREET = [...BOROUGHS, "the bronx", "new york city", "new york", "philadelphia", "philly", "nyc", "ny", "pa", "washington dc", "dc", "usa"]
  .map((name) => name.split(" ")).sort((a, b) => b.length - a.length);

/** What a station's name can end with, as in "14 street station". */
const STATION_ENDS = new Set(["station", "stop", "subway", "train", "line"]);

export interface AddressQuery {
  /** Without its hyphen, as people leave it out: "25-07" is "2507". */
  number: string;
  street: string[];
  borough: string | null;
  zip: string | null;
}

export interface Address {
  name: string;
  /** Its borough, if it's in one, and zip code. */
  area: string;
  point: [lng: number, lat: number];
}

interface Street {
  name: string;
  words: string[];
  /** The words of its other name. */
  also: string[] | null;
  area: string;
  zip: string;
  numbers: string[];
  /** From each number to the next: longitude, then latitude. */
  steps: number[];
}

const plainNumber = (number: string): string => number.replaceAll("-", "").toLowerCase();

const TENS = ["twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
/** Ordinals up to 99th: "third", "twentieth", and "twenty third", each with its number. */
const ORDINALS = new Map(Object.entries(streetWordTable.others).filter(([, number]) => /^\d+$/.test(number)).map(([word, number]) => [word, Number(number)]));
TENS.forEach((ten, i) => {
  ORDINALS.set(`${ten.slice(0, -1)}ieth`, 20 + 10 * i);
  for (const [word, number] of [...ORDINALS].filter(([, unit]) => unit < 10)) ORDINALS.set(`${ten} ${word}`, 20 + 10 * i + number);
});
/** An ordinal of more than one word, or over twentieth: "one hundred and twenty fifth". Only people write those out, not the cities' data. */
const SPELLED_NUMBER = new RegExp(`\\b((?:one )?hundred (?:and )?)?(${[...ORDINALS.keys()].sort((a, b) => b.length - a.length).join("|")})\\b`, "g");

/** With the numbers that are spelled out as digits. */
const withDigits = (words: readonly string[]): string[] => words.join(" ")
  .replace(/\b(?:one )?hundredth\b/g, "100")
  .replace(SPELLED_NUMBER, (_, hundred: string | undefined, ordinal: string) => String((hundred === undefined ? 0 : 100) + (ORDINALS.get(ordinal) ?? 0)))
  .split(" ").filter((word) => word !== "");

/** A street's words, spelled out. `address_build.py` splits them the same way. */
export function streetWords(street: string): string[] {
  const found = withDigits(searchWords(street)).map((word) => word.replace(/^(\d+)(st|nd|rd|th)$/, "$1"));
  const result: string[] = [];
  found.forEach((word, i) => {
    const next = found[i + 1];
    const last = result[result.length - 1];
    if (last !== undefined && JOINED.has(last) && !COMMON.has(LONG.get(word) ?? word)) {
      result[result.length - 1] = `${last}${word}`;
    } else if (word === "st" && next !== undefined && !COMMON.has(LONG.get(next) ?? next)) {
      // Saint Marks Place, but Bay Street South.
      result.push("saint");
    } else {
      result.push(LONG.get(word) ?? word);
    }
  });
  return result;
}

/** A query that's a house number and then a street, else null. A half, as in "123 1/2", is dropped: it's beside the number. */
export function parseAddress(query: string): AddressQuery | null {
  const parts = /^\s*(\d+(?:-[0-9a-z]+)?[a-z]?)(?:\s+\d\/\d)?[\s,]+(\S.*)$/i.exec(query.replace(/\b(\d{5})-\d{4}\b/, "$1"));
  if (parts === null) return null;
  const [, number = "", rest = ""] = parts;
  const [beforeComma = "", ...afterComma] = rest.replace(/[\s,]+(?:(?:apt|apartment|unit|suite|ste)\b|#)[^,]*/i, "").split(",");
  const typed = searchWords(beforeComma);
  const after = searchWords(afterComma.join(" "));
  // Keep a word for the street: 100 Manhattan Ave is being typed.
  for (;;) {
    const zipLast = /^\d{5}$/.test(typed[typed.length - 1] ?? "");
    const length = zipLast ? 1 : AFTER_STREET.find((name) => name.every((word, i) => typed[typed.length - name.length + i] === word))?.length ?? 0;
    if (length === 0 || length >= typed.length) break;
    after.unshift(...typed.splice(-length));
  }
  // "14 st" and "72 st station" are stations, but not "1 ct sq" or "157-02 station rd".
  const street = [...typed];
  while (STATION_ENDS.has(street[street.length - 1] ?? "")) street.pop();
  const [only = "street"] = street;
  if (street.length === 0 || (street.length === 1 && (only === "street" || only === "avenue" || only in streetWordTable.types))) return null;
  const areaText = after.join(" ");
  return {
    number: plainNumber(number),
    street: streetWords(typed.join(" ")),
    borough: BOROUGHS.find((name) => areaText.includes(name)) ?? null,
    zip: after.find((word) => /^\d{5}$/.test(word)) ?? null,
  };
}

/** How closely words must match, the strictest first: all of each, only their starts, or their starts with one mistake in each longer one. */
export const MATCHES = ["whole", "start", "forgiving"] as const;
type Match = (typeof MATCHES)[number];

/** Whether a query is a whole address, such as "59 lexington ave", not "59 lexington", which can be a station. */
export function isWholeAddress(query: string): boolean {
  const street = parseAddress(query)?.street ?? [];
  return street.length > 1 && COMMON.has(street[street.length - 1] ?? "") && street.some((word) => !COMMON.has(word));
}

/** Whether a street has every word typed, in any order. Numbers and single letters are always whole. */
export function matchesStreet(typed: readonly string[], street: readonly string[], match: Match): boolean {
  return typed.every((part) => street.some((word) => word === part
    || (match !== "whole" && part.length > 1 && !/^\d/.test(part)
      && (word.startsWith(part) || (match === "forgiving" && part.length >= MIN_FORGIVING && nearlyStarts(part, word))))));
}

/** Whether a word is likely one of {@link COMMON}, still being typed or misspelled, such as "aven". */
function nearlyCommon(typed: string): boolean {
  return !/^\d/.test(typed)
    && [...COMMON].some((word) => word.startsWith(typed) || (typed.length >= MIN_FORGIVING && nearlyStarts(typed, word)));
}

/** The names of the files that a street can be in, the best to load first. */
function keysOf(street: readonly string[]): string[] {
  const telling = street.filter((word) => !COMMON.has(word));
  // The longest is likely the least common, and a number is the whole of its file's name.
  return [...(telling.length > 0 ? telling : street)]
    .sort((a, b) => Number(nearlyCommon(a)) - Number(nearlyCommon(b)) || b.length - a.length)
    .map((word) => /^\d+$/.test(word) ? word : word.slice(0, KEY_LETTERS));
}

function parseStreets(json: unknown): Street[] {
  if (!isRecord(json) || json["format"] !== FORMAT || !Array.isArray(json["streets"])) {
    throw new Error("not a file of addresses");
  }
  return (json["streets"] as unknown[]).map((row) => {
    const [name, area, zip, numbers, steps, also] = Array.isArray(row) ? row as unknown[] : [];
    if (typeof name !== "string" || typeof area !== "string" || typeof zip !== "string" || typeof numbers !== "string"
      || !Array.isArray(steps) || !steps.every((step): step is number => Number.isSafeInteger(step))) {
      throw new Error("addresses: not a street");
    }
    const list = numbers.split(" ");
    if (steps.length !== 2 * list.length) {
      throw new Error("addresses: not a point for each number");
    }
    return { name, words: streetWords(name), also: typeof also === "string" ? streetWords(also) : null, area, zip, numbers: list, steps };
  });
}

function addressOn(street: Street, number: string): Address | null {
  const index = street.numbers.findIndex((other) => plainNumber(other) === number);
  if (index < 0) return null;
  let x = 0;
  let y = 0;
  for (let i = 0; i <= index; i++) {
    x += street.steps[2 * i] ?? 0;
    y += street.steps[2 * i + 1] ?? 0;
  }
  return {
    name: `${street.numbers[index]} ${street.name}`,
    area: [street.area, street.zip].filter((part) => part !== "").join(" "),
    point: [x / DEGREE_UNITS, y / DEGREE_UNITS],
  };
}

/** Finds the addresses in a city that a query can mean. Rejects if they can't be loaded. */
export function addressIndex(dataUrl: string, fetchFn: Fetch = dataFetch): (city: string, query: AddressQuery) => Promise<Address[]> {
  const load = cityFiles(dataUrl, FORMAT, parseStreets, fetchFn);
  return async (city, { number, street: typed, borough, zip }) => {
    // Without the last words, if no street has them all: they can be a neighborhood or a floor.
    for (let length = typed.length; length > 0; length--) {
      const street = typed.slice(0, length);
      // "14 st union sq" isn't on every street named after a saint.
      if (length < typed.length && street.every((word) => COMMON.has(word) || word === "saint")) break;
      const streets = await load(`${city}-addresses`, keysOf(street));
      let known = false;
      // Water Street before Waterbury Street, for "55 water".
      for (const match of MATCHES) {
        const matching = streets.filter(({ words, also }) =>
          matchesStreet(street, words, match) || (also !== null && matchesStreet(street, also, match)));
        known ||= matching.length > 0;
        const inArea = matching.filter((s) => (zip === null || s.zip === zip) && (borough === null || s.area.toLowerCase() === borough));
        const found = (from: Street[]): Address[] => from.map((s) => addressOn(s, number)).filter((address) => address !== null);
        const nearby = found(inArea);
        // People often get the zip code or the borough wrong.
        const addresses = nearby.length > 0 ? nearby : found(matching);
        if (addresses.length > 0) return addresses;
      }
      // The street is right, and just doesn't have that number.
      if (known) break;
    }
    return [];
  };
}
