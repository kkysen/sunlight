import type { StyleSpecification } from "maplibre-gl";
import { describe, expect, it } from "vitest";
import { TRANSIT_IDS, walkingStyle } from "./basemap";

const style: StyleSpecification = {
  version: 8,
  sources: { openmaptiles: { type: "vector", url: "tiles", attribution: "Map credit" } },
  layers: [
    { id: "background", type: "background" },
    { id: "building", type: "fill", source: "openmaptiles", "source-layer": "building", maxzoom: 14 },
    { id: "building-3d", type: "fill-extrusion", source: "openmaptiles", "source-layer": "building" },
    { id: "street", type: "symbol", source: "openmaptiles", "source-layer": "transportation_name" },
  ],
};

describe("walking map", () => {
  it("retains attribution, draws flat roofs, and puts rail labels above streets and tracks below", () => {
    const adapted = walkingStyle(style, true, "subway.geojson");
    const ids = adapted.layers.map(({ id }) => id);
    expect(adapted.sources).toMatchObject(style.sources);
    expect(adapted.layers.find(({ id }) => id === "subway-line")?.minzoom).toBeUndefined();
    expect(ids).not.toContain("building-3d");
    expect(adapted.layers.find(({ id }) => id === "building")?.maxzoom).toBe(24);
    expect(ids.indexOf("subway-line")).toBeLessThan(ids.indexOf("street"));
    expect(ids.indexOf("station-name")).toBeGreaterThan(ids.indexOf("street"));
    expect(style.layers).toHaveLength(4);
    expect(style.layers[1]?.maxzoom).toBe(14);
  });

  it("restores a saved style after context loss without duplicating transit layers", () => {
    for (const visible of [true, false]) {
      const saved = walkingStyle(style, visible, "subway.geojson");
      const restored = walkingStyle(saved, visible, "subway.geojson");
      expect(restored).toEqual(saved);
      for (const id of TRANSIT_IDS) {
        const matches = restored.layers.filter((layer) => layer.id === id);
        expect(matches).toHaveLength(1);
        expect(matches[0]?.layout?.visibility ?? "visible").toBe(visible ? "visible" : "none");
      }
    }
  });

  it("passes through a style without the expected source unchanged", () => {
    const unknown: StyleSpecification = { version: 8, sources: {}, layers: [] };
    expect(walkingStyle(unknown, true, "subway.geojson")).toBe(unknown);
  });
});
