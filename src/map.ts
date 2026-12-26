import * as maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import maplibreWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import { TRANSIT_IDS, walkingStyle } from "./basemap";
import { mapRequest } from "./firstView";
import { element, icon, notify } from "./ui";

// MapLibre loads its worker from `maplibre-gl-worker.mjs` next to its own module,
// which bundling moves away from, so the map stayed blank ("Worker failed to load").
// Vite bundles the worker into `assets/` (as `.js`, so it's precached too) and gives its URL.
maplibregl.setWorkerUrl(maplibreWorkerUrl);

/** OpenFreeMap "liberty" style: free, no API key. */
const STYLE_URL = "https://tiles.openfreemap.org/styles/liberty";

/** Credit for the walking graph, as OSMF's attribution guidelines suggest. */
const OSM_CREDIT = '<a href="https://www.openstreetmap.org/copyright" target="_blank">© OpenStreetMap contributors</a>';

/** Bounding box of all five boroughs: [west, south, east, north]. */
export const NYC_BOUNDS = new maplibregl.LngLatBounds([-74.26, 40.49, -73.7, 40.92]);

/** Near Columbus Circle, where both park paths and street shadows are visible without a location fix. */
export const WALK_VIEW = { center: new maplibregl.LngLat(-73.9815, 40.7681), zoom: 15.4 };

/** Leave room around the pins on the exposed part of the map, including on a phone in landscape. */
export function routePadding(): Required<maplibregl.PaddingOptions> {
  const plan = element("planner").getBoundingClientRect();
  const sun = element("daylight").getBoundingClientRect();
  const wide = window.innerWidth - plan.right >= 270;
  const freeWidth = window.innerWidth - (wide ? plan.right : 0);
  const freeHeight = window.innerHeight - (wide ? 0 : plan.bottom) - (window.innerHeight - sun.top);
  const margin = Math.min(48, Math.max(12, Math.min(freeWidth, freeHeight) * 0.12));
  return {
    left: (wide ? plan.right : 0) + margin,
    right: window.innerHeight < 550 ? 100 : Math.min(80, margin + 44),
    top: (wide ? 0 : plan.bottom) + Math.max(48, margin + 24),
    bottom: window.innerHeight - sun.top + margin,
  };
}

let resizing = false;

/**
 * Whether the current map event comes from a resize.
 * MapLibre reports those as moves, including on a phone's rotation and after graphics context restoration,
 * but nobody panned.
 */
export function isResizing(): boolean {
  return resizing;
}

/** Mark the moves that `map` fires from within its own `resize`. */
function markResizes(map: maplibregl.Map): void {
  const resize = map.resize.bind(map);
  map.resize = (...args) => {
    resizing = true;
    try {
      return resize(...args);
    } finally {
      resizing = false;
    }
  };
}

export function createMap(container: HTMLElement): maplibregl.Map {
  const transit = element("transit");
  const version = `sunlight v${__APP_VERSION__} (${[__APP_COMMIT__, __APP_COMMIT_TIME__].filter(Boolean).join(", ")})`;
  const map = new maplibregl.Map({
    container,
    style: STYLE_URL,
    transformRequest: mapRequest,
    transformStyle: (_previous, style) => walkingStyle(style, transit.getAttribute("aria-pressed") === "true"),
    ...WALK_VIEW,
    minZoom: 8,
    maxZoom: 20,
    maxPitch: 0,
    renderWorldCopies: false,
    // Routes use OpenStreetMap data (ODbL), whose credit must stay visible without interaction
    // (`pipeline/WALK.md`, "License and attribution"); a compact control hides it behind a button
    // on narrow screens once the map moves.
    attributionControl: { compact: false, customAttribution: [OSM_CREDIT, version] },
  });

  // Along the bottom of the map, the credits kept the sun panel off the edge of the screen.
  const credits = map.getContainer().querySelector(".maplibregl-ctrl-attrib");
  if (credits) {
    element("daylight").append(credits);
  }

  markResizes(map);
  map.addControl(new maplibregl.NavigationControl({ showCompass: true }));
  map.addControl(new maplibregl.ScaleControl({ maxWidth: 95, unit: "metric" }));
  element("city").addEventListener("click", () => {
    map.fitBounds(NYC_BOUNDS, { padding: routePadding(), duration: 600, linear: true }, { cityOverview: true });
  });
  transit.addEventListener("click", () => {
    const enabled = transit.getAttribute("aria-pressed") !== "true";
    transit.setAttribute("aria-pressed", String(enabled));
    for (const id of TRANSIT_IDS) {
      if (map.getLayer(id)) {
        map.setLayoutProperty(id, "visibility", enabled ? "visible" : "none");
      }
    }
    if (enabled && map.getZoom() < 14) {
      notify("Zoom in for stations and subway tracks");
    }
  });
  map.on("error", (event) => {
    console.warn("sunlight: map error", event.error.message);
    if (!map.getStyle()) {
      notify("Map unavailable. Check your connection and reload.");
    }
  });
  return map;
}

