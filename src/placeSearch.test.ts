import { describe, expect, it } from "vitest";
import { matchesWords, parsePlaces, placeIndex, queryWords, searchWords } from "./placeSearch";

const FILES: Record<string, unknown> = {
  "/places/philly/manifest.json": { format: "places1", files: ["ma", "re"] },
  "/places/philly/re.json": {
    format: "places1", kinds: ["marketplace", "station"],
    places: [["Reading Terminal Market", 0, -7515931, 3995319, 1], ["Reading Viaduct", 1, 100, -200, 0, "rail park"]],
  },
};

function served(files = FILES) {
  const asked: string[] = [];
  const search = placeIndex("/places/", (url) => {
    asked.push(url);
    const body = files[url.replace(/\?.*/, "")];
    return Promise.resolve(body === undefined ? new Response("", { status: 404 }) : Response.json(body));
  });
  return { asked, search: async (query: string) => (await search("philly", query)).map(({ name }) => name) };
}

describe("matchesWords", () => {
  const market = searchWords("Reading Terminal Market");

  it("takes words in any order, partly typed, and with others between", () => {
    for (const query of ["reading market", "market reading", "READING term", "terminal"]) {
      expect(matchesWords(searchWords(query), market)).toBe(true);
    }
    expect(matchesWords(searchWords("reading market street"), market)).toBe(false);
    expect(matchesWords([], market)).toBe(false);
  });

  it("forgives one mistake in a long word when asked to", () => {
    for (const query of ["readng", "reeding market", "readding", "reaidng", "reading markte"]) {
      expect(matchesWords(searchWords(query), market), query).toBe(false);
      expect(matchesWords(searchWords(query), market, true), query).toBe(true);
    }
    expect(matchesWords(searchWords("reding makret"), market, true)).toBe(true);
    expect(matchesWords(searchWords("riding"), market, true)).toBe(false);
  });

  it("doesn't need the words that say little", () => {
    expect(matchesWords(queryWords("the high line"), searchWords("High Line"))).toBe(true);
    expect(matchesWords(queryWords("barnes and noble"), searchWords("Barnes & Noble"))).toBe(true);
    expect(queryWords("the of")).toEqual(["the", "of"]);
  });

  it("ignores accents, case, and apostrophes", () => {
    expect(searchWords("Joe’s Café & Bar, St. Mark's")).toEqual(["joes", "cafe", "bar", "st", "marks"]);
  });
});

describe("placeIndex", () => {
  it("finds places by their names and other names, with one download for each start", async () => {
    const { asked, search } = served();
    expect(await search("reading market")).toEqual(["Reading Terminal Market"]);
    expect(await search("reading")).toEqual(["Reading Terminal Market", "Reading Viaduct"]);
    expect(await search("reading rail")).toEqual(["Reading Viaduct"]);
    expect(await search("readinh market")).toEqual(["Reading Terminal Market"]);
    expect(asked).toHaveLength(2);
  });

  it("finds stations without the word, and by their railways", async () => {
    const { search } = served({
      "/places/philly/manifest.json": { format: "places1", files: ["wo"] },
      "/places/philly/wo.json": {
        format: "places1", kinds: ["rail:LIRR", "rail:Metro-North Railroad", "bar", "station"],
        places: [["Woodside", 0, 0, 0, 0], ["Woodlawn", 1, 0, 0, 0], ["Woodside Station Bar", 2, 0, 0, 0], ["61st Street Woodside", 3, 0, 0, 0]],
      },
    });
    expect(await search("woodside station")).toEqual(["Woodside", "Woodside Station Bar", "61st Street Woodside"]);
    expect(await search("wood septa")).toEqual(["Woodside Station Bar", "61st Street Woodside"]);
    expect(await search("wood lirr")).toEqual(["Woodside", "Woodside Station Bar"]);
    for (const query of ["metro-north wood", "metro north wood", "metronorth wood"]) {
      expect(await search(query), query).toEqual(["Woodlawn", "Woodside Station Bar"]);
    }
  });

  it("doesn't need a landmark's name to have \"building\"", async () => {
    const { search } = served({
      "/places/philly/manifest.json": { format: "places1", files: ["bu", "ca"] },
      "/places/philly/ca.json": {
        format: "places1", kinds: ["attraction", "shop"], places: [["United States Capitol", 0, 0, 0, 1], ["Capitol Books", 1, 0, 0, 0]],
      },
      "/places/philly/bu.json": { format: "places1", kinds: ["building"], places: [["Old Building", 0, 0, 0, 0]] },
    });
    expect(await search("capitol building")).toEqual(["United States Capitol"]);
    expect(await search("building")).toEqual(["Old Building"]);
  });

  it("downloads nothing for words no place has, or that say too little", async () => {
    const { asked, search } = served();
    expect(await search("the of a")).toEqual([]);
    expect(asked).toHaveLength(0);
    expect(await search("zzz")).toEqual([]);
    expect(asked).toHaveLength(1);
  });

  it("tries a failed download again", async () => {
    const files: Record<string, unknown> = {};
    const { search } = served(files);
    await expect(search("reading")).rejects.toThrow();
    Object.assign(files, FILES);
    expect(await search("reading market")).toEqual(["Reading Terminal Market"]);
  });

  it("reads coordinates from the place before, and refuses anything else", () => {
    expect(parsePlaces(FILES["/places/philly/re.json"])[1]?.point).toEqual([-75.15831, 39.95119]);
    expect(() => parsePlaces({ format: "places1", kinds: [], places: [["A", 0, 1, 1, 0]] })).toThrow();
    expect(() => parsePlaces([])).toThrow();
  });
});
