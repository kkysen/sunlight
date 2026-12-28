import type { Map as MapLibreMap } from "maplibre-gl";
import type { Position } from "geojson";
import { STREET_NAMES, SUBWAY } from "./basemap";
import { createProjection, type LocalProjection, type MetricPoint } from "./projection";
import { isWholeAddress, streetWords, type Address } from "./addressSearch";
import { isStation, matchesWords, queryWords, railwayOf, searchWords, type IndexedPlace } from "./placeSearch";
import { nearestCity } from "./cities";
import type { Point } from "./routeMap";
import { stationWords } from "./stationSearch";

export interface Pin {
  point: Point;
  name: string;
}

/** A subway line, in its color on the map. */
export interface Line {
  name: string;
  color: string;
}

export interface Place extends Pin {
  kind: string;
  distanceM: number;
  /** Known well enough to be meant from farther away. */
  notable?: boolean;
  /** An address's borough and zip code, or a subway station's neighborhood and borough. */
  area?: string;
  /** A subway station's lines. */
  lines?: readonly Line[];
  /** What it's called once it's picked, away from the rest of its result, if not its name: "86 St (4 5 6)". */
  pickedName?: string;
  /** From the map's own subway stations (`src/stationSearch.ts`). */
  subway?: boolean;
  /** The city it's in, if that isn't the one searched around. */
  elsewhere?: string;
  /** What was searched for there, if not the whole query: without that city's name. */
  asked?: string;
}

/** How many times as far away a notable place can be and still come first. */
const NOTABLE_REACH = 5;
const MAX_RESULTS = 6;

function nameOf(properties: Record<string, unknown> | null): string {
  const name = properties?.name_en ?? properties?.name;
  return typeof name === "string" ? name.trim() : "";
}

/** Distance from a pin at the projection origin to a street, including bends and dead ends. */
export function distanceToStreet(projection: LocalProjection, line: Position[]): number {
  let nearest = Infinity;
  let previous: MetricPoint | null = null;
  for (const [lng, lat] of line) {
    if (lng === undefined || lat === undefined) {
      continue;
    }
    const point = projection.project(lng, lat);
    if (previous !== null) {
      const [x, y] = previous;
      const dx = point[0] - x;
      const dy = point[1] - y;
      const length2 = dx * dx + dy * dy;
      const t = length2 === 0 ? 0 : Math.max(0, Math.min(1, -(x * dx + y * dy) / length2));
      nearest = Math.min(nearest, Math.hypot(x + dx * t, y + dy * t));
    }
    previous = point;
  }
  return nearest;
}

/** Labels and streets already in the map supply pin names without sending coordinates to a geocoder. */
export function nearbyName(map: MapLibreMap, point: Point, fallback: string): string {
  if (!map.getLayer(STREET_NAMES) || map.getZoom() < 13) {
    return fallback;
  }
  const { x, y } = map.project(point);
  const labels = map.queryRenderedFeatures([[x - 5, y - 5], [x + 5, y + 5]]);
  const station = labels.find((f) => f.source === SUBWAY && nameOf(f.properties));
  if (station) {
    return nameOf(station.properties);
  }
  for (const source of ["poi", "park", "place"]) {
    const label = labels.find((f) => f.sourceLayer === source && nameOf(f.properties));
    if (label) {
      return nameOf(label.properties);
    }
  }
  const projection = createProjection(...point);
  const radius = Math.max(12, map.project(projection.unproject(30, 0)).dist(map.project(point)));
  const streets = map.queryRenderedFeatures([[x - radius, y - radius], [x + radius, y + radius]], { layers: [STREET_NAMES] });
  let closest = 30;
  let name = fallback;
  for (const { properties, geometry } of streets) {
    const lines = geometry.type === "MultiLineString" ? geometry.coordinates
      : geometry.type === "LineString" ? [geometry.coordinates] : [];
    for (const line of lines) {
      const distance = distanceToStreet(projection, line);
      if (distance < closest && nameOf(properties)) {
        closest = distance;
        name = nameOf(properties);
      }
    }
  }
  return name;
}

/** A name's telling words, spelled out: "Times Sq" is Times Square. */
const spelled = (name: string): string => streetWords(queryWords(name).join(" ")).join(" ");

/** Cities' names as they start the names of places in them. */
const CITY_WORDS: Record<string, string> = { nyc: "new york", philly: "philadelphia", dc: "washington" };

/** What people call a place, spelled out: the Capitol, for the United States Capitol, and Union Station, for Washington Union Station. */
function shortName(name: string, city = ""): string {
  const short = spelled(name).replace(/^(?:united states|us) (?=.)/, "").replace(/(?<=.) building$/, "");
  const start = `${CITY_WORDS[city]} `;
  return short.startsWith(start) ? short.slice(start.length) : short;
}

/**
 * Prefer exact or prefix matches and stations, then nearby or notable places. Combine duplicate labels at a stop.
 * Another city's come last, unless they're well known by just what was typed: the White House comes before a building named after it.
 */
