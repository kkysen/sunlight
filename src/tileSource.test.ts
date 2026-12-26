import { describe, expect, it } from "vitest";
import { encode } from "./testTiles";
import {
  boundsSteps,
  buildingsForArea,
  buildingsReaching,
  checkedDecoder,
  DATA_FAILURE_RETRY_MS,
  DATA_MISMATCH_RECHECK_MS,
  DATA_RECHECK_MS,
  heldTiles,
  loadBuildingData,
  manifestVersion,
  parseManifest,
  releaseSource,
  TileCache,
  TileMismatchError,
  tilesReaching,
  type Bounds,
  type ManifestTile,
} from "./tileSource";
import { decodeTile, gridToLat, gridToLng, TILE_UNITS } from "./tiles";

const TX = 9650;
const TY = 12320;
/** Ground meters per grid unit in this tile. */
const M_PER_UNIT = (40_075_016.686 * Math.cos((gridToLat(TY * TILE_UNITS) * Math.PI) / 180)) / 2 ** 31;
const units = (m: number): number => Math.round(m / M_PER_UNIT);

/** A box in tile `TX`, `TY`'s local meters (x east, y south from its northwest corner). */
function area(west: number, north: number, east: number, south: number): Bounds {
  return {
    west: gridToLng(TX * TILE_UNITS + units(west)),
    south: gridToLat(TY * TILE_UNITS + units(south)),
    east: gridToLng(TX * TILE_UNITS + units(east)),
    north: gridToLat(TY * TILE_UNITS + units(north)),
  };
}

function fullTile(x: number, y: number): ManifestTile {
  return { x, y, buildings: 1, minX: 0, minY: 0, maxX: TILE_UNITS - 1, maxY: TILE_UNITS - 1 };
}

function manifestJson(tiles: ManifestTile[], maxHeightM = 100): Record<string, unknown> & { tiles: Record<string, number[]> } {
  const steps = tiles.map(boundsSteps);
  return {
    format: "SLB2", tileZoom: 15, coordZoom: 31, simplifyM: 0.1, buildings: tiles.length,
    maxHeightM, maxOverhangM: 10, boundsUnits: 256,
    tiles: {
      x: tiles.map((tile) => tile.x),
      y: tiles.map((tile) => tile.y),
      buildings: tiles.map((tile) => tile.buildings),
      minX: steps.map((tile) => tile.minX),
      minY: steps.map((tile) => tile.minY),
      maxX: steps.map((tile) => tile.maxX),
      maxY: steps.map((tile) => tile.maxY),
    },
  };
}

/** The sun due south, 45 degrees up: shadows point north, as long as buildings are tall. */
const SOUTH_45 = { azimuthDeg: 180, altitudeDeg: 45 };

describe("parseManifest", () => {
  it("reads a valid manifest", () => {
    const manifest = parseManifest(manifestJson([fullTile(TX, TY)]));
    expect(manifest.maxHeightM).toBe(100);
    expect(manifest.tiles).toEqual([fullTile(TX, TY)]);
  });

  it("rejects other formats and malformed tiles", () => {
    expect(() => parseManifest(null)).toThrow();
    expect(() => parseManifest({ ...manifestJson([]), format: "SLB1" })).toThrow(/format/);
    expect(() => parseManifest({ ...manifestJson([]), tiles: [] })).toThrow(/tiles/);
    expect(() => parseManifest({ ...manifestJson([]), boundsUnits: 1 })).toThrow(/bounds/);
    const json = manifestJson([fullTile(TX, TY)]);
    for (const minX of [["0"], [0, 0], [], undefined]) {
      expect(() => parseManifest({ ...json, tiles: { ...json.tiles, minX } })).toThrow(/minX/);
    }
  });

  it("reads bounds that hold the content, and end in the same tiles", () => {
    for (const at of [-65_537, -65_536, -257, -256, -1, 0, 1, 255, 256, 65_279, 65_535, 65_536]) {
      const [tile] = parseManifest(manifestJson([{ ...fullTile(TX, TY), minX: at, minY: at, maxX: at, maxY: at }])).tiles;
      expect(tile?.minX).toBe(tile?.minY);
      expect(tile?.maxX).toBe(tile?.maxY);
      expect(tile?.minX).toBeLessThanOrEqual(at);
      expect(tile?.minX).toBeGreaterThan(at - 256);
      expect(tile?.maxX).toBeGreaterThanOrEqual(at);
      expect(tile?.maxX).toBeLessThan(at + 256);
      expect([tile?.minX, tile?.maxX].map((x) => Math.floor((x ?? NaN) / TILE_UNITS))).toEqual(
        Array(2).fill(Math.floor(at / TILE_UNITS)),
      );
    }
  });
});

