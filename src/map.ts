import * as maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";

/** OpenFreeMap "liberty" style: free, no API key. */
const STYLE_URL = "https://tiles.openfreemap.org/styles/liberty";

/** Bounding box of all five boroughs: [west, south, east, north]. */
const NYC_BOUNDS: maplibregl.LngLatBoundsLike = [-74.26, 40.49, -73.7, 40.92];

export function createMap(container: HTMLElement): maplibregl.Map {
  const map = new maplibregl.Map({
    container,
    style: STYLE_URL,
    bounds: NYC_BOUNDS,
    fitBoundsOptions: { padding: 8 },
    maxPitch: 0,
  });

  map.addControl(new maplibregl.NavigationControl({ showCompass: true }));
  const geolocate = new maplibregl.GeolocateControl({
    positionOptions: { enableHighAccuracy: true },
    trackUserLocation: true,
    showUserLocation: true,
  });
  map.addControl(geolocate);
  // Start tracking on open, so the app finds you without a tap.
  map.once("load", () => {
    geolocate.trigger();
  });

  return map;
}
