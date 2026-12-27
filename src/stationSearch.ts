import { matchesStreet, MATCHES, streetWords } from "./addressSearch";
import { nearestCity } from "./cities";
import { isRecord, isStation, railwayOf, searchWords } from "./placeSearch";
import type { Line, Place } from "./places";
import { createProjection } from "./projection";

/**
 * Search of the subway stations that the map draws (`src/subway.geojson`), by the names on their signs and by their lines.
 * The file comes with the app, so its results need no download, and are there offline.
 */

/** Stations of one name within this many meters are one, such as Times Square's four. Penn Station's two are 270 m apart. */
const SAME_STATION_M = 200;
/** How near another source's copy of a station is to it, in meters. */
const COPY_M = 300;
/** Words that say it's a station, not which. */
const GENERIC = new Set(["station", "stop", "subway", "metro", "metrorail", "mta", "septa", "wmata"]);
/** Words that say a line's name comes before them. */
const LINE_WORDS = new Set(["train", "trains", "line"]);
/** Shortened only in stations' names, and what people call them. */
const LONG = new Map(Object.entries({ wash: "washington", pk: "park", bway: "broadway", jct: "junction", bklyn: "brooklyn", saint: "street" }));
/** Lines whose names are spelled out as other words: the E train isn't the east train. */
const LINE_LETTERS = new Map(Object.entries({ east: "e", north: "n", south: "s", west: "w", shuttle: "s" }));
/** Names of a city's lines besides the ones on its signs, spelled out as {@link stationWords} does. */
const LINE_NAMES: Record<string, Map<string, string>> = {
  philly: new Map(Object.entries({
    "el": "l", "mfl": "l", "market frankford": "l", "bsl": "b", "broad street": "b", "nhsl": "m", "norristown": "m", "trolley": "t",
  })),
  // "RD" is spelled out as "road" before it gets here.
  dc: new Map(Object.entries({ road: "rd", red: "rd", orange: "or", silver: "sv", blue: "bl", yellow: "yl", green: "gr" })),
};

export interface Station {
  name: string;
  words: string[];
  lines: Line[];
  /** The neighborhood and borough, in New York. */
  area?: string;
  city: string;
  point: [lng: number, lat: number];
}

