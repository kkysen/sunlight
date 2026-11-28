import type { GeoJSONSource, Map as MapLibreMap } from "maplibre-gl";
import type { FeatureCollection } from "geojson";
import { isSunUp } from "./shadow";
import { isShadowResponse, type ShadowRequest, type ShadowResponse } from "./shadowProtocol";
import type { SunPosition } from "./sun";
import type { Bounds } from "./tileSource";

/** Current building shadows on the map, computed in `src/shadowWorker.ts`. */

/**
 * Lowest zoom with shadows.
 * Below it a phone's view holds thousands of buildings per screen (too slow to union),
 * dozens of tiles to fetch, and shadows only a few pixels wide.
 */
export const MIN_SHADOW_ZOOM = 15;

/**
 * Extra area computed around the view on each side, as a fraction of its size,
 * so a small pan shows shadows at the edges before the next update arrives.
 * Kept small because the union's cost grows with the area.
 */
const VIEW_PADDING = 0.1;

const SOURCE_ID = "sunlight-shadows";
const LAYER_ID = "sunlight-shadows";

export interface ShadowLayer {
  /** Recompute for the current view and this sun (at the map center). */
  update(sun: SunPosition): void;
}

const EMPTY: FeatureCollection = { type: "FeatureCollection", features: [] };

function paddedBounds(map: MapLibreMap): Bounds {
  const bounds = map.getBounds();
  const padX = (bounds.getEast() - bounds.getWest()) * VIEW_PADDING;
  const padY = (bounds.getNorth() - bounds.getSouth()) * VIEW_PADDING;
  return {
    west: bounds.getWest() - padX,
    south: bounds.getSouth() - padY,
    east: bounds.getEast() + padX,
    north: bounds.getNorth() + padY,
  };
}

/** Under the base map's buildings and labels, above its land, water, and roads. */
function layerBelow(map: MapLibreMap): string | undefined {
  if (map.getLayer("building") !== undefined) {
    return "building";
  }
  return map.getStyle().layers.find((layer) => layer.type === "symbol")?.id;
}

/**
 * Add the shadow layer and its worker.
 * `setNote` shows a short message in the sun panel, or clears it with null.
 */
export function addShadowLayer(map: MapLibreMap, setNote: (note: string | null) => void): ShadowLayer {
  const worker = new Worker(new URL("./shadowWorker.ts", import.meta.url), { type: "module" });
  let source: GeoJSONSource | null = null;
  let pendingSun: SunPosition | null = null;
  /** Id of the latest request: any other response is stale. */
  let currentId = 0;
  let drawn = false;
  let reportedUnavailable = false;

  const clear = (): void => {
    if (drawn && source !== null) {
      source.setData(EMPTY);
      drawn = false;
    }
  };

  const show = (response: ShadowResponse): void => {
    switch (response.type) {
      case "shadow":
        source?.setData({
          type: "Feature",
          geometry: { type: "MultiPolygon", coordinates: response.polygons },
          properties: {},
        });
        drawn = true;
        setNote(response.failedTiles > 0 ? "Some shadows missing (offline?)" : null);
        console.debug(
          `shadows: ${response.buildings} buildings in ${Math.round(response.ms)} ms`,
        );
        break;
      case "tooMany":
        clear();
        setNote("Zoom in to see shadows");
        break;
      case "unavailable":
        clear();
        setNote("Shadow data unavailable");
        if (!reportedUnavailable) {
          reportedUnavailable = true;
          console.info(`sunlight: no building data, so no shadows (${response.reason})`);
        }
        break;
      case "error":
        clear();
        setNote("Couldn't compute shadows");
        console.error(`sunlight: shadow worker failed: ${response.message}`);
        break;
    }
  };

  worker.addEventListener("message", (event: MessageEvent<unknown>) => {
    if (isShadowResponse(event.data) && event.data.id === currentId) {
      show(event.data);
    }
  });
  worker.addEventListener("error", (event) => {
    console.error("sunlight: shadow worker error", event.message);
    clear();
    setNote("Couldn't compute shadows");
  });

  const update = (sun: SunPosition): void => {
    if (source === null) {
      pendingSun = sun;
      return;
    }
    // Any response still on its way is now stale.
    currentId += 1;
    if (!isSunUp(sun)) {
      // The sun panel already says the sun is down.
      clear();
      setNote(null);
      return;
    }
    if (map.getZoom() < MIN_SHADOW_ZOOM) {
      clear();
      setNote("Zoom in to see shadows");
      return;
    }
    const request: ShadowRequest = { id: currentId, area: paddedBounds(map), sun };
    worker.postMessage(request);
  };

  map.once("load", () => {
    map.addSource(SOURCE_ID, { type: "geojson", data: EMPTY });
    map.addLayer(
      {
        id: LAYER_ID,
        type: "fill",
        source: SOURCE_ID,
        paint: { "fill-color": "#1b2a4e", "fill-opacity": 0.3, "fill-antialias": false },
      },
      layerBelow(map),
    );
    source = map.getSource<GeoJSONSource>(SOURCE_ID) ?? null;
    if (pendingSun !== null) {
      update(pendingSun);
      pendingSun = null;
    }
  });

  return { update };
}