describe("manifestVersion", () => {
  it("is a stable 16-digit hex hash that changes with the text", async () => {
    const a = await manifestVersion('{"a":1}');
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(await manifestVersion('{"a":1}')).toBe(a);
    expect(await manifestVersion('{"a":2}')).not.toBe(a);
  });
});

describe("tilesReaching", () => {
  const manifest = parseManifest(manifestJson([
    fullTile(TX, TY - 1),
    fullTile(TX, TY),
    fullTile(TX, TY + 1),
  ]));
  // 50 m north of the tile's south edge.
  const nearSouthEdge = area(400, 900 - 60, 410, 900 - 50);

  it("includes tiles on the sun's side within the tallest shadow, not the far side", () => {
    // A 100 m shadow reaches 50 m into the tile from the tile to the south.
    const tiles = tilesReaching(manifest, nearSouthEdge, SOUTH_45);
    expect(tiles.map((t) => t.y)).toEqual([TY, TY + 1]);
  });

  it("drops the neighbor when the shadows are too short", () => {
    const tiles = tilesReaching(manifest, nearSouthEdge, { azimuthDeg: 180, altitudeDeg: 80 });
    expect(tiles.map((t) => t.y)).toEqual([TY]);
  });

  it("honors the shadow length cap", () => {
    const tiles = tilesReaching(manifest, nearSouthEdge, SOUTH_45, 20);
    expect(tiles.map((t) => t.y)).toEqual([TY]);
  });

  it("is empty with the sun down", () => {
    expect(tilesReaching(manifest, nearSouthEdge, { azimuthDeg: 180, altitudeDeg: -1 })).toEqual([]);
  });
});

/** A 10 m square building whose northwest corner is at local meters (x, y). */
function square(x: number, y: number, heightDm: number): [number, Array<Array<Array<[number, number]>>>] {
  const [x0, y0, x1, y1] = [units(x), units(y), units(x + 10), units(y + 10)];
  return [heightDm, [[[[x0, y0], [x0, y1], [x1, y1], [x1, y0]]]]];
}

describe("buildingsReaching", () => {
  // Buildings 40 m south of the area (its south edge at y = 100 m, theirs from 140 m).
  const tile = decodeTile(encode(TX, TY, [
    square(100, 140, 1000), // 100 m tall: a 100 m shadow reaches the area.
    square(130, 140, 100), // 10 m tall: a 10 m shadow doesn't.
    square(100, 50, 30), // Inside the area: always counts.
  ]));
  const target = area(90, 50, 200, 100);

  it("keeps buildings whose footprint or shadow reaches the area", () => {
    const heights = buildingsReaching([tile], target, SOUTH_45).map((b) => b.heightM);
    expect(heights).toEqual([100, 3]);
  });

  it("keeps none with the sun down", () => {
    expect(buildingsReaching([tile], target, { azimuthDeg: 180, altitudeDeg: -5 })).toEqual([]);
  });

  it("uses the capped length", () => {
    const heights = buildingsReaching([tile], target, SOUTH_45, 30).map((b) => b.heightM);
    expect(heights).toEqual([3]);
  });
});

function tileBytes(x: number, y: number): Uint8Array<ArrayBuffer> {
  return encode(x, y, [square(10, 10, 50)]);
}