/**
 * One watch supplies both the start pin and the camera. A manual pan stops centering,
 * while walking still updates the route. A new visit only starts the watch if access is already granted.
 */
export function addLocation(
  map: maplibregl.Map,
  onFix: (point: [number, number] | null, follow: boolean, stale: boolean) => void,
) {
  const container = document.createElement("div");
  container.className = "maplibregl-ctrl maplibregl-ctrl-group";
  const button = document.createElement("button");
  button.id = "locate";
  button.type = "button";
  button.append(icon("locate"));
  const cancel = document.createElement("button");
  cancel.id = "stop-locating";
  cancel.type = "button";
  cancel.title = "Stop using my location";
  cancel.setAttribute("aria-label", cancel.title);
  cancel.append(icon("close"));
  container.append(button, cancel);
  map.addControl({ onAdd: () => container, onRemove: () => container.remove() });

  let watch: number | undefined;
  let following = false;
  let requesting = false;
  let touched = false;
  let stale = false;
  let dismissSignalLoss: (() => void) | undefined;
  let latest: [number, number] | null = null;
  const follow = (value: boolean): void => {
    following = value;
    const tracking = following || watch !== undefined;
    button.setAttribute("aria-pressed", String(tracking));
    button.title = following ? cancel.title : tracking ? "Recenter on my location" : "Use my location";
    button.setAttribute("aria-label", button.title);
    // Panning releases the camera. Keep tracking visible and stoppable without recentering.
    cancel.hidden = !tracking || following;
  };
  follow(false);

  function stop(): void {
    if (watch !== undefined) {
      navigator.geolocation.clearWatch(watch);
      watch = undefined;
    }
    requesting = false;
    latest = null;
    stale = false;
    dismissSignalLoss?.();
    dismissSignalLoss = undefined;
    button.removeAttribute("aria-busy");
    follow(false);
    onFix(null, false, false);
  }

  function track(): void {
    if (!navigator.geolocation) {
      notify("Location is unavailable. Pick a start on the map.");
      return;
    }
    follow(true);
    requesting = true;
    if (latest !== null) {
      update(latest);
    }
    if (watch !== undefined) {
      return;
    }
    button.setAttribute("aria-busy", "true");
    const id = navigator.geolocation.watchPosition(({ coords }) => {
      if (watch !== id) {
        return;
      }
      const point: [number, number] = [coords.longitude, coords.latitude];
      if (!NYC_BOUNDS.contains(point)) {
        stop();
        notify("Walking routes cover New York City. Pick a start on the map.");
        return;
      }
      stale = false;
      dismissSignalLoss?.();
      dismissSignalLoss = undefined;
      update(point);
    }, (error) => {
      if (watch !== id) {
        return;
      }
      // An existing watch can recover from a temporary loss of signal, including in a tunnel.
      if (error.code !== error.PERMISSION_DENIED && latest !== null) {
        if (!stale) {
          stale = true;
          onFix(latest, false, true);
          dismissSignalLoss = notify("Location signal lost. Showing your last location.");
        }
        return;
      }
      stop();
      notify(error.code === error.PERMISSION_DENIED
        ? "Location is off. Pick a start on the map or allow location in your browser."
        : "Couldn't get your location. Tap the location button to try again.");
    }, { enableHighAccuracy: true, maximumAge: 20_000, timeout: 15_000 });
    watch = id;
  }

  function update(point: [number, number]): void {
    button.removeAttribute("aria-busy");
    latest = point;
    if (following) {
      const zoom = requesting ? Math.max(map.getZoom(), 16) : map.getZoom();
      map.easeTo({ center: point, zoom, duration: requesting ? 480 : 250 }, { locating: true });
    }
    onFix(point, requesting && following, stale);
    requesting = false;
  }

  cancel.addEventListener("click", stop);
  button.addEventListener("click", () => {
    touched = true;
    if (following) {
      stop();
    } else {
      track();
    }
  });
  map.on("movestart", (event) => {
    if (!isResizing() && !("locating" in event) && (!map.isZooming() || "cityOverview" in event)) {
      touched = true;
      follow(false);
    }
  });
  map.on("click", () => {
    touched = true;
  });
  map.once("remove", stop);
  void navigator.permissions?.query({ name: "geolocation" }).then((permission) => {
    if (!touched && permission.state === "granted") {
      track();
    }
  }).catch(() => {
    // Location is still available on demand in browsers without the permissions query.
  });
  return {
    stop() {
      touched = true;
      stop();
    },
    stopCentering() {
      touched = true;
      follow(false);
    },
  };
}
