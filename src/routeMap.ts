import * as maplibregl from "maplibre-gl";
import type { FeatureCollection, LineString } from "geojson";
import { routePadding, WALK_ZOOM } from "./map";
import { MAX_WALK_M } from "./route";
import type { RouteRequest, RouteResponse } from "./routeProtocol";

const SOURCE = "sunlight-route";
const ACTIVE = "sunlight-current";
const OTHER = "sunlight-alternative";
const COLORS = { sun: "#ed8700", shade: "#3558d3" };
const EMPTY: FeatureCollection = { type: "FeatureCollection", features: [] };

export type Point = [lng: number, lat: number];
export type Walk = RouteResponse & { type: "route" };
type Stroke = "active" | "other" | "exposure" | "gap";
type Lines = FeatureCollection<LineString, { kind: Stroke; color: string }>;

/** Whether two lines pass through the same points. */
export function sameLine(a: Point[], b: Point[]): boolean {
  return a.length === b.length && a.every((point, i) => point[0] === b[i]?.[0] && point[1] === b[i]?.[1]);
}

/** A continuous casing under the selected walk keeps even the shortest shaded stretches legible. */
export function routeFeatures(walk: Walk, request: RouteRequest, shortest: boolean, colorByShade: boolean): Lines {
  const lines: Lines = { type: "FeatureCollection", features: [] };
  const add = (kind: Stroke, coordinates: Point[], color: string): void => {
    if (coordinates.length >= 2) {
      lines.features.push({ type: "Feature", properties: { kind, color }, geometry: { type: "LineString", coordinates } });
    }
  };
  const line = shortest ? walk.shortestLine : walk.line;
  // Pins may be off the walking graph. These gaps aren't part of the walk or its statistics.
  function link(pin: Point, path: Point | undefined): void {
    if (path && new maplibregl.LngLat(...pin).distanceTo(new maplibregl.LngLat(...path)) > 2) {
      add("gap", [pin, path], "#344954");
    }
  }
  link(request.from, line[0]);
  link(request.to, line.at(-1));
  if (!sameLine(walk.line, walk.shortestLine)) {
    add("other", shortest ? walk.line : walk.shortestLine, "#59666d");
  }
  add("active", line, walk.lengthOnly === null ? COLORS[request.mode] : "#415660");
  const shades = shortest ? walk.exposure?.shortest : walk.exposure?.chosen;
  if (colorByShade && shades !== undefined) {
    // Join adjacent edges on the same side of 50% into a single stroke.
    for (let i = 0; i < shades.length;) {
      const first = i;
      const shady = (shades[i] ?? 0) >= 0.5;
      do {
        i++;
      } while (i < shades.length && ((shades[i] ?? 0) >= 0.5) === shady);
      add("exposure", line.slice(first, i + 1), shady ? COLORS.shade : COLORS.sun);
    }
  }
  return lines;
}

export function fitWalk(map: maplibregl.Map, points: Point[], onlyIfNeeded: boolean): void {
  if (points.length === 0) {
    return;
  }
  const padding = routePadding();
  const { clientHeight, clientWidth } = map.getContainer();
  if (padding.left + padding.right >= clientWidth || padding.top + padding.bottom >= clientHeight) {
    return;
  }
  const bounds = new maplibregl.LngLatBounds();
  let visible = true;
  for (const point of points) {
    bounds.extend(point);
    if (onlyIfNeeded && visible) {
      const { x, y } = map.project(point);
      visible = x > padding.left && x < clientWidth - padding.right
        && y > padding.top && y < clientHeight - padding.bottom;
    }
  }
  if (!onlyIfNeeded || !visible) {
    map.fitBounds(bounds, { padding, maxZoom: 17.5, duration: 430, linear: true, bearing: map.getBearing() });
  }
}

/** Goes to a place that was picked by name, in the middle of the space around the panels. */
export function showPlace(map: maplibregl.Map, point: Point): void {
  const { left, right, top, bottom } = routePadding();
  const far = map.getCenter().distanceTo(new maplibregl.LngLat(...point)) > MAX_WALK_M;
  map.easeTo({
    center: point,
    zoom: Math.max(map.getZoom(), WALK_ZOOM),
    offset: [(left - right) / 2, (top - bottom) / 2],
    // Farther than a walk, it would only load tiles of what's between.
    duration: far ? 0 : 550,
  });
}

export function addRouteMap(map: maplibregl.Map) {
  let data: FeatureCollection = EMPTY;
  map.once("style.load", () => {
    map.addSource(SOURCE, { type: "geojson", data });
    const stroke = (
      id: string, kind: Stroke, width: number, color?: string, dash?: number[],
    ): void => {
      map.addLayer({
        id,
        type: "line",
        source: SOURCE,
        filter: ["==", ["get", "kind"], kind],
        layout: { "line-join": "round", "line-cap": "round" },
        paint: {
          "line-color": color ?? ["get", "color"],
          "line-width": width,
          ...(dash ? { "line-dasharray": dash } : {}),
        },
      });
    };
    stroke("sunlight-alternative-edge", "other", 7, "#ffffff");
    stroke(OTHER, "other", 4, undefined, [1.4, 2.2]);
    stroke("sunlight-gap-edge", "gap", 6, "#ffffff", [0.05, 1.2]);
    stroke("sunlight-gap", "gap", 3, undefined, [0.1, 2.4]);
    stroke("sunlight-edge", "active", 10, "#ffffff");
    stroke(ACTIVE, "active", 6);
    stroke("sunlight-exposure", "exposure", 6);
  });
  return {
    set(lines: Lines | null): void {
      data = lines ?? EMPTY;
      map.getSource<maplibregl.GeoJSONSource>(SOURCE)?.setData(data);
    },
    hit(point: maplibregl.Point): "active" | "other" | null {
      if (!map.getLayer(OTHER)) {
        return null;
      }
      const { x, y } = point;
      const hits = map.queryRenderedFeatures([[x - 5, y - 5], [x + 5, y + 5]], { layers: [ACTIVE, OTHER] });
      return hits.length === 0 ? null : hits[0]?.layer.id === OTHER ? "other" : "active";
    },
  };
}
