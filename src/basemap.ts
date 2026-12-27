import type {
  ExpressionSpecification, FilterSpecification, GeoJSONSourceSpecification, LayerSpecification, StyleSpecification, SymbolLayerSpecification,
} from "maplibre-gl";

/** Keep the street surface light enough to read the cast shadows, even in Midtown. */
const WATER = "#a8d9e9";
const LAND: Record<string, string> = {
  park: "#c5e3b9",
  landcover_grass: "#bee2b6",
  landcover_wood: "#98cda6",
  landcover_sand: "#f9ebc9",
  landuse_pitch: "#abd7b0",
  landuse_track: "#b8dabe",
  landuse_cemetery: "#cde3bc",
  landuse_school: "#f3eadd",
  landuse_hospital: "#f4e6e2",
  landuse_residential: "#edeae4",
  water: WATER,
};

/** The lines and stations of New York's subway and PATH, and of SEPTA Metro and PATCO (`pipeline/SUBWAY.md`), since OpenFreeMap has no tracks below zoom 14, and no line colors. */
export const SUBWAY = "subway";
const RAIL = "#5b59aa";
const STATION_COLOR = "#2b3440";
/** Stations of other railways. The `SUBWAY` source has its own. */
const RAIL_STATION: FilterSpecification = [
  "all", ["==", ["get", "class"], "railway"], ["==", ["get", "subclass"], "station"],
];
const POI = { source: "openmaptiles", "source-layer": "poi" };
const STATION_NAMES = {
  "text-font": ["Noto Sans Bold"],
  "text-size": ["interpolate", ["linear"], ["zoom"], 13, 10, 16, 12],
  "text-max-width": 10,
  // Several platforms at an interchange can share a name. Let nearby copies collide.
  "text-anchor": "bottom",
  "text-offset": [0, -0.78],
  "text-padding": 6,
} satisfies SymbolLayerSpecification["layout"];

/** Colors that share a corridor run side by side, each `slot` one line's width from the next. */
const LINE_WIDTHS: Array<[zoom: number, width: number]> = [[9, 1.3], [12, 2.4], [14, 3], [17, 4], [20, 6]];

const transitLayers: LayerSpecification[] = [
  {
    id: "subway-line",
    type: "line",
    source: SUBWAY,
    filter: ["has", "color"],
    layout: { "line-join": "round", "line-cap": "round" },
    paint: {
      "line-color": ["get", "color"],
      "line-width": ["interpolate", ["linear"], ["zoom"], ...LINE_WIDTHS.flat()] as ExpressionSpecification,
      "line-offset": [
        "interpolate", ["linear"], ["zoom"],
        ...LINE_WIDTHS.flatMap(([zoom, width]) => [zoom, ["*", ["get", "slot"], width]]),
      ] as ExpressionSpecification,
      // Fade at walking scale, where the shadows and the walk's own colors matter more.
      "line-opacity": ["interpolate", ["linear"], ["zoom"], 13, 0.9, 15, 0.5, 17, 0.35],
    },
  },
  {
    // Each track where it really runs, over the lines, which are drawn along one path for each corridor.
    id: "subway-track",
    type: "line",
    source: "openmaptiles",
    "source-layer": "transportation",
    minzoom: 14,
    filter: ["all", ["==", ["get", "subclass"], "subway"], ["!", ["has", "service"]]],
    layout: { "line-join": "round", "line-cap": "round" },
    paint: {
      "line-color": RAIL,
      "line-width": ["interpolate", ["linear"], ["zoom"], 14, 0.8, 17, 1.6, 20, 3],
      "line-opacity": ["interpolate", ["linear"], ["zoom"], 14, 0, 15, 0.6, 19, 0.45],
    },
  },
  {
    id: "rail-station-dot",
    type: "circle",
    ...POI,
    minzoom: 12,
    filter: RAIL_STATION,
    paint: {
      "circle-color": "#fff",
      "circle-stroke-color": RAIL,
      "circle-stroke-width": 2,
      "circle-radius": ["interpolate", ["linear"], ["zoom"], 12, 1, 14, 3, 17, 5],
    },
  },
  {
    id: "station-dot",
    type: "circle",
    source: SUBWAY,
    minzoom: 10.5,
    filter: ["has", "routes"],
    paint: {
      "circle-color": "#fff",
      "circle-stroke-color": STATION_COLOR,
      "circle-stroke-width": ["interpolate", ["linear"], ["zoom"], 10.5, 0.6, 14, 1.8],
      "circle-radius": ["interpolate", ["linear"], ["zoom"], 10.5, 0.8, 12, 1.6, 14, 3, 17, 5],
    },
  },
  {
    id: "station-entrance",
    type: "symbol",
    ...POI,
    minzoom: 17,
    filter: ["in", ["get", "subclass"], ["literal", ["subway_entrance", "train_station_entrance"]]],
    layout: { "icon-image": "entrance", "icon-size": 0.8 },
  },
  {
    id: "bus-stop",
    type: "symbol",
    ...POI,
    minzoom: 16,
    filter: ["==", ["get", "class"], "bus"],
    layout: { "icon-image": "bus", "icon-size": 0.75, "icon-padding": 6 },
  },
  {
    id: "rail-station-name",
    type: "symbol",
    ...POI,
    minzoom: 13,
    filter: RAIL_STATION,
    layout: { ...STATION_NAMES, "text-field": ["coalesce", ["get", "name_en"], ["get", "name"]] },
    paint: { "text-color": "#423f8b", "text-halo-width": 1.8, "text-halo-color": "#ffffff" },
  },
  {
    id: "station-name",
    type: "symbol",
    source: SUBWAY,
    minzoom: 13,
    filter: ["has", "routes"],
    layout: {
      ...STATION_NAMES,
      "text-field": ["format", ["get", "name"], {}, "\n", {}, ["get", "routes"], { "font-scale": 0.9 }],
    },
    paint: { "text-color": STATION_COLOR, "text-halo-width": 1.8, "text-halo-color": "#ffffff" },
  },
];

