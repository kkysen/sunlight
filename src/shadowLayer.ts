import type { LngLatBounds, Map as MapLibreMap } from "maplibre-gl";
import { includeFirstView } from "./firstView";
import { isResizing, NYC_BOUNDS, WALK_VIEW } from "./map";
import { isSunUp } from "./shadow";
import { ShadowGlLayer } from "./shadowGl";
import { isShadowResponse, shadowDetail, type ShadowCancel, type ShadowRequest, type ShadowResponse } from "./shadowProtocol";
import type { SunPosition } from "./sun";
import { DATA_RECHECK_MS, type Bounds } from "./tileSource";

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
  update(sun: SunPosition, date: Date, scrubbing?: boolean): void;
  setVisible(visible: boolean): void;
}

function viewBounds(bounds: LngLatBounds, padding: number): Bounds {
  const padX = (bounds.getEast() - bounds.getWest()) * padding;
  const padY = (bounds.getNorth() - bounds.getSouth()) * padding;
  return {
    west: bounds.getWest() - padX,
    south: bounds.getSouth() - padY,
    east: bounds.getEast() + padX,
    north: bounds.getNorth() + padY,
  };
}

/** A small pan within the existing mesh needs no tile requests, mesh construction, or GPU upload. */
export function coversView(request: ShadowRequest, view: Bounds, dateMs: number, detail: ShadowRequest["detail"]): boolean {
  const { area } = request;
  return Math.floor(request.dateMs / 60_000) === Math.floor(dateMs / 60_000)
    && request.detail.terrain === detail.terrain && request.detail.trees === detail.trees
    // After zooming in, replace a city-sized mesh instead of drawing it at every street corner.
    && area.east - area.west <= 2 * (view.east - view.west)
    && area.north - area.south <= 2 * (view.north - view.south)
    && area.west <= view.west && area.east >= view.east && area.south <= view.south && area.north >= view.north;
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
export function addShadowLayer(map: MapLibreMap, setNote: (note: string | null, action?: () => void) => void): ShadowLayer {
  let worker: Worker | null = null;
  const layer = new ShadowGlLayer(LAYER_ID, SHADOW_OPACITY);
  let latest: { sun: SunPosition; date: Date } | null = null;
  let nextId = 1;
  let pending: ShadowRequest | null = null;
  let catchUp = false;
  let rendered: ShadowRequest | null = null;
  let renderedAt = 0;
  let visible = true;
  let busyTimer: number | undefined;
  let reportedUnavailable = false;
  let lastCenter = WALK_VIEW.center;
  let beforeOverview: typeof WALK_VIEW | null = null;

  // Fitting the whole city shifts its center to make room for the panels.
  // A deliberate pan in the overview chooses a new neighborhood to zoom into.
  map.on("movestart", (event) => {
    if (isResizing()) return;
    if ("cityOverview" in event) {
      if (map.getZoom() >= 13 && NYC_BOUNDS.contains(map.getCenter())) {
        beforeOverview = { center: map.getCenter(), zoom: map.getZoom() };
      }
    } else {
      beforeOverview = null;
    }
  });

  const cancel = (): void => {
    window.clearTimeout(busyTimer);
    catchUp = false;
    if (pending !== null) {
      pending = null;
      const message: ShadowCancel = { type: "cancel" };
      worker?.postMessage(message);
    }
  };

  const clear = (note: string | null, action?: () => void): void => {
    cancel();
    rendered = null;
    layer.setMesh(null);
    setNote(note, action);
  };

  const returnToCity = (): void => {
    map.easeTo({ center: lastCenter, zoom: WALK_VIEW.zoom, duration: 550 });
  };

  const zoomCloser = (): void => {
    const center = map.getCenter();
    const view = beforeOverview ?? { center: NYC_BOUNDS.contains(center) ? center : lastCenter, zoom: WALK_VIEW.zoom };
    map.easeTo({ ...view, duration: 550 });
  };

  const show = (response: ShadowResponse): void => {
    switch (response.type) {
      case "shadow":
        layer.setMesh(response.mesh);
        if (response.buildings + response.treeCount > 0 && !map.isMoving() && NYC_BOUNDS.contains(map.getCenter())) {
          lastCenter = map.getCenter();
        }
        setNote(response.failedTiles > 0 ? "Some shadows missing (offline?)" : null);
        console.debug(
          `shadows: ${response.buildings} buildings, ${response.treeCount} trees in ${Math.round(response.ms)} ms`,
        );
        break;
      case "unavailable":
        clear("Shadow data unavailable");
        if (!reportedUnavailable) {
          reportedUnavailable = true;
          console.info(`sunlight: no building data, so no shadows (${response.reason})`);
        }
        break;
      case "error":
        clear("Couldn't compute shadows");
        console.error(`sunlight: shadow worker failed: ${response.message}`);
        break;
    }
  };

  /** The city overview and nighttime views don't need a worker. */
  const startWorker = (): Worker => {
    const started = new Worker(new URL("./shadowWorker.ts", import.meta.url), { type: "module" });
    includeFirstView(started);
    started.addEventListener("message", (event: MessageEvent<unknown>) => {
      if (isShadowResponse(event.data) && event.data.id === pending?.id) {
        const next = catchUp ? latest : null;
        catchUp = false;
        window.clearTimeout(busyTimer);
        rendered = event.data.type === "shadow" && event.data.failedTiles === 0 ? pending : null;
        renderedAt = Date.now();
        pending = null;
        show(event.data);
        if (next !== null) {
          update(next.sun, next.date);
        }
      }
    });
    started.addEventListener("error", (event) => {
      console.error("sunlight: shadow worker error", event.message);
      started.terminate();
      worker = null;
      if (pending !== null) {
        clear("Couldn't compute shadows");
      }
    });
    return started;
  };

  const update = (sun: SunPosition, date: Date, scrubbing = false): void => {
    latest = { sun, date };
    if (!visible || document.hidden || map.getLayer(LAYER_ID) === undefined) {
      return;
    }
    const bounds = map.getBounds();
    if (!bounds.intersects(NYC_BOUNDS)) {
      clear("Return to New York City", returnToCity);
      return;
    }
    if (!isSunUp(sun)) {
      // The sun panel already says the sun is down.
      clear(null);
      return;
    }
    const area = viewBounds(bounds, VIEW_PADDING);
    const detail = shadowDetail(area);
    if (detail === null) {
      clear("Zoom in to see shadows", zoomCloser);
      return;
    }
    const view = viewBounds(bounds, 0);
    const dateMs = date.getTime();
    if (rendered && Date.now() - renderedAt < DATA_RECHECK_MS && coversView(rendered, view, dateMs, detail)) {
      cancel();
      setNote(null);
      return;
    }
    if (pending && coversView(pending, view, dateMs, detail)) {
      catchUp = false;
      return;
    }
    // During a continuous drag, let one frame finish, then skip straight to the latest view.
    // Otherwise a slower device can spend the entire gesture discarding every frame it draws.
    if (pending && (map.isMoving() || (scrubbing && coversView(pending, view, pending.dateMs, detail)))) {
      catchUp = true;
      return;
    }
    catchUp = false;
    // Clear a previous zoom prompt as soon as the map is close enough.
    setNote(null);
    worker ??= startWorker();
    window.clearTimeout(busyTimer);
    busyTimer = window.setTimeout(() => setNote("Drawing shadows…"), 400);
    pending = { id: nextId++, area, sun, dateMs, detail };
    worker.postMessage(pending);
  };

  const add = (): void => {
    if (map.getLayer(LAYER_ID) === undefined) {
      map.addLayer(layer, layerBelow(map));
    }
    if (latest !== null) {
      update(latest.sun, latest.date);
    }
  };
  // Start with the style so our data can load alongside the base tiles and labels.
  map.on("style.load", add);
  const onVisibilityChange = (): void => {
    if (document.hidden) {
      cancel();
    }
  };
  document.addEventListener("visibilitychange", onVisibilityChange);
  map.once("remove", () => {
    document.removeEventListener("visibilitychange", onVisibilityChange);
    worker?.terminate();
  });
  // The next `style.load` after context restoration adds the custom layer back.
  map.on("webglcontextlost", () => clear(null));

  return {
    update,
    setVisible(value) {
      visible = value;
      if (!visible) {
        clear(null);
      } else if (latest) {
        update(latest.sun, latest.date);
      }
    },
  };
}