export function rankPlaces(places: Place[], query: string): Place[] {
  const typed = spelled(query);
  const station = stationWords(query).join(" ");
  const isCalled = ({ name, point, elsewhere, asked = query }: Place): boolean => {
    const short = shortName(name, nearestCity(point).id);
    return spelled(name) === spelled(asked) || short === shortName(asked)
      // Washington Square is this city's park, before another's square.
      || (elsewhere === undefined && short === `${shortName(asked)} park`);
  };
  const isKnown = (place: Place): boolean => isStation(place.kind)
    ? stationWords(place.name).join(" ") === stationWords(place.asked ?? query).join(" ") : place.notable === true && isCalled(place);
  const knownHere = places.some((place) => place.elsewhere === undefined && isKnown(place));
  const rank = (place: Place): number => {
    if (place.elsewhere !== undefined) return isKnown(place) ? (knownHere ? 1.5 : -1) : 5;
    // A trolley's corner, such as "Girard Avenue & 8th Street", after other stations, which are fewer and more often meant.
    if (isStation(place.kind)) return stationWords(place.name).join(" ") === station ? 0 : place.subway || !place.name.includes("&") ? 2 : 2.5;
    if (isCalled(place)) return 1;
    if (spelled(place.name).startsWith(typed)) return 3;
    return 4;
  };
  const reach = (place: Place): number => place.distanceM / (place.notable ? NOTABLE_REACH : 1);
  const results: Place[] = [];
  for (const place of places.sort((a, b) => rank(a) - rank(b) || reach(a) - reach(b))) {
    const projection = createProjection(...place.point);
    const words = stationWords(place.name).join(" ");
    // The subway's own are joined already where they're one, and a railway's is another beside it.
    const separate = (p: Place): boolean => p.subway === true || railwayOf(p.kind) !== null;
    const duplicate = results.some((p) => isStation(p.kind) === isStation(place.kind)
      && (!(separate(p) && separate(place)) || (p.kind === place.kind && !p.subway))
      && (p.name === place.name || (isStation(p.kind) && !p.subway && stationWords(p.name).join(" ") === words))
      && Math.hypot(...projection.project(...p.point)) < (isStation(place.kind) ? 120 : 60));
    if (!duplicate) results.push(place);
    if (results.length === MAX_RESULTS) break;
  }
  return results;
}

/** The whole city's matches (`src/placeSearch.ts`), with how far each is from `origin`. */
export function placesFrom(origin: Point, found: readonly IndexedPlace[]): Place[] {
  const projection = createProjection(...origin);
  return found.map(({ name, kind, point, notable }) => ({
    name, kind, point, notable, distanceM: Math.hypot(...projection.project(...point)),
  }));
}

/** A search's results: `places`, already ranked, with addresses, the nearest first, before all but stations, unless the address is whole, and those whose names start with the query. */
export function withAddresses(places: readonly Place[], addresses: readonly Address[], query: string, origin: Point): Place[] {
  if (addresses.length === 0) return places.slice(0, MAX_RESULTS);
  const projection = createProjection(...origin);
  const found = addresses
    .map(({ name, area, point }): Place => ({ name, area, point, kind: "address", distanceM: Math.hypot(...projection.project(...point)) }))
    .sort((a, b) => a.distanceM - b.distanceM);
  const typed = queryWords(query).join(" ");
  const whole = isWholeAddress(query);
  const named = places.filter((place) => (place.subway && !whole) || queryWords(place.name).join(" ").startsWith(typed));
  return [...named, ...found, ...places.filter((place) => !named.includes(place))].slice(0, MAX_RESULTS);
}

/** Matches among the labels on screen, which need no download. */
export function searchPlaces(map: MapLibreMap, query: string, origin: Point): Place[] {
  if (!map.getSource("openmaptiles")) return [];
  const typed = queryWords(query);
  const features = map.querySourceFeatures("openmaptiles", { sourceLayer: "poi" });
  const projection = createProjection(...origin);
  const { clientWidth, clientHeight } = map.getContainer();
  const places: Place[] = [];
  for (const feature of features) {
    // Its place is worked out when asked for, so only for the matches.
    if (!matchesWords(typed, searchWords(nameOf(feature.properties)))) continue;
    const { properties, geometry } = feature;
    if (geometry.type !== "Point") continue;
    const [lng, lat] = geometry.coordinates;
    if (lng === undefined || lat === undefined) continue;
    const point: Point = [lng, lat];
    const { x, y } = map.project(point);
    if (x < 0 || x > clientWidth || y < 0 || y > clientHeight) continue;
    const name = nameOf(properties);
    const kind: unknown = properties?.class;
    if (name !== "" && typeof kind === "string" && kind !== "information") {
      places.push({ point, name, kind, distanceM: Math.hypot(...projection.project(...point)) });
    }
  }
  return places;
}