describe("TileCache", () => {
  it("shares fetches, evicts the least recently used, and retries failures", async () => {
    const fetched: string[] = [];
    let failNext = true;
    const cache = new TileCache((x, y) => {
      fetched.push(`${x}/${y}`);
      if (x === 3 && failNext) {
        failNext = false;
        return Promise.reject(new Error("offline"));
      }
      return Promise.resolve(tileBytes(x, y));
    }, 2, decodeTile);

    const [a, b] = await Promise.all([cache.get(1, 0), cache.get(1, 0)]);
    expect(a).toBe(b);
    await cache.get(2, 0);
    await cache.get(1, 0); // 1 is now the most recent, so 2 goes first.
    // Adding 3 evicts 2; then 3's failure drops it too.
    await expect(cache.get(3, 0)).rejects.toThrow("offline");
    expect(cache.size).toBe(1);
    await cache.get(3, 0); // Retried.
    await cache.get(1, 0);
    await cache.get(2, 0); // Fetched again, evicting 3.
    await cache.get(1, 0);
    await cache.get(3, 0);
    expect(fetched).toEqual(["1/0", "2/0", "3/0", "3/0", "2/0", "3/0"]);
    expect(cache.size).toBe(2);
  });
});

describe("heldTiles", () => {
  it("keeps every tile read, past the cache's capacity, and retries failures", async () => {
    const fetched: string[] = [];
    let failNext = true;
    const cache = new TileCache((x, y) => {
      fetched.push(`${x}/${y}`);
      if (x === 3 && failNext) {
        failNext = false;
        return Promise.reject(new Error("offline"));
      }
      return Promise.resolve(tileBytes(x, y));
    }, 1, decodeTile);
    const held = heldTiles(cache);

    const first = await held.get(1, 0);
    await held.get(2, 0); // Pushes 1 out of the cache, but not out of `held`.
    expect(await held.get(1, 0)).toBe(first);
    await expect(held.get(3, 0)).rejects.toThrow("offline");
    await held.get(3, 0); // Retried.
    await held.get(3, 0);
    await held.get(2, 0);
    expect(fetched).toEqual(["1/0", "2/0", "3/0", "3/0"]);
    // The cache itself still holds only one, so a new `heldTiles` reads 1 again.
    await heldTiles(cache).get(1, 0);
    expect(fetched).toEqual(["1/0", "2/0", "3/0", "3/0", "1/0"]);
  });

  it("keeps the tiles it reads again the most recently used in the cache", async () => {
    const fetched: string[] = [];
    const cache = new TileCache((x, y) => {
      fetched.push(`${x}/${y}`);
      return Promise.resolve(tileBytes(x, y));
    }, 2, decodeTile);
    const held = heldTiles(cache);
    await held.get(1, 0);
    await held.get(2, 0);
    await held.get(1, 0); // Served from `held`, but 1 is now the most recent in the cache too.
    await cache.get(3, 0); // So this evicts 2, not 1.
    await cache.get(1, 0);
    expect(fetched).toEqual(["1/0", "2/0", "3/0"]);
    await held.get(2, 0); // A touch of a tile the cache evicted doesn't bring it back.
    expect(cache.size).toBe(2);
  });
});

/** A manifest entry that matches {@link tileBytes}. */
function servedTile(x: number, y: number): ManifestTile {
  return { ...fullTile(x, y), ...decodeTile(tileBytes(x, y)).extent };
}

