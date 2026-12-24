import type { GeoJSONSource, Map as MapLibreMap } from "maplibre-gl";
import type { Feature, FeatureCollection, Polygon } from "geojson";
import { dataFetch } from "./firstView";
import { layerBelow } from "./shadowLayer";
import { loadShedData, shedDataSource, type ShedData } from "./sheds";

/** Sidewalk sheds on the map: a band along the sidewalk in front of each building with one. */

const SHEDS_URL = `${import.meta.env.BASE_URL}data/sheds/`;
const SOURCE_ID = "sunlight-sheds";
const FILL_LAYER_ID = "sunlight-sheds";
const LINE_LAYER_ID = "sunlight-sheds-edge";
/** Lowest zoom with sheds, whose bands are only a pixel or two wide below it. */
const MIN_SHED_ZOOM = 15;
/** Scaffolding brown, apart from the shadows' blue-gray and the route's colors. */
const SHED_COLOR = "#9a6a2f";

function toGeoJson(data: ShedData): FeatureCollection<Polygon> {
  const features: Array<Feature<Polygon>> = data.polygons.map((polygon) => ({
    type: "Feature",
    properties: {},
    // GeoJSON rings are closed.
    geometry: { type: "Polygon", coordinates: polygon.map((ring) => [...ring, ring[0] ?? [0, 0]]) },
  }));
  return { type: "FeatureCollection", features };
}

/**
 * Draw the sheds from zoom 15, loading them the first time the map gets there.
 * Like routing, the map reloads them daily for a page left open, retries a failed load after a wait,
 * and drops a copy that grew too old, so the map shows the sheds routes count.
 * Without shed data (none deployed, offline, or too old) the map just has no sheds.
 */
export function addShedLayer(map: MapLibreMap): (visible: boolean) => void {
  const shedData = shedDataSource((nowMs) => loadShedData(SHEDS_URL, dataFetch, nowMs));
  let shown: ShedData | null = null;
  let warned = false;
  let visible = true;
  const load = (): void => {
    if (!visible || map.getZoom() < MIN_SHED_ZOOM) {
      return;
    }
    void shedData().then((data) => {
      if (data === null && !warned) {
        warned = true;
        console.warn("no sidewalk sheds");
      }
      if (data !== shown) {
        shown = data;
        map.getSource<GeoJSONSource>(SOURCE_ID)?.setData(
          data === null ? { type: "FeatureCollection", features: [] } : toGeoJson(data),
        );
      }
    });
  };
  map.once("style.load", () => {
    map.addSource(SOURCE_ID, { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    // Above the shadows (added before this), under the base map's buildings and labels.
    const below = layerBelow(map);
    map.addLayer(
      {
        id: FILL_LAYER_ID,
        type: "fill",
        source: SOURCE_ID,
        minzoom: MIN_SHED_ZOOM,
        paint: { "fill-color": SHED_COLOR, "fill-opacity": 0.3 },
      },
      below,
    );
    map.addLayer(
      {
        id: LINE_LAYER_ID,
        type: "line",
        source: SOURCE_ID,
        minzoom: MIN_SHED_ZOOM,
        paint: { "line-color": SHED_COLOR, "line-opacity": 0.6, "line-width": 1 },
      },
      below,
    );
    setVisible(visible);
    map.on("moveend", load);
  });
  function setVisible(enabled: boolean): void {
    visible = enabled;
    if (map.getLayer(FILL_LAYER_ID)) {
      for (const layer of [FILL_LAYER_ID, LINE_LAYER_ID]) {
        map.setLayoutProperty(layer, "visibility", visible ? "visible" : "none");
      }
      load();
    }
  }
  return setVisible;
}
