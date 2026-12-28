import { CITIES, type City } from "./cities";

/**
 * Which city a search is for: "union station, dc" is Union Station in Washington, wherever the map is.
 */

/**
 * What people call each city at the end of a search. `sure` can only be the city.
 * `maybe` can also be part of a name, as in Fort Washington, unless a comma comes before it.
 * Only `first` can also come before the place: the New York City Ballet and NY Ave are names.
 */
const NAMES: Record<string, { sure: string; maybe: string; first: string }> = {
  nyc: { sure: "(?:new york[\\s,]+)?ny|nyc|new york city", maybe: "new york", first: "nyc" },
  philly: { sure: "philly|philadelphia[\\s,]+pa", maybe: "philadelphia", first: "philly" },
  dc: { sure: "(?:washington[\\s,]+)?dc", maybe: "washington", first: "dc" },
};
const ZIP = "(?:[\\s,]+\\d{5})?";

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
  const find = (pattern: (names: { sure: string; maybe: string; first: string }) => string, sure: boolean): CityQuery | null => {
    for (const city of CITIES) {
      const names = NAMES[city.id];
      const rest = names && new RegExp(`^${pattern(names)}$`, "i").exec(text)?.[1];
      if (rest !== undefined) return { city, rest, sure };
    }
    return null;
  };
  return find(({ sure, maybe }) => `(.*?[^\\s,])(?:[\\s,]+(?:${sure})|\\s*,\\s*(?:${maybe}))${ZIP}`, true)
    ?? find(({ first }) => `${first}[\\s,]+(.+)`, true)
    ?? find(({ maybe }) => `(.*[^\\s,])\\s+${maybe}${ZIP}`, false);
}
