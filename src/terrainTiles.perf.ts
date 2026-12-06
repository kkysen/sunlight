import { describe, it } from "vitest";
import { readLocalData } from "./localTiles";
import { decodeTerrainTile, parseTerrainManifest } from "./terrainTiles";

/** The budget for decoding one tile (design: 2 ms). */
const BUDGET_MS = 2;

function median(sorted: number[]): number {
  return sorted[Math.floor(sorted.length / 2)] ?? NaN;
}

describe("terrain tile performance", () => {
  it("times decoding every real tile (informational, skipped without local tiles)", async (context) => {
    const manifestBytes = await readLocalData("terrain", "manifest.json");
    if (manifestBytes === null) {
      context.skip();
      return;
    }
    const { tiles } = parseTerrainManifest(JSON.parse(new TextDecoder().decode(manifestBytes)));
    const files: Array<{ name: string; noData: number; bytes: Uint8Array }> = [];
    for (const entry of tiles) {
      const bytes = await readLocalData("terrain", `15/${entry.x}/${entry.y}.bin`);
      if (bytes === null) {
        throw new Error(`tile ${entry.x}/${entry.y} is in the manifest but missing`);
      }
      files.push({ name: `${entry.x}/${entry.y}`, noData: entry.noData, bytes });
    }
    // Two warm-up passes over a few tiles, then the timed pass over all of them.
    for (let i = 0; i < 40; i++) {
      decodeTerrainTile((files[i % files.length] as { bytes: Uint8Array }).bytes);
    }
    const timed = files.map(({ name, noData, bytes }) => {
      const start = performance.now();
      decodeTerrainTile(bytes);
      return { name, noData, ms: performance.now() - start };
    });
    const report = (label: string, group: typeof timed): void => {
      const sorted = group.map((t) => t.ms).sort((a, b) => a - b);
      const worst = group.reduce((a, b) => (b.ms > a.ms ? b : a));
      console.log(
        `terrain decode, ${label} (${group.length} tiles): median ${median(sorted).toFixed(2)} ms, `
          + `95th percentile ${(sorted[Math.floor(sorted.length * 0.95)] ?? NaN).toFixed(2)} ms, `
          + `largest ${worst.ms.toFixed(2)} ms (${worst.name}), budget ${BUDGET_MS} ms`,
      );
    };
    report("all", timed);
    report("with no NODATA", timed.filter((t) => t.noData === 0));
    report("with NODATA", timed.filter((t) => t.noData > 0));
  });
});
