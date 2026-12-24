import type { Map as MapLibreMap } from "maplibre-gl";
import { isSunUp } from "./shadow";
import { ShadowGlLayer } from "./shadowGl";
import { isShadowResponse, shadowDetail, type ShadowRequest, type ShadowResponse } from "./shadowProtocol";
import type { SunPosition } from "./sun";
import type { Bounds } from "./tileSource";

/** Current building and tree shadows on the map, computed in `src/shadowWorker.ts`. */

/**
 * Extra area computed around the view on each side, as a fraction of its size,
 * so a small pan shows shadows at the edges before the next update arrives.
 * Kept small because the cost grows with the area.
 */
const VIEW_PADDING = 0.1;

const LAYER_ID = "sunlight-shadows";

/** Building shadows' opacity; tree shadows are lighter (see `TREE_SHADE` in `src/shadowWorker.ts`). */
const SHADOW_OPACITY = 0.3;
export interface ShadowLayer {
  /** Recompute for the current view and this sun (at the map center) at `date`, which sets the trees' leaves. */
  update(sun: SunPosition, date: Date): void;
}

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
export function layerBelow(map: MapLibreMap): string | undefined {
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
  const layer = new ShadowGlLayer(LAYER_ID, SHADOW_OPACITY);
  let latest: { sun: SunPosition; date: Date } | null = null;
  /** Id of the latest request: any other response is stale. */
  let currentId = 0;
  let reportedUnavailable = false;

  const clear = (): void => {
    layer.setMesh(null);
  };

  const show = (response: ShadowResponse): void => {
    switch (response.type) {
      case "shadow":
        layer.setMesh(response.mesh);
        setNote(response.failedTiles > 0 ? "Some shadows missing (offline?)" : null);
        console.debug(
          `shadows: ${response.buildings} buildings, ${response.treeCount} trees in ${Math.round(response.ms)} ms`,
        );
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

  const update = (sun: SunPosition, date: Date): void => {
    latest = { sun, date };
    if (map.getLayer(LAYER_ID) === undefined) {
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
    const area = paddedBounds(map);
    const detail = shadowDetail(area);
    if (detail === null) {
      clear();
      setNote("Zoom in to see shadows");
      return;
    }
    const request: ShadowRequest = { id: currentId, area, sun, dateMs: date.getTime(), detail };
    worker.postMessage(request);
  };

  const add = (): void => {
    if (map.getLayer(LAYER_ID) === undefined) {
      map.addLayer(layer, layerBelow(map));
    }
    if (latest !== null) {
      update(latest.sun, latest.date);
    }
  };
  map.once("load", add);
  // MapLibre brings back its own layers when the graphics card was reset (e.g. after a phone's app was in the background), but not custom ones.
  map.on("webglcontextrestored", () => {
    void map.once("idle").then(add);
  });

  return { update };
}
