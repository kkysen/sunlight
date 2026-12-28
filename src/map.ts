import * as maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import maplibreWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import { TRANSIT_IDS, walkingStyle } from "./basemap";
import { CITIES, COVERAGE, isCovered, savedView, saveView } from "./cities";
import { mapRequest } from "./firstView";
import subwayUrl from "./subway.geojson?url";
import { element, icon, notify } from "./ui";
import { isIos, isIphoneSafari } from "./platform";
import { allowPedometer, startPedometer, stopPedometer } from "./pedometer";
import { learnFromPosition } from "./walkingSpeed";

// MapLibre loads its worker from `maplibre-gl-worker.mjs` next to its own module,
// which bundling moves away from, so the map stayed blank ("Worker failed to load").
// Vite bundles the worker into `assets/` (as `.js`, so it's precached too) and gives its URL.
maplibregl.setWorkerUrl(maplibreWorkerUrl);

/** OpenFreeMap "liberty" style: free, no API key. */
const STYLE_URL = "https://tiles.openfreemap.org/styles/liberty";

/** Close enough to see both park paths and street shadows. */
export const WALK_ZOOM = 15.4;

/** Farther than this, such as in the other city, go straight to a location instead of sweeping over what's between. */
const FAR_M = 50_000;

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

/** The app's version, which opens to its commit too when tapped. */
function addVersion(): void {
  const button = element("version");
  // Unlike the sun's times, in the visitor's own time zone and format.
  const commitTime = __APP_COMMIT_TIME__ === "" ? "" : new Date(__APP_COMMIT_TIME__).toLocaleString(undefined, {
    dateStyle: "medium", timeStyle: "short",
  });
  const short = `v${__APP_VERSION__}`;
  const full = `${short} (${[__APP_COMMIT__, commitTime].filter(Boolean).join(", ")})`;
  button.title = full;
  button.textContent = short;
  button.addEventListener("click", () => {
    const open = button.getAttribute("aria-expanded") !== "true";
    button.setAttribute("aria-expanded", String(open));
    button.textContent = open ? full : short;
  });
}

export function createMap(container: HTMLElement): maplibregl.Map {
  const transit = element("transit");
  const transitCredit = element("transit-credit");
  transitCredit.hidden = transit.getAttribute("aria-pressed") !== "true";
  addVersion();
  const map = new maplibregl.Map({
    container,
    style: STYLE_URL,
    transformRequest: mapRequest,
    transformStyle: (_previous, style) => walkingStyle(
      style, transit.getAttribute("aria-pressed") === "true", new URL(subwayUrl, document.baseURI).href,
    ),
    // Where the last visit ended. A location fix, if it's allowed, comes next.
    ...(savedView() ?? { center: CITIES[0]?.center ?? [0, 0], zoom: WALK_ZOOM }),
    minZoom: 8,
    maxZoom: 20,
    maxPitch: 0,
    renderWorldCopies: false,
    // The credits are in `index.html`, on one line: MapLibre's own repeat OpenStreetMap's, or hide it behind a button,
    // but it must stay visible without interaction (`pipeline/WALK.md`, "License and attribution").
    attributionControl: false,
  });

  markResizes(map);
  map.addControl(new maplibregl.NavigationControl({ showCompass: true }));
  map.addControl(new maplibregl.ScaleControl({ maxWidth: 95, unit: "metric" }));
  map.on("moveend", () => saveView({ center: map.getCenter().toArray(), zoom: map.getZoom() }));
  transit.addEventListener("click", () => {
    const enabled = transit.getAttribute("aria-pressed") !== "true";
    transit.setAttribute("aria-pressed", String(enabled));
    transitCredit.hidden = !enabled;
    for (const id of TRANSIT_IDS) {
      if (map.getLayer(id)) {
        map.setLayoutProperty(id, "visibility", enabled ? "visible" : "none");
      }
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
 * while walking still updates the route. A new visit starts the watch if access is already granted, or on an iPhone, if it isn't refused:
 * those often forget it between visits, above all for an app on the Home Screen.
 */
export function addLocation(
  map: maplibregl.Map,
  onFix: (point: [number, number] | null, follow: boolean, stale: boolean) => void,
  onPosition: (position: GeolocationPosition) => void,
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
      stopPedometer();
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

  /** `again` is for the second try, after no first fix came: a rougher one comes sooner, as indoors. */
  function track(again = false): void {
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
    const id = navigator.geolocation.watchPosition((position) => {
      if (watch !== id) {
        return;
      }
      learnFromPosition(position);
      const { coords } = position;
      const point: [number, number] = [coords.longitude, coords.latitude];
      if (!isCovered(point)) {
        stop();
        notify(`Walking routes cover ${COVERAGE}. Pick a start on the map.`);
        return;
      }
      stale = false;
      dismissSignalLoss?.();
      dismissSignalLoss = undefined;
      update(point);
      onPosition(position);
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
      if (error.code !== error.PERMISSION_DENIED && !again) {
        navigator.geolocation.clearWatch(id);
        watch = undefined;
        if (following) {
          track(true);
          return;
        }
      }
      stop();
      if (error.code !== error.PERMISSION_DENIED) {
        notify("Couldn't get your location. Tap the location button to try again.");
      } else if (isIphoneSafari(navigator)) {
        // An iPhone set to never share it refuses without asking, and only its settings can change that.
        notify("This iPhone won't share your location. To fix it, open Settings > Privacy & Security > Location Services > Safari Websites, pick \"While Using the App\", then reopen this app.", 15_000);
      } else {
        notify("Location is off. Pick a start on the map or allow location in your browser.");
      }
    }, { enableHighAccuracy: !again, maximumAge: 20_000, timeout: again ? 30_000 : 15_000 });
    watch = id;
    startPedometer();
  }

  function update(point: [number, number]): void {
    button.removeAttribute("aria-busy");
    latest = point;
    if (following) {
      const zoom = requesting ? Math.max(map.getZoom(), 16) : map.getZoom();
      const view = { center: point, zoom };
      if (map.getCenter().distanceTo(maplibregl.LngLat.convert(point)) > FAR_M) {
        map.jumpTo(view, { locating: true });
      } else {
        map.easeTo({ ...view, duration: requesting ? 480 : 250 }, { locating: true });
      }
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
      // Not while the location may be asking too: an iPhone can lose one of two questions at once.
      if (latest !== null) allowPedometer();
      track();
    }
  });
  map.on("movestart", (event) => {
    if (!isResizing() && !("locating" in event) && !map.isZooming()) {
      touched = true;
      follow(false);
    }
  });
  map.on("click", () => {
    touched = true;
  });
  map.once("remove", stop);
  const open = (state: PermissionState): void => {
    if (!touched && (state === "granted" || (state === "prompt" && isIos(navigator)))) {
      track();
    }
  };
  // Without the query, as on older iPhones, asking is the only way to know.
  Promise.resolve(navigator.permissions?.query({ name: "geolocation" })).then((permission) => open(permission?.state ?? "prompt"), () => open("prompt"));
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
