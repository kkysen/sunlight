/**
 * Test and timing helper: read the served tiles, as `pipeline/merge_cities.py` writes them:
 * the buildings' from `$SUNLIGHT_TILES_DIR` or else `public/data/buildings/` in the repo (`readLocal`),
 * or any kind's, from `$SUNLIGHT_DATA_DIR` or else `public/data/<kind>/` (`readLocalData`).
 */

interface ReadFile {
  readFile(path: URL): Promise<Uint8Array>;
}

function isReadFile(value: unknown): value is ReadFile {
  return typeof value === "object" && value !== null && "readFile" in value
    && typeof value.readFile === "function";
}

function tilesDir(): URL {
  const fromEnv: unknown = import.meta.env["SUNLIGHT_TILES_DIR"];
  if (typeof fromEnv === "string" && fromEnv !== "") {
    return new URL(`file://${fromEnv.replace(/\/?$/, "/")}`);
  }
  return new URL("../public/data/buildings/", import.meta.url);
}

function dataDir(kind: string): URL {
  const fromEnv: unknown = import.meta.env["SUNLIGHT_DATA_DIR"];
  if (typeof fromEnv === "string" && fromEnv !== "") {
    return new URL(`${kind}/`, `file://${fromEnv.replace(/\/?$/, "/")}`);
  }
  return new URL(`../public/data/${kind}/`, import.meta.url);
}

async function readFrom(dir: URL, path: string): Promise<Uint8Array | null> {
  // `node:fs` without Node's types in the app's `tsconfig.json`, so it's narrowed instead.
  const specifier = "node:fs/promises";
  const fs: unknown = await import(/* @vite-ignore */ specifier);
  if (!isReadFile(fs)) {
    return null;
  }
  try {
    return await fs.readFile(new URL(path, dir));
  } catch {
    return null;
  }
}

/** A file under the tiles directory, or null when it isn't there. */
export function readLocal(path: string): Promise<Uint8Array | null> {
  return readFrom(tilesDir(), path);
}

/**
 * A file of one kind's tiles (`terrain`, `trees`, `walk`, ...), or null when it isn't there:
 * `<path>` under `$SUNLIGHT_DATA_DIR/<kind>/` (an absolute path to a `public/data`, as CI's)
 * or else under `public/data/<kind>/` in the repo.
 */
export function readLocalData(kind: string, path: string): Promise<Uint8Array | null> {
  return readFrom(dataDir(kind), path);
}

/**
 * A file of one kind's raw download (`.scratch/<kind>/raw/` in the repo, never in CI),
 * or null when it isn't there.
 */
export function readLocalRaw(kind: string, path: string): Promise<Uint8Array | null> {
  return readFrom(new URL(`../.scratch/${kind}/raw/`, import.meta.url), path);
}

/** A file checked in under `src/fixtures/`; throws when it isn't there. */
export async function readFixture(name: string): Promise<Uint8Array> {
  const bytes = await readFrom(new URL("./fixtures/", import.meta.url), name);
  if (bytes === null) {
    throw new Error(`missing fixture ${name}`);
  }
  return bytes;
}