export const TRANSIT_IDS = transitLayers.map((layer) => layer.id);
export const STREET_NAMES = "sunlight-street-names";

/** A flat map has no use for extrusions. Their sides and built-in shading obscure real shadows. */
function walkingLayer(layer: LayerSpecification): LayerSpecification | null {
  const { id } = layer;
  if (/^road_one_way|^highway-shield|^road_shield|_transit_rail|_rail_hatching|^poi_transit$/.test(id)) {
    return null;
  }
  if (layer.type === "background") {
    return { ...layer, paint: { "background-color": "#f4f2eb" } };
  }
  if (id === "building-3d") {
    return null;
  }
  if (layer.type === "fill") {
    if (id === "building") {
      return {
        ...layer,
        maxzoom: 24,
        paint: {
          "fill-color": "#e7e4dc",
          "fill-outline-color": "#d0cec8",
          // An opaque fill is rendered in MapLibre's first pass, underneath the ground shadows.
          "fill-opacity": ["interpolate", ["linear"], ["zoom"], 13, 0, 14.5, 0.96],
        },
      };
    }
    const color = LAND[id];
    if (color !== undefined) {
      return { ...layer, paint: { "fill-color": color, "fill-opacity": id === "landcover_wood" ? 0.65 : 1 } };
    }
  }
  if (layer.type === "line") {
    if (id.startsWith("waterway")) {
      return { ...layer, paint: { ...layer.paint, "line-color": WATER } };
    }
    if (id === "park_outline") {
      return { ...layer, paint: { ...layer.paint, "line-color": "#abcfa7" } };
    }
    if (layer["source-layer"] === "transportation") {
      const color = id.endsWith("_casing") ? "#dedbd2" : id.includes("rail") ? "#c1c2bf"
        : id.includes("motorway") ? "#f8e6bf" : "#fffefb";
      return { ...layer, paint: { ...layer.paint, "line-color": color } };
    }
  }
  if (layer.type === "symbol") {
    const source = layer["source-layer"];
    const labels = { "text-halo-color": "#fffefb", "text-halo-width": 1.5, "text-halo-blur": 0.4 };
    if (source === "poi") {
      return {
        ...layer,
        filter: [
          "all", layer.filter ?? true,
          ["!", ["in", ["get", "class"], ["literal", ["bus", "railway", "entrance", "parking"]]]],
        ] as FilterSpecification,
        layout: {
          ...layer.layout,
          "text-font": ["Noto Sans Regular"],
          "icon-size": 0.72,
          "icon-image": [
            "match", ["get", "class"],
            ["park", "hospital", "cafe", "school", "restaurant", "museum", "attraction", "library",
              "playground", "bakery", "bar", "college", "ferry", "theatre", "pharmacy", "toilets"],
            ["get", "class"], "circle_11",
          ],
          "text-padding": 5,
        },
        paint: { ...layer.paint, ...labels, "text-color": "#626968" },
      };
    }
    if (source === "place") {
      return {
        ...layer,
        layout: {
          ...layer.layout,
          "text-font": ["Noto Sans Bold"],
          ...(id === "label_other" ? { "text-size": 11, "text-letter-spacing": 0.12 } : {}),
        },
        paint: { ...layer.paint, ...labels, "text-color": id === "label_other" ? "#67726f" : "#3d514d" },
      };
    }
    if (source === "transportation_name") {
      return { ...layer, paint: { ...layer.paint, ...labels, "text-color": "#50595b" } };
    }
    if (source === "water_name" || source === "waterway") {
      return { ...layer, paint: { ...layer.paint, "text-color": "#3e8198", "text-halo-color": WATER } };
    }
  }
  return layer;
}

/** Adapt Liberty before MapLibre builds any tiles, retaining its current source, sprites, fonts, and attribution. */
export function walkingStyle(style: StyleSpecification, transit: boolean, subwayUrl: string): StyleSpecification {
  // WebGL restoration passes the already styled map back through this transform.
  if (style.sources["openmaptiles"] === undefined || style.layers.some(({ id }) => id === "subway-line")) {
    return style;
  }
  const layers = style.layers.map(walkingLayer).filter((layer) => layer !== null);
  // Hit-test the street itself, even where MapLibre has moved or hidden its text.
  layers.push({
    id: STREET_NAMES,
    type: "line",
    source: "openmaptiles",
    "source-layer": "transportation_name",
    minzoom: 13,
    filter: ["has", "name"],
    paint: { "line-opacity": 0 },
  });
  // Keep subway lines above the streets but below labels, and station names above street names.
  let firstLabel = layers.findIndex((layer) => layer.type === "symbol");
  for (const layer of transitLayers) {
    const visible = transit ? layer : { ...layer, layout: { ...layer.layout, visibility: "none" as const } };
    if (layer.type === "symbol" || firstLabel === -1) {
      layers.push(visible);
    } else {
      layers.splice(firstLabel++, 0, visible);
    }
  }
  const subway: GeoJSONSourceSpecification = {
    type: "geojson",
    data: subwayUrl,
    attribution: '<a href="https://data.ny.gov/d/s692-irgq" target="_blank">NYC subway: MTA</a>',
  };
  return { ...style, sources: { ...style.sources, [SUBWAY]: subway }, layers };
}
