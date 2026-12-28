import { CITIES, type City } from "./cities";

/**
 * Which city a search is for: "union station, dc" is Union Station in Washington, wherever the map is.
 */

/**
 * What people call each city at the end of a search. `sure` can only be the city.
 * `maybe` can also be part of a name, as in Fort Washington, unless a comma comes before it.
 */
const NAMES: Record<string, { sure: string; maybe: string }> = {
  nyc: { sure: "(?:new york[\\s,]+)?ny|nyc|new york city", maybe: "new york" },
  philly: { sure: "philly|philadelphia[\\s,]+pa", maybe: "philadelphia" },
  dc: { sure: "(?:washington[\\s,]+)?dc", maybe: "washington" },
};

export interface CityQuery {
  city: City;
  /** The query without the city's name. */
  rest: string;
  /** Whether the name can only be the city's, so nothing else is meant. */
  sure: boolean;
}

/** The city that a query names, if it names one besides what to find in it. */
export function cityInQuery(query: string): CityQuery | null {
  const text = query.trim().replace(/\bd\.\s?c\b\.?/gi, "dc").replace(/\bn\.\s?y\b\.?/gi, "ny");
  for (const city of CITIES) {
    const names = NAMES[city.id];
    if (names === undefined) continue;
    const { sure, maybe } = names;
    const found = new RegExp(`^(.*?[^\\s,])(?:[\\s,]+(?:${sure})|\\s*,\\s*(?:${maybe}))$`, "i").exec(text)
      ?? new RegExp(`^(?:${sure})[\\s,]+(.+)$`, "i").exec(text);
    if (found?.[1] !== undefined) return { city, rest: found[1], sure: true };
    const perhaps = new RegExp(`^(.*[^\\s,])\\s+(?:${maybe})$`, "i").exec(text);
    if (perhaps?.[1] !== undefined) return { city, rest: perhaps[1], sure: false };
  }
  return null;
}
