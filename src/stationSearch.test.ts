import { describe, expect, it } from "vitest";
import { parseAddress } from "./addressSearch";
import { rankPlaces, type Place } from "./places";
import { parseStations, searchStations, withoutCopies } from "./stationSearch";
import subway from "./subway.geojson?raw";

const stations = parseStations(JSON.parse(subway));
const MIDTOWN: Place["point"] = [-73.9857, 40.7484];
const CITY_HALL: Place["point"] = [-75.1652, 39.9526];
const DUPONT: Place["point"] = [-77.0434, 38.9096];
const ORIGINS: Record<string, Place["point"]> = { nyc: MIDTOWN, philly: CITY_HALL, dc: DUPONT };

/** The names and lines of the stations found, in order. */
function find(query: string, city = "nyc"): string[] {
  const origin = ORIGINS[city] ?? MIDTOWN;
  const found = searchStations(stations, city, query, origin, parseAddress(query) !== null);
  return rankPlaces(found, query).map(({ name, lines = [] }) => `${name} (${lines.map((line) => line.name).join(" ")})`);
}

describe("searchStations", () => {
  it("finds a station however its name is typed", () => {
    const names: Record<string, string[]> = {
      "14 St-Union Sq": ["union sq", "union square", "14 st union sq", "14th street union square"],
      "Times Sq-42 St": ["times sq", "times square", "times sqare"],
      "W 4 St-Wash Sq": ["w 4", "w4", "west 4th street", "washington square"],
      "Broadway-Lafayette St": ["b'way lafayette", "broadway lafayette"],
      "Atlantic Av-Barclays Ctr": ["barclays center", "atlantic avenue barclays"],
      "Smith-9 Sts": ["smith 9", "smith 9th street"],
      "Lexington Av/59 St": ["lexington 59", "59th and lexington"],
      "St George": ["st george", "saint george"],
      "Jackson Hts-Roosevelt Av": ["roosevelt ave", "jackson heights roosevelt"],
      "8 St-NYU": ["8 st nyu", "8th st nyu"],
      "82 St-Jackson Hts": ["eighty-second street jackson heights"],
    };
    for (const [name, queries] of Object.entries(names)) {
      for (const query of queries) {
        expect(find(query)[0], query).toMatch(new RegExp(`^${name.replace("/", "\\/")} \\(`));
      }
    }
  });

  it("takes numbers whole, with the stations of just that name first", () => {
    expect(find("14 st").map((found) => found.replace(/ \(.*/, ""))).toEqual(["14 St", "14th Street", "14 St", "14 St", "14 St-Union Sq"]);
    expect(find("2 av")).toEqual(["2 Av (F)"]);
    expect(find("72 st station").every((found) => found.startsWith("72 St ("))).toBe(true);
  });

  it("finds a line's stations, the nearest first", () => {
    expect(find("L train")[0]).toBe("6 Av (L)");
    expect(find("1 train 125")).toEqual(["125 St (1)"]);
    expect(find("path 33")).toEqual(["33rd Street (PATH)"]);
    // Not the stations with East, North, South, or West in their names.
    for (const line of ["E", "N", "S", "W"]) {
      expect(find(`${line} train`).every((found) => new RegExp(`[( ]${line}[ )]`).test(found)), line).toBe(true);
    }
    // Also a street, so its line is tried only when no address is found.
    expect(find("42 st e")).toEqual([]);
    expect(searchStations(stations, "nyc", "42 st e", MIDTOWN, false).map(({ name }) => name)).toEqual(["42 St-Port Authority Bus Terminal"]);
    expect(find("south ferry")[0]).toBe("South Ferry (1)");
    expect(find("ace train")[0]).toBe("34 St-Penn Station (A C E)");
    expect(find("times square shuttle")).toEqual(["Times Sq-42 St (N Q R W 1 2 3 7 S)"]);
    expect(find("7 broadway")).toEqual([]);
    for (const query of ["the el", "market frankford line", "l train"]) {
      expect(find(query, "philly")[0], query).toMatch(/^15th Street \(L/);
    }
    expect(find("broad street line", "philly")[0]).toBe("City Hall (B1 B2)");
    // The street, not the line.
    expect(find("broad street", "philly")).toEqual([]);
    expect(find("red line", "dc")[0]).toBe("Dupont Circle (RD)");
    expect(find("metro center", "dc")[0]).toBe("Metro Center (BL OR RD SV)");
    expect(find("rd line", "dc")[0]).toBe("Dupont Circle (RD)");
    expect(find("green line anacostia", "dc")).toEqual(["Anacostia (GR)"]);
    expect(find("red line dupont", "dc")).toEqual(["Dupont Circle (RD)"]);
    expect(find("silver spring", "dc")).toEqual(["Silver Spring (RD)"]);
    // Named by its station, since its own stops have no names in OpenStreetMap.
    expect(find("deanwood", "dc")).toEqual(["Deanwood (OR SV)"]);
  });

  it("tells stations of one name apart", () => {
    const found = searchStations(stations, "nyc", "86 st", MIDTOWN, false);
    expect(found.map(({ pickedName, area }) => `${pickedName}: ${area}`).sort()).toEqual([
      "86 St (1): Upper West Side, Manhattan",
      "86 St (4 5 6): Upper East Side-Carnegie Hill, Manhattan",
      "86 St (C B): Upper West Side, Manhattan",
      "86 St (N): Gravesend-Homecrest, Brooklyn",
      "86 St (Q): Upper East Side-Yorkville, Manhattan",
      "86 St (R): Bay Ridge, Brooklyn",
    ]);
    expect(new Set(stations.map(({ city, name, lines }) => `${city} ${name} ${lines.map((line) => line.name).join(" ")}`)).size).toBe(stations.length);
    expect(stations.every(({ lines }) => lines.every(({ color }) => /^#[0-9A-F]{6}$/.test(color)))).toBe(true);
    expect(searchStations(stations, "nyc", "times sq", MIDTOWN, false)[0]).not.toHaveProperty("pickedName");
  });

  it("keeps to one city", () => {
    expect(find("city hall")[0]).toBe("City Hall (R W)");
    expect(find("city hall", "philly")[0]).toBe("City Hall (B1 B2)");
  });

  it("joins a station's platforms, but not two stations of one name", () => {
    expect(find("times sq")).toEqual(["Times Sq-42 St (N Q R W 1 2 3 7 S)"]);
    expect(find("canal st")).toContain("Canal St (R W N Q J Z 6)");
    expect(find("34 st penn")).toEqual(["34 St-Penn Station (1 2 3)", "34 St-Penn Station (A C E)"]);
  });
});

describe("withoutCopies", () => {
  it("drops other sources' copies, but not a railway's station beside it", () => {
    const place = (name: string, kind: string, point: Place["point"]): Place => ({ name, kind, point, distanceM: 0 });
    const times = searchStations(stations, "nyc", "times sq", MIDTOWN, false);
    const near = times[0]?.point ?? MIDTOWN;
    expect(withoutCopies([
      place("Times Square", "station", near),
      place("Times Square–42nd Street/Port Authority Bus Terminal", "station", near),
      place("Times Square", "attraction", near),
      place("Times Square", "station", MIDTOWN),
    ], times).map(({ kind, point }) => [kind, point === near])).toEqual([["attraction", true], ["station", false]]);
    const woodside = searchStations(stations, "nyc", "woodside", MIDTOWN, false);
    const lirr = place("Woodside", "rail:LIRR", woodside[0]?.point ?? MIDTOWN);
    expect(withoutCopies([lirr], woodside)).toEqual([lirr]);
    expect(rankPlaces([...woodside, lirr], "woodside")).toHaveLength(2);
    const thirtieth = searchStations(stations, "philly", "30th st", CITY_HALL, false);
    const amtrak = place("Philadelphia 30th Street Station", "station", thirtieth[0]?.point ?? CITY_HALL);
    expect(withoutCopies([amtrak], thirtieth)).toEqual([amtrak]);
  });
});