/** A name's words, spelled out, as in "34 St-Penn Station": 34, street, penn. */
export function stationWords(name: string): string[] {
  const separate = name.replace(/['\u2019]/g, "").replace(/\bwtc\b/gi, "world trade center").replace(/\b([nsew])(\d)/gi, "$1 $2");
  // Saint or Street, "st" is one word here, since "14 st union sq" can't be told from "st george".
  const words = streetWords(separate.replaceAll(".", " ")).map((word) => LONG.get(word) ?? word);
  const telling = words.filter((word) => !GENERIC.has(word) && word !== "the" && word !== "and");
  return telling.length > 0 ? telling : words;
}

export function parseStations(json: unknown): Station[] {
  if (!isRecord(json) || !Array.isArray(json["features"])) {
    throw new Error("not a file of stations");
  }
  const stations: Array<Station & { points: Array<[number, number]> }> = [];
  for (const feature of json["features"] as unknown[]) {
    const properties = isRecord(feature) ? feature["properties"] : null;
    const geometry = isRecord(feature) ? feature["geometry"] : null;
    if (!isRecord(properties) || !isRecord(geometry) || geometry["type"] !== "Point" || !Array.isArray(geometry["coordinates"])) {
      continue;
    }
    const { name, routes, colors, area } = properties;
    const [lng, lat] = geometry["coordinates"] as unknown[];
    if (typeof name !== "string" || typeof routes !== "string" || typeof colors !== "string" || typeof lng !== "number" || typeof lat !== "number") {
      throw new Error("not a station");
    }
    const colorOf = colors.split(" ");
    const lines = routes.split(" ").map((line, i) => ({ name: line, color: colorOf[i] ?? "" }));
    const { project } = createProjection(lng, lat);
    const same = stations.find((s) => s.name === name && s.points.some((p) => Math.hypot(...project(...p)) < SAME_STATION_M));
    if (same === undefined) {
      const point: [number, number] = [lng, lat];
      stations.push({ name, words: stationWords(name), lines, ...(typeof area === "string" && { area }), city: nearestCity(point).id, point, points: [point] });
    } else {
      same.points.push([lng, lat]);
      same.lines.push(...lines.filter(({ name: line }) => !same.lines.some((known) => known.name === line)));
    }
  }
  return stations.map(({ points, ...station }) => {
    // The one nearest the middle, not the middle itself, which can be inside a building.
    const mean = [0, 1].map((i) => points.reduce((sum, p) => sum + (p[i] ?? 0), 0) / points.length) as [number, number];
    const { project } = createProjection(...mean);
    const [middle = station.point] = [...points].sort((a, b) => Math.hypot(...project(...a)) - Math.hypot(...project(...b)));
    return { ...station, point: middle };
  });
}

/** Whether a word is one of a station's lines: "b" is Philadelphia's B1 and B2 too. */
function hasLine(station: Station, typed: string): boolean {
  const word = LINE_LETTERS.get(typed) ?? typed;
  return station.lines.some(({ name }) => {
    const line = name.toLowerCase();
    return line === word || (station.city === "philly" && word.length === 1 && /^[a-z]\d$/.test(line) && line.startsWith(word));
  });
}

/**
 * A city's stations with every word of a query in their names, however they're abbreviated, such as "14th street union square".
 * A word can also be a line, as in "72 st 2", or every one when it says so, as in "L train", but not for an `address`, such as "7 Broadway".
 */
export function searchStations(stations: readonly Station[], city: string, query: string, origin: Place["point"], address: boolean): Place[] {
  const typed = stationWords(query);
  const names = typed.filter((word) => !LINE_WORDS.has(word));
  // "el" also starts Ellsworth.
  const line = names.length < typed.length || (city === "philly" && names.join(" ") === "el");
  const here = stations.filter((station) => station.city === city);
  // Broad Street and Market Street are also just streets, and "east" was typed as a letter, or isn't a line.
  const alias = line || names.length === 1 ? LINE_NAMES[city]?.get(names.join(" ")) : undefined;
  const spelledOut = searchWords(query).filter((word) => LINE_LETTERS.has(word) && word !== "shuttle");
  // Only with a word like "line", since Silver Spring isn't the Silver Line's.
  const isLine = (station: Station, word: string): boolean =>
    !spelledOut.includes(word) && (hasLine(station, word) || (line && hasLine(station, LINE_NAMES[city]?.get(word) ?? word)));
  const known = (word: string): boolean => here.some((station) => isLine(station, word));
  // "ace train" and "456 train" are each of those lines.
  const together = line && names.length === 1 && !known(names[0] ?? "") ? [...names[0] ?? ""] : names;
  const lines = alias !== undefined ? [alias] : together.every(known) ? together : names;
  const named = (words: readonly string[]): Station[] => {
    for (const match of MATCHES) {
      const found = here.filter((station) => words.length > 0 && matchesStreet(words, station.words, match));
      if (found.length > 0) return found;
    }
    return [];
  };
  const onLine = (): Station[] => {
    const all = here.filter((station) => lines.length > 0 && lines.every((word) => isLine(station, word)));
    if (all.length > 0) return all;
    return here.filter((station) => {
      const rest = names.filter((word) => !isLine(station, word));
      return rest.length > 0 && rest.length < names.length && matchesStreet(rest, station.words, "start");
    });
  };
  let found = line ? onLine() : [];
  if (found.length === 0) found = named(names);
  if (found.length === 0 && !address) found = onLine();
  const { project } = createProjection(...origin);
  return found.map(({ name, lines: its, area, point }) => ({
    name, point, kind: "station", lines: its, subway: true, distanceM: Math.hypot(...project(...point)),
    ...(area !== undefined && { area }),
    // New York has six named 86 St.
    ...(here.filter((station) => station.name === name).length > 1 && { pickedName: `${name} (${its.map((line) => line.name).join(" ")})` }),
  }));
}

/**
 * Without other sources' copies of the subway stations found, nearby: with the same name, or part of it,
 * or with more than a long one. A short one's can be another station: Philadelphia's 30th Street Station isn't the subway's 30th Street.
 */
export function withoutCopies(places: readonly Place[], subway: readonly Place[]): Place[] {
  return places.filter((place) => {
    // A railway's station can have the name of the subway's beside it: Woodside, or Forest Hills.
    if (!isStation(place.kind) || railwayOf(place.kind) !== null) return true;
    const { project } = createProjection(...place.point);
    // Some list their lines, as in "Fulton Street (4,5)".
    const words = stationWords(place.name.replace(/\([^)]*\)/g, " "));
    return !subway.some((station) => {
      const known = stationWords(station.name);
      return Math.hypot(...project(...station.point)) < COPY_M
        && (words.every((word) => known.includes(word)) || (known.length > 2 && known.every((word) => words.includes(word))));
    });
  });
}