describe("loadBuildingData and buildingsForArea", () => {
  const manifestText = JSON.stringify(manifestJson([servedTile(TX, TY), servedTile(TX, TY + 1)]));

  function fakeFetch(
    requested: string[],
    tile: (x: number, y: number) => Uint8Array<ArrayBuffer> = tileBytes,
  ): (url: string, init?: RequestInit) => Promise<Response> {
    return (url, init) => {
      requested.push(url);
      if (url === "/data/manifest.json") {
        expect(init?.cache).toBe("no-cache");
        return Promise.resolve(new Response(manifestText));
      }
      const match = /^\/data\/15\/(\d+)\/(\d+)\.bin\?v=[0-9a-f]{16}$/.exec(url);
      if (match !== null && match[2] === String(TY)) {
        return Promise.resolve(new Response(tile(Number(match[1]), Number(match[2]))));
      }
      return Promise.resolve(new Response("not found", { status: 404 }));
    };
  }

  it("tags tile URLs with the manifest's version and counts missing tiles", async () => {
    const requested: string[] = [];
    const data = await loadBuildingData("/data/", fakeFetch(requested));
    expect(data.version).toBe(await manifestVersion(manifestText));
    const result = await buildingsForArea(data, area(0, 0, 100, 900), SOUTH_45);
    expect(result).toMatchObject({ tiles: 2, failedTiles: 1 });
    expect(result.buildings).toHaveLength(1);
    expect(requested).toEqual([
      "/data/manifest.json",
      `/data/15/${TX}/${TY}.bin?v=${data.version}`,
      `/data/15/${TX}/${TY + 1}.bin?v=${data.version}`,
    ]);
  });

  it("rejects a tile of another release and reports it", async () => {
    // A newer release's tile, served under this manifest's `?v=` (Pages ignores the query).
    const newer = (x: number, y: number): Uint8Array<ArrayBuffer> => encode(x, y, [square(10, 10, 50), square(40, 10, 80)]);
    let mismatches = 0;
    const data = await loadBuildingData("/data/", fakeFetch([], newer), undefined, () => {
      mismatches += 1;
    });
    await expect(data.tiles.get(TX, TY)).rejects.toBeInstanceOf(TileMismatchError);
    expect(mismatches).toBe(1);
    const result = await buildingsForArea(data, area(0, 0, 100, 900), SOUTH_45);
    expect(result).toMatchObject({ tiles: 2, failedTiles: 2, buildings: [] });
  });

  it("rejects when there's no manifest", async () => {
    const missing = (): Promise<Response> => Promise.resolve(new Response("", { status: 404 }));
    await expect(loadBuildingData("/data/", missing)).rejects.toThrow(/404/);
    const html = (): Promise<Response> => Promise.resolve(new Response("<!doctype html>"));
    await expect(loadBuildingData("/data/", html)).rejects.toThrow();
  });
});

describe("checkedDecoder", () => {
  const entry = servedTile(TX, TY);

  it("passes a tile that matches its entry", () => {
    const decode = checkedDecoder([entry], decodeTile, (tile) => tile.count === 1);
    expect(decode(tileBytes(TX, TY), TX, TY).count).toBe(1);
  });

  it("rejects a tile whose format, address, or content disagrees, or that isn't listed", () => {
    let mismatches = 0;
    const onMismatch = (): void => {
      mismatches += 1;
    };
    const entries = [entry, { ...entry, x: TX + 1 }];
    const decode = checkedDecoder(entries, decodeTile, (tile) => tile.count === 2, onMismatch);
    expect(() => decode(Uint8Array.from([...tileBytes(TX, TY), 0]), TX, TY)).toThrow(/format/);
    expect(() => decode(tileBytes(TX, TY), TX + 1, TY)).toThrow(/address/);
    expect(() => decode(tileBytes(TX, TY), TX, TY)).toThrow(/content/);
    expect(() => decode(tileBytes(TX, TY), TX, TY + 5)).toThrow(TileMismatchError);
    expect(mismatches).toBe(4);
  });
});

