import { describe, expect, it } from "vitest";
import { addressIndex, matchesStreet, parseAddress, streetWords } from "./addressSearch";

const FILES: Record<string, unknown> = {
  "/places/nyc-addresses/manifest.json": { format: "addresses1", files: ["5", "6", "93", "ame", "ave", "chr", "nor"] },
  "/places/nyc-addresses/5.json": {
    format: "addresses1",
    streets: [
      ["5th Ave", "Brooklyn", "11215", "350 352", [-7398000, 4067000, 10, -20]],
      ["5th Ave", "Manhattan", "10118", "350", [-7398500, 4074800]],
      ["E 5th St", "Manhattan", "10009", "350", [-7398100, 4072400]],
    ],
  },
  "/places/nyc-addresses/6.json": {
    format: "addresses1", streets: [["6th Ave", "Manhattan", "10020", "1260", [-7397900, 4076000], "Ave Of The Americas"]],
  },
  "/places/nyc-addresses/93.json": { format: "addresses1", streets: [["93rd St", "Queens", "11369", "25-07 25-09A", [-7387600, 4076300, 5, 5]]] },
  "/places/nyc-addresses/ave.json": { format: "addresses1", streets: [["Ave N", "Brooklyn", "11230", "1200", [-7396000, 4061000]]] },
  "/places/nyc-addresses/chr.json": { format: "addresses1", streets: [["Christopher St", "Manhattan", "10014", "10", [-7400000, 4073400]]] },
};
FILES["/places/nyc-addresses/ame.json"] = FILES["/places/nyc-addresses/6.json"];

function served() {
  const asked: string[] = [];
  const search = addressIndex("/places/", (url) => {
    asked.push(url);
    const body = FILES[url.replace(/\?.*/, "")];
    return Promise.resolve(body === undefined ? new Response("", { status: 404 }) : Response.json(body));
  });
  return {
    asked,
    search: async (text: string) => {
      const query = parseAddress(text);
      return query === null ? null : (await search("nyc", query)).map(({ name, area }) => `${name}, ${area}`);
    },
  };
}

describe("streetWords", () => {
  it("spells them out", () => {
    // The same cases are in `pipeline/address_test.py`.
    for (const [street, expected] of Object.entries({
      "E 5TH ST": "east 5 street",
      "ST MARKS PL": "saint marks place",
      "AVE ST JOHN": "avenue saint john",
      "BAY ST S": "bay street south",
      "MC DONALD AVE": "mcdonald avenue",
      "MAC DOUGAL ST": "macdougal street",
      "GRAND CONC": "grand concourse",
      "AVE N": "avenue north",
      "BCH 85 ST": "beach 85 street",
      "D'AURIA ST": "dauria street",
      "Fifth Avenue": "5 avenue",
    })) {
      expect(streetWords(street).join(" ")).toBe(expected);
    }
  });
});

describe("parseAddress", () => {
  it("takes the city, borough, zip code, and apartment off the street", () => {
    const fifth = { number: "350", street: ["5", "avenue"], borough: null, zip: null };
    expect(parseAddress("350 5th Ave")).toEqual(fifth);
    expect(parseAddress("350 fifth avenue, New York, NY 10118")).toEqual({ ...fifth, zip: "10118" });
    expect(parseAddress("350 5 av apt 4B brooklyn ny")).toEqual(fifth);
    expect(parseAddress("350 5 av brooklyn ny 11215")).toEqual({ ...fifth, borough: "brooklyn", zip: "11215" });
    expect(parseAddress("350 5th ave #3, Brooklyn")).toEqual({ ...fifth, borough: "brooklyn" });
    expect(parseAddress("350 1/2 5th ave ny 10118-0110")).toEqual({ ...fifth, zip: "10118" });
    expect(parseAddress("25-07 93rd st")).toEqual({ number: "2507", street: ["93", "street"], borough: null, zip: null });
  });

  it("keeps a street named after a place", () => {
    expect(parseAddress("100 manhattan ave")?.street).toEqual(["manhattan", "avenue"]);
    expect(parseAddress("100 manhattan")?.street).toEqual(["manhattan"]);
    expect(parseAddress("1 new york plaza")?.street).toEqual(["new", "york", "plaza"]);
  });

  it("takes numbers that are spelled out", () => {
    const streets = {
      "twenty-third st": "23", "fifth st": "5", "fortieth street": "40", "ninety ninth st": "99", "one hundred twenty-fifth st": "125",
      "one hundred and tenth st": "110", "hundredth st": "100", "one hundred first st": "101",
    };
    for (const [street, number] of Object.entries(streets)) {
      expect(parseAddress(`10 w ${street}`)?.street, street).toEqual(["west", number, "street"]);
    }
  });

  it("takes streets named only with common words", () => {
    expect(parseAddress("1 ct sq")?.street).toEqual(["court", "square"]);
    expect(parseAddress("157-02 station rd")?.street).toEqual(["station", "road"]);
  });

  it("leaves other searches alone", () => {
    for (const query of ["reading market", "30th street station", "350", "350 ", "7-eleven", "14 st", "8 av", "72nd st station", "72 st station", "1 train"]) {
      expect(parseAddress(query), query).toBeNull();
    }
  });
});

