import * as maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import maplibreWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";

// MapLibre loads its worker from `maplibre-gl-worker.mjs` next to its own module,
// which bundling moves away from, so the map stayed blank ("Worker failed to load").
// Vite bundles the worker into `assets/` (as `.js`, so it's precached too) and gives its URL.
maplibregl.setWorkerUrl(maplibreWorkerUrl);

/** OpenFreeMap "liberty" style: free, no API key. */
const STYLE_URL = "https://tiles.openfreemap.org/styles/liberty";

/** Credit for the walking graph, as OSMF's attribution guidelines suggest. */
const OSM_CREDIT = '<a href="https://www.openstreetmap.org/copyright" target="_blank">© OpenStreetMap contributors</a>';

/** The app's version, shown next to the credit so a deployed copy can be told apart. */
const VERSION_LABEL = `sunlight v${__APP_VERSION__} (${[__APP_COMMIT__, __APP_COMMIT_TIME__].filter(Boolean).join(", ")})`;

/** Bounding box of all five boroughs: [west, south, east, north]. */
const NYC_BOUNDS: maplibregl.LngLatBoundsLike = [-74.26, 40.49, -73.7, 40.92];

/** The map, and its location control (whose fixes start routes). */
export function createMap(container: HTMLElement): { map: maplibregl.Map; geolocate: maplibregl.GeolocateControl } {
  const map = new maplibregl.Map({
    container,
    style: STYLE_URL,
    bounds: NYC_BOUNDS,
    fitBoundsOptions: { padding: 8 },
    maxPitch: 0,
    // Routes use OpenStreetMap data (ODbL), whose credit must stay visible without interaction
    // (`pipeline/WALK.md`, "License and attribution"); a compact control hides it behind a button
    // on narrow screens once the map moves.
    attributionControl: { compact: false, customAttribution: [OSM_CREDIT, VERSION_LABEL] },
  });

  map.addControl(new maplibregl.NavigationControl({ showCompass: true }));
  const geolocate = new maplibregl.GeolocateControl({
    positionOptions: { enableHighAccuracy: true },
    trackUserLocation: true,
    showUserLocation: true,
  });
  map.addControl(geolocate);
  // The first fix zooms in to you; later ones only re-center, keeping the zoom.
  // Zooming doesn't stop tracking (only a pan does),
  // so zooming to the fix's accuracy on every update undid every zoom out.
  geolocate.once("geolocate", () => {
    geolocate.options.zoomToUserAccuracy = false;
  });
  // Start tracking on open, so the app finds you without a tap.
  map.once("load", () => {
    geolocate.trigger();
  });

  return { map, geolocate };
}