describe("releaseSource", () => {
  interface Fake {
    version: string;
    id: number;
    onMismatch: () => void;
  }

  /** A fake data release behind a clock: `deploy` sets what a load sees, `fail` makes loads reject. */
  function setup(failureRetryMs?: number): {
    get: () => Promise<Fake>;
    loads: () => number;
    deploy: (version: string) => void;
    fail: (failing: boolean) => void;
    at: (ms: number) => void;
  } {
    let t = 0;
    let deployed = "a";
    let failing = false;
    let count = 0;
    const get = releaseSource(
      (onMismatch): Promise<Fake> => {
        count += 1;
        return failing
          ? Promise.reject(new Error("offline"))
          : Promise.resolve({ version: deployed, id: count, onMismatch });
      },
      { failureRetryMs, now: () => t },
    );
    return {
      get,
      loads: () => count,
      deploy: (version) => {
        deployed = version;
      },
      fail: (value) => {
        failing = value;
      },
      at: (ms) => {
        t = ms;
      },
    };
  }

  it("loads once for concurrent requests and keeps the copy for an hour", async () => {
    const source = setup();
    const [first, second] = await Promise.all([source.get(), source.get()]);
    expect(first).toBe(second);
    source.at(DATA_RECHECK_MS - 1);
    expect(await source.get()).toBe(first);
    expect(source.loads()).toBe(1);
  });

  it("rechecks after an hour, keeping the copy and its tiles when the release is the same", async () => {
    const source = setup();
    const first = await source.get();
    source.at(DATA_RECHECK_MS);
    expect(await source.get()).toBe(first);
    expect(source.loads()).toBe(2);
    // Confirmed now, so the next recheck is an hour from here.
    source.at(2 * DATA_RECHECK_MS - 1);
    await source.get();
    expect(source.loads()).toBe(2);
  });

  it("swaps in a new release, leaving the old copy to requests that hold it", async () => {
    const source = setup();
    const old = await source.get();
    source.deploy("b");
    source.at(DATA_RECHECK_MS);
    const fresh = await source.get();
    expect(fresh).toMatchObject({ version: "b", id: 2 });
    expect(old).toMatchObject({ version: "a", id: 1 });
  });

  it("rechecks a minute after a tile disagrees, ignoring tiles of a replaced copy", async () => {
    const source = setup();
    const old = await source.get();
    source.deploy("b");
    old.onMismatch();
    source.at(DATA_MISMATCH_RECHECK_MS - 1);
    expect(await source.get()).toBe(old);
    source.at(DATA_MISMATCH_RECHECK_MS);
    const fresh = await source.get();
    expect(fresh.version).toBe("b");
    old.onMismatch();
    source.at(2 * DATA_MISMATCH_RECHECK_MS);
    expect(await source.get()).toBe(fresh);
    expect(source.loads()).toBe(2);
  });

  it("keeps the held copy when a recheck fails, and tries again later", async () => {
    const source = setup();
    const first = await source.get();
    source.fail(true);
    source.at(DATA_RECHECK_MS);
    expect(await source.get()).toBe(first);
    source.at(DATA_RECHECK_MS + DATA_FAILURE_RETRY_MS - 1);
    expect(await source.get()).toBe(first);
    expect(source.loads()).toBe(2);
    source.fail(false);
    source.deploy("b");
    source.at(DATA_RECHECK_MS + DATA_FAILURE_RETRY_MS);
    expect((await source.get()).version).toBe("b");
  });

  it("rejects without a copy, retrying after `failureRetryMs`", async () => {
    const source = setup(1000);
    source.fail(true);
    await expect(source.get()).rejects.toThrow(/offline/);
    source.fail(false);
    source.at(999);
    await expect(source.get()).rejects.toThrow(/offline/);
    expect(source.loads()).toBe(1);
    source.at(1000);
    expect((await source.get()).id).toBe(2);
  });

  it("gives a new release a fresh tile cache and tile URLs", async () => {
    let maxHeightM = 100;
    const requested: string[] = [];
    const fetchFn = (url: string): Promise<Response> => {
      requested.push(url);
      if (url === "/data/manifest.json") {
        return Promise.resolve(new Response(JSON.stringify(manifestJson([servedTile(TX, TY)], maxHeightM))));
      }
      return Promise.resolve(new Response(tileBytes(TX, TY)));
    };
    let t = 0;
    const get = releaseSource(
      (onMismatch) => loadBuildingData("/data/", fetchFn, undefined, onMismatch),
      { now: () => t },
    );
    const old = await get();
    await old.tiles.get(TX, TY);
    maxHeightM = 200;
    t = DATA_RECHECK_MS;
    const fresh = await get();
    expect(fresh.version).not.toBe(old.version);
    expect(fresh.tiles).not.toBe(old.tiles);
    expect(fresh.tiles.size).toBe(0);
    await fresh.tiles.get(TX, TY);
    expect(requested.at(-1)).toBe(`/data/15/${TX}/${TY}.bin?v=${fresh.version}`);
  });
});