describe("matchesStreet", () => {
  it("takes numbers and letters whole, and words partly typed", () => {
    expect(matchesStreet(["5"], ["55", "street"], "forgiving")).toBe(false);
    expect(matchesStreet(["5", "av"], ["5", "avenue"], "start")).toBe(true);
    expect(matchesStreet(["chris"], ["christopher", "street"], "start")).toBe(true);
    expect(matchesStreet(["chris"], ["christopher", "street"], "whole")).toBe(false);
    expect(matchesStreet(["w"], ["west", "street"], "forgiving")).toBe(false);
  });
});

describe("addressIndex", () => {
  it("finds an address in each borough that has it, or only in the one asked for", async () => {
    const { asked, search } = served();
    expect(await search("350 5th ave")).toEqual(["350 5th Ave, Brooklyn 11215", "350 5th Ave, Manhattan 10118"]);
    expect(await search("350 5th ave brooklyn")).toEqual(["350 5th Ave, Brooklyn 11215"]);
    // Nothing's there, so the zip code must be wrong.
    expect(await search("350 5th ave 10001")).toHaveLength(2);
    expect(await search("350 east 5th")).toEqual(["350 E 5th St, Manhattan 10009"]);
    expect(await search("351 5th ave")).toEqual([]);
    expect(asked).toHaveLength(2);
  });

  it("adds up the steps to a number's point", async () => {
    const query = parseAddress("352 5th ave");
    const search = addressIndex("/places/", (url) => Promise.resolve(Response.json(FILES[url.replace(/\?.*/, "")])));
    expect((await search("nyc", query!))[0]?.point).toEqual([-73.9799, 40.6698]);
  });

  it("knows Queens's hyphens, other names, streets with only common words, and one mistake", async () => {
    const { search } = served();
    expect(await search("2507 93 st")).toEqual(["25-07 93rd St, Queens 11369"]);
    expect(await search("25-09a 93rd street")).toEqual(["25-09A 93rd St, Queens 11369"]);
    expect(await search("1260 avenue of the americas")).toEqual(["1260 6th Ave, Manhattan 10020"]);
    expect(await search("1200 avenue n")).toEqual(["1200 Ave N, Brooklyn 11230"]);
    expect(await search("10 christohper st")).toEqual(["10 Christopher St, Manhattan 10014"]);
    expect(await search("10 nowhere st")).toEqual([]);
  });

  it("finds a street whose type is still being typed or is misspelled", async () => {
    const { search } = served();
    for (const query of ["350 east 5th s", "350 east 5th stree", "350 east 5th streat"]) {
      expect(await search(query), query).toEqual(["350 E 5th St, Manhattan 10009"]);
    }
  });

  it("looks past a neighborhood or a floor, but not past a street without that number", async () => {
    const { search } = served();
    for (const query of ["10 christopher st west village", "10 christopher st fl 3", "10 christopher st 3rd floor"]) {
      expect(await search(query), query).toEqual(["10 Christopher St, Manhattan 10014"]);
    }
    expect(await search("352 e 5th st")).toEqual([]);
  });
});
