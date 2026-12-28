import { describe, expect, it } from "vitest";
import { cityInQuery } from "./citySearch";

const parts = (query: string) => {
  const found = cityInQuery(query);
  return found && [found.city.id, found.rest, found.sure];
};

describe("cityInQuery", () => {
  it("finds the city at the end, or its short name at the start", () => {
    for (const query of ["union station, dc", "union station dc", "union station D.C.", "Union Station, Washington, DC", "union station, washington, dc 20002", "union station, washington", "dc union station"]) {
      expect(parts(query)?.map((part) => typeof part === "string" ? part.toLowerCase() : part), query).toEqual(["dc", "union station", true]);
    }
    expect(parts("city hall philly")).toEqual(["philly", "city hall", true]);
    expect(parts("city hall, philadelphia, pa")).toEqual(["philly", "city hall", true]);
    expect(parts("city hall nyc")).toEqual(["nyc", "city hall", true]);
    expect(parts("ny ave metro, dc")).toEqual(["dc", "ny ave metro", true]);
    expect(parts("city hall, new york, ny")).toEqual(["nyc", "city hall", true]);
  });

  it("isn't sure of a city's name that can be part of a place's", () => {
    expect(parts("fort washington")).toEqual(["dc", "fort", false]);
    expect(parts("little italy new york")).toEqual(["nyc", "little italy", false]);
  });

  it("leaves the rest alone", () => {
    for (const query of ["", "dc", "washington", "philly", "washington monument", "new york public library", "adc", "sunny", "company",
      "new york city hall", "new york city ballet", "ny ave", "ny ave presbyterian church"]) {
      expect(parts(query), query).toBeNull();
    }
  });
});
