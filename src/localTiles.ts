/**
 * Test and timing helper: read the locally built tiles from `pipeline/`,
 * from `$SUNLIGHT_TILES_DIR` or else `.scratch/buildings/tiles/` in the repo.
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
  return new URL("../.scratch/buildings/tiles/", import.meta.url);
}

/** A file under the tiles directory, or null when it isn't there. */
export async function readLocal(path: string): Promise<Uint8Array | null> {
  // `node:fs` without Node's types in the app's `tsconfig.json`, so it's narrowed instead.
  const specifier = "node:fs/promises";
  const fs: unknown = await import(/* @vite-ignore */ specifier);
  if (!isReadFile(fs)) {
    return null;
  }
  try {
    return await fs.readFile(new URL(path, tilesDir()));
  } catch {
    return null;
  }
}
