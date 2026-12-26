import { describe, expect, it } from "vitest";
import { CITIES, isCovered, nearestCity, parseView, wayBack } from "./cities";

const TRENTON = [-74.76, 40.22] as const;
const BALTIMORE = [-76.61, 39.29] as const;
const PRINCETON_JUNCTION = [-74.62, 40.32] as const;
const NEWARK_AIRPORT = [-74.4, 40.69] as const;
const PASSYUNK: [number, number] = [-75.163, 39.93];

describe("coverage", () => {
  it("has every city's own center, and nothing between them", () => {
    for (const city of CITIES) {
      expect(isCovered(city.center)).toBe(true);
      expect(nearestCity(city.center)).toBe(city);
    }
    expect(isCovered(TRENTON)).toBe(false);
  });

  it("leads back to the nearest city", () => {
    expect(nearestCity(BALTIMORE).name).toBe("Philadelphia");
    expect(nearestCity(TRENTON).name).toBe("Philadelphia");
    expect(nearestCity(NEWARK_AIRPORT).name).toBe("NYC");
    expect(nearestCity(PRINCETON_JUNCTION).name).toBe("Philadelphia");
  });

  it("returns to the last place looked at, if that's in the nearest city", () => {
    expect(wayBack(BALTIMORE, PASSYUNK).center).toEqual(PASSYUNK);
    expect(wayBack(NEWARK_AIRPORT, PASSYUNK).center).toEqual(nearestCity(NEWARK_AIRPORT).center);
  });
});

describe("the saved view", () => {
  it("reads back a view, zoomed close enough for shadows", () => {
    expect(parseView("[-75.163,39.93,16.2]")).toEqual({ center: PASSYUNK, zoom: 16.2 });
    expect(parseView("[-75.163,39.93,13]")?.zoom).toBe(14);
  });

  it("ignores anything unreadable or not covered", () => {
    for (const text of [null, "", "{", "{}", "[1,2]", '["a",39.93,16]', "[-74.76,40.22,16]"]) {
      expect(parseView(text)).toBeNull();
    }
  });
});
