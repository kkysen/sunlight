import * as maplibregl from "maplibre-gl";
import type { FeatureCollection } from "geojson";
import { cachedCloudCover, isOvercast, OVERCAST_NOTE } from "./clouds";
import {
  ceilToInputStep,
  fromInputValue,
  getDepartureDate,
  getDepartureMs,
  lowercaseMeridiem,
  onDepartureChange,
  setDepartureMs,
  toInputValue,
} from "./departure";
import { WALK_SPEED_MPS, type RouteMode } from "./route";
import { isRouteResponse, type RouteCancel, type RouteRequest, type RouteResponse } from "./routeProtocol";

/**
 * Walking routes on the map: tap to set a destination, pick Sun or Shade and how far to detour,
 * and the route from your location (or the map center, or wherever you drag the start marker)
 * is computed in `src/routeWorker.ts`.
 */

const SOURCE_ID = "sunlight-route";
const LAYER_ID = "sunlight-route";
/** The shortest route, drawn faintly under the chosen one. */
const SHORTEST_SOURCE_ID = "sunlight-route-shortest";
const SHORTEST_LAYER_ID = "sunlight-route-shortest";
const COLORS: Record<RouteMode, string> = { sun: "#e8890c", shade: "#2b59c3" };

/** Largest detour on the slider, and its default, in percent. */
const MAX_DETOUR_PCT = 30;
const DEFAULT_DETOUR_PCT = 15;

/** A new location this far from the last route's start, in meters, replans the route. */
const REPLAN_MOVE_M = 50;

const HOUR_MS = 3_600_000;

/** The worker tries a departure every 10 minutes of a window. */
const DEPARTURE_STEP_MS = 600_000;

const EMPTY: FeatureCollection = { type: "FeatureCollection", features: [] };

/** Sun from October to April, when warmth is welcome; shade from May to September. */
export function defaultMode(date: Date): RouteMode {
  const month = date.getMonth() + 1;
  return month >= 5 && month <= 9 ? "shade" : "sun";
}

/** Whether two lines pass through the same points. */
export function sameLine(a: Array<[number, number]>, b: Array<[number, number]>): boolean {
  return a.length === b.length && a.every((point, i) => point[0] === b[i]?.[0] && point[1] === b[i]?.[1]);
}

/** The start marker's element: a 44 px square to grab on a phone, around a green dot (see `src/style.css`). */
function startElement(): HTMLElement {
  const element = document.createElement("div");
  // Only the dot can be grabbed while it follows your location (see `src/style.css`).
  element.className = "route-start following";
  element.setAttribute("aria-label", "Start of the walk: drag to move it");
  return element;
}

function distanceM(a: [number, number], b: [number, number]): number {
  const lat = ((a[1] + b[1]) / 2) * (Math.PI / 180);
  return Math.hypot((b[0] - a[0]) * Math.cos(lat), b[1] - a[1]) * 111_320;
}

/** A clock time such as "2:10 pm". */
export function formatClock(ms: number): string {
  return lowercaseMeridiem(new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" })
    .format(new Date(ms)));
}

/**
 * One line about a route, e.g. "2.5 km · 32 min · 25% sun (shortest: 5%)".
 * With a window of departures it leads with the best time instead, e.g.
 * "Leave 2:10 pm · 2.5 km · 32 min · 40% sun (at 1:00 pm: 25%)".
 */
export function describeRoute(response: RouteResponse & { type: "route" }, mode: RouteMode): string {
  const roundedM = Math.round(response.lengthM / 10) * 10;
  const km = roundedM < 1000 ? `${roundedM} m`
    : `${(response.lengthM / 1000).toFixed(1)} km`;
  const minutes = `${Math.max(1, Math.round(response.lengthM / WALK_SPEED_MPS / 60))} min`;
  const pct = (target: number, length: number): number => (length === 0 ? 0 : Math.round((100 * target) / length));
  const word = mode === "sun" ? "sun" : "shade";
  const window = response.window;
  const first = window?.departures[0];
  const last = window?.departures[window.departures.length - 1];
  // A later departure after sunset (the best one in Shade mode) still needs its time,
  // but a first departure after sunset gets the plain sun-down wording.
  const laterSunDown = response.lengthOnly === "sunDown" && window?.departureMs !== first?.departureMs;
  if (window !== undefined && first !== undefined && last !== undefined
    && (response.lengthOnly === null || laterSunDown)) {
    const share = laterSunDown ? "after sunset" : `${pct(response.targetM, response.lengthM)}% ${word}`;
    if (window.departureMs === first.departureMs) {
      const hours = Math.round((last.departureMs - first.departureMs) / 3_600_000);
      return `Leave ${formatClock(first.departureMs)} (best in the next ${hours} h) · ${km} · ${minutes} · ${share}`;
    }
    return `Leave ${formatClock(window.departureMs)} · ${km} · ${minutes} · ${share}`
      + ` (at ${formatClock(first.departureMs)}: ${Math.round(100 * first.targetFraction)}%)`;
  }
  let shade: string;
  if (response.lengthOnly === "sunDown") {
    shade = "sun is down, so the shortest route";
  } else if (response.lengthOnly === "noShadowData") {
    shade = "no shadow data, so the shortest route";
  } else {
    shade = `${pct(response.targetM, response.lengthM)}% ${word}`
      + ` (shortest: ${pct(response.shortestTargetM, response.shortestLengthM)}%)`;
  }
  return `${km} · ${minutes} · ${shade}`;
}

/** The best departure of a window when it isn't the window's first, else null. */
export function betterDeparture(response: RouteResponse & { type: "route" }): number | null {
  const window = response.window;
  const first = window?.departures[0];
  if (window === undefined || first === undefined || response.lengthOnly === "noShadowData") {
    return null;
  }
  return window.departureMs === first.departureMs ? null : window.departureMs;
}

/** A route's status line inputs, fixed when it was planned, so a later pan or mode change doesn't alter it. */
interface ShownRoute {
  response: RouteResponse & { type: "route" };
  mode: RouteMode;
  from: [number, number];
  fromMapCenter: boolean;
  /** The map center when the route's answer arrived: the only place the forecast is fetched for. */
  cloudFrom: [number, number];
}

/**
 * Add the route panel, the route layer, and its worker.
 * `geolocate` is the map's location control, whose fixes are the route's start.
 * The panel goes in `parent`.
 */
export function addRouting(
  map: maplibregl.Map,
  geolocate: maplibregl.GeolocateControl,
  parent: HTMLElement,
): { refreshStatus: () => void } {
  const worker = new Worker(new URL("./routeWorker.ts", import.meta.url), { type: "module" });

  // The panel: Sun / Shade, the detour slider, and a status line.
  const panel = document.createElement("div");
  panel.className = "route-panel";
  const modes = document.createElement("div");
  modes.className = "route-modes";
  // The radios get their own group, so the clear button isn't one of them.
  const radios = document.createElement("div");
  radios.className = "route-radios";
  radios.setAttribute("role", "radiogroup");
  radios.setAttribute("aria-label", "Route mode");
  const buttons = new Map<RouteMode, HTMLButtonElement>();
  for (const [value, label] of [["sun", "Sun"], ["shade", "Shade"]] as const) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.setAttribute("role", "radio");
    button.addEventListener("click", () => {
      setMode(value);
      plan();
    });
    button.addEventListener("keydown", (event) => {
      // Like a native radio group: arrows move to the next or previous radio and select it.
      const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1
        : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1
        : 0;
      if (step === 0) {
        return;
      }
      event.preventDefault();
      const order = [...buttons.keys()];
      const next = order[(order.indexOf(value) + step + order.length) % order.length];
      if (next !== undefined) {
        setMode(next);
        buttons.get(next)?.focus();
        plan();
      }
    });
    buttons.set(value, button);
    radios.append(button);
  }
  modes.append(radios);
  const clearButton = document.createElement("button");
  clearButton.type = "button";
  clearButton.className = "route-clear";
  clearButton.textContent = "×";
  clearButton.title = "Clear the route";
  clearButton.setAttribute("aria-label", "Clear the route");
  clearButton.hidden = true;
  modes.append(clearButton);
  const detourLabel = document.createElement("label");
  detourLabel.className = "route-detour";
  const detourText = document.createElement("span");
  const slider = document.createElement("input");
  slider.type = "range";
  slider.min = "0";
  slider.max = String(MAX_DETOUR_PCT);
  slider.step = "5";
  slider.value = String(DEFAULT_DETOUR_PCT);
  detourLabel.append(detourText, slider);
  const leaveLabel = document.createElement("label");
  leaveLabel.className = "route-leave";
  const leaveText = document.createElement("span");
  leaveText.textContent = "Leave";
  const leaveInput = document.createElement("input");
  leaveInput.type = "datetime-local";
  leaveInput.step = "300";
  const nowButton = document.createElement("button");
  nowButton.type = "button";
  nowButton.textContent = "Now";
  nowButton.title = "Leave now";
  leaveLabel.append(leaveText, leaveInput);
  const leaveRow = document.createElement("div");
  leaveRow.className = "route-leave-row";
  leaveRow.append(leaveLabel, nowButton);
  const flexLabel = document.createElement("label");
  flexLabel.className = "route-flex";
  const flexText = document.createElement("span");
  flexText.textContent = "Flexible by";
  const flexSelect = document.createElement("select");
  for (const [hours, label] of [[0, "No"], [1, "1 h"], [2, "2 h"], [3, "3 h"]] as const) {
    const option = document.createElement("option");
    option.value = String(hours);
    option.textContent = label;
    flexSelect.append(option);
  }
  flexLabel.append(flexText, flexSelect);
  const useButton = document.createElement("button");
  useButton.type = "button";
  useButton.hidden = true;
  const flexRow = document.createElement("div");
  flexRow.className = "route-leave-row";
  flexRow.append(flexLabel, useButton);
  const status = document.createElement("div");
  status.className = "route-status";
  status.setAttribute("role", "status");
  panel.append(modes, detourLabel, leaveRow, flexRow, status);
  parent.append(panel);

  let mode: RouteMode = defaultMode(new Date());
  let destination: [number, number] | null = null;
  let located: [number, number] | null = null;
  /** The start of the latest request, to replan when the location moves. */
  let plannedFrom: [number, number] | null = null;
  let currentId = 0;
  /** The best departure the "Use" button would pick, or null while it's hidden. */
  let betterMs: number | null = null;
  /** The route the status line describes, or null when it says something else. */
  let shownRoute: ShownRoute | null = null;
  /** The mode of the latest request, which a route response was planned with. */
  let plannedMode: RouteMode = mode;
  let source: maplibregl.GeoJSONSource | null = null;
  let shortestSource: maplibregl.GeoJSONSource | null = null;
  /** Where the start marker was dropped, or null while the start follows your location. */
  let customStart: [number, number] | null = null;

  const destinationMarker = new maplibregl.Marker({ color: "#c0392b", draggable: true });
  destinationMarker.getElement().classList.add("route-pin");
  /** Always shows where the walk starts: your location, the map center, or where it was dropped. */
  const originMarker = new maplibregl.Marker({ element: startElement(), draggable: true });

  function setMode(value: RouteMode): void {
    mode = value;
    for (const [key, button] of buttons) {
      button.setAttribute("aria-checked", String(key === value));
      // Roving tabindex: only the checked radio is in the tab order.
      button.tabIndex = key === value ? 0 : -1;
    }
  }

  function showDetour(): void {
    detourText.textContent = `Detour up to ${slider.value}%`;
  }

  /** Show the fixed departure time, or the current time (without leaving "now") when it's null. */
  function showLeave(): void {
    const fixed = getDepartureMs();
    leaveInput.value = toInputValue(fixed ?? Date.now());
    nowButton.hidden = fixed === null;
  }

  /** " · sun and shade barely differ" when the cached forecast says the departure hour is overcast. */
  function overcastSuffix(departureMs: number, from: [number, number]): string {
    const clouds = cachedCloudCover(from[1], from[0], departureMs);
    return clouds !== null && isOvercast(clouds) ? ` · ${OVERCAST_NOTE}` : "";
  }

  function setStatus(text: string): void {
    shownRoute = null;
    status.textContent = text;
  }

  function showRouteStatus(response: RouteResponse & { type: "route" }): void {
    const from = plannedFrom ?? map.getCenter().toArray();
    renderRouteStatus({
      response,
      mode: plannedMode,
      from,
      fromMapCenter: located === null && customStart === null,
      cloudFrom: map.getCenter().toArray(),
    });
  }

  function renderRouteStatus(route: ShownRoute): void {
    const { response } = route;
    setStatus(describeRoute(response, route.mode)
      + overcastSuffix(response.window?.departureMs ?? getDepartureMs() ?? Date.now(), route.cloudFrom)
      + (route.fromMapCenter ? " · from the map center" : "")
      + (response.failedTiles > 0 ? " · some map data missing" : ""));
    shownRoute = route;
  }

  function clearLine(): void {
    source?.setData(EMPTY);
    shortestSource?.setData(EMPTY);
    useButton.hidden = true;
    betterMs = null;
  }

  function plan(): void {
    currentId += 1;
    if (destination === null) {
      return;
    }
    // Without a location (denied or not yet found), start from the map center, at the time of the tap.
    const from = customStart ?? located ?? plannedFrom ?? map.getCenter().toArray();
    originMarker.setLngLat(from).addTo(map);
    plannedFrom = from;
    plannedMode = mode;
    useButton.hidden = true;
    betterMs = null;
    const windowMs = Number(flexSelect.value) * HOUR_MS;
    const departureMs = getDepartureDate().getTime();
    setStatus(windowMs > 0
      ? `Comparing ${windowMs / DEPARTURE_STEP_MS + 1} times to leave…`
      : "Finding a route…");
    const request: RouteRequest = {
      id: currentId,
      from,
      to: destination,
      mode,
      detour: Number(slider.value) / 100,
      departureMs: windowMs > 0 ? ceilToInputStep(departureMs) : departureMs,
      ...(windowMs > 0 ? { windowMs } : {}),
    };
    worker.postMessage(request);
  }

  function show(response: RouteResponse): void {
    switch (response.type) {
      case "route":
        // The color follows the route's own mode, not the button, which may have changed since.
        if (map.getLayer(LAYER_ID) !== undefined) {
          map.setPaintProperty(LAYER_ID, "line-color", COLORS[plannedMode]);
        }
        source?.setData({
          type: "Feature",
          geometry: { type: "LineString", coordinates: response.line },
          properties: {},
        });
        shortestSource?.setData(sameLine(response.line, response.shortestLine)
          ? EMPTY
          : {
            type: "Feature",
            geometry: { type: "LineString", coordinates: response.shortestLine },
            properties: {},
          });
        betterMs = betterDeparture(response);
        useButton.hidden = betterMs === null;
        if (betterMs !== null) {
          useButton.textContent = `Use ${formatClock(betterMs)}`;
        }
        showRouteStatus(response);
        console.debug(`route: loaded in ${Math.round(response.loadMs)} ms, routed in ${Math.round(response.routeMs)} ms`);
        break;
      case "none":
        clearLine();
        setStatus(response.reason);
        break;
      case "unavailable":
        clearLine();
        setStatus("Walking data unavailable");
        console.info(`sunlight: no walking data (${response.reason})`);
        break;
      case "error":
        clearLine();
        setStatus("Couldn't find a route");
        console.error(`sunlight: route worker failed: ${response.message}`);
        break;
    }
  }

  worker.addEventListener("message", (event: MessageEvent<unknown>) => {
    if (isRouteResponse(event.data) && event.data.id === currentId) {
      show(event.data);
    }
  });
  worker.addEventListener("error", (event) => {
    console.error("sunlight: route worker error", event.message);
    clearLine();
    setStatus("Couldn't find a route");
  });

  leaveInput.addEventListener("change", () => {
    setDepartureMs(fromInputValue(leaveInput.value));
    showLeave();
  });
  nowButton.addEventListener("click", () => {
    setDepartureMs(null);
    showLeave();
  });
  leaveInput.addEventListener("focus", showLeave);
  window.setInterval(() => {
    if (getDepartureMs() === null && document.activeElement !== leaveInput) {
      showLeave();
    }
  }, 60_000);
  onDepartureChange(() => {
    showLeave();
    plan();
  });

  flexSelect.addEventListener("change", plan);
  useButton.addEventListener("click", () => {
    if (betterMs === null) {
      return;
    }
    const ms = betterMs;
    flexSelect.value = "0";
    // The departure change replans the single departure.
    setDepartureMs(ms);
  });

  slider.addEventListener("input", showDetour);
  slider.addEventListener("change", plan);
  /** Puts the start back on your location, if there is a fix, and has it follow the fix. */
  function followLocation(): void {
    customStart = null;
    plannedFrom = null;
    originMarker.getElement().classList.add("following");
    if (located === null) {
      originMarker.remove();
      if (destination !== null) {
        // No fix yet: replan from the map center rather than leave the route from the dropped start.
        plan();
      }
    } else {
      originMarker.setLngLat(located).addTo(map);
    }
  }

  clearButton.addEventListener("click", () => {
    currentId += 1;
    // Stop a window plan that's still running; its answer would be ignored anyway.
    const cancel: RouteCancel = { type: "cancel" };
    worker.postMessage(cancel);
    destination = null;
    followLocation();
    destinationMarker.remove();
    clearLine();
    clearButton.hidden = true;
    setStatus("Tap the map to set a destination");
  });

  originMarker.on("dragend", () => {
    customStart = originMarker.getLngLat().toArray();
    originMarker.getElement().classList.remove("following");
    plannedFrom = customStart;
    clearButton.hidden = false;
    if (destination !== null) {
      plan();
    }
  });

  // Re-plan once, when the pin is dropped, not on every move.
  destinationMarker.on("dragend", () => {
    destination = destinationMarker.getLngLat().toArray();
    plan();
  });

  map.on("click", (event) => {
    // A tap on a marker is for the marker.
    // Only our own markers: the location control's accuracy circle is a marker too.
    const target = event.originalEvent.target;
    if (
      target instanceof Node
      && (destinationMarker.getElement().contains(target) || originMarker.getElement().contains(target))
    ) {
      return;
    }
    destination = event.lngLat.toArray();
    destinationMarker.setLngLat(destination).addTo(map);
    clearButton.hidden = false;
    if (located === null && customStart === null) {
      // A new tap restarts from the current map center.
      plannedFrom = null;
    }
    plan();
  });

  const onPosition = (position: GeolocationPosition): void => {
    located = [position.coords.longitude, position.coords.latitude];
    if (customStart !== null) {
      return;
    }
    originMarker.setLngLat(located).addTo(map);
    if (destination !== null && (plannedFrom === null || distanceM(plannedFrom, located) > REPLAN_MOVE_M)) {
      plan();
    }
  };
  // The control's event doesn't carry the position in Chrome
  // (MapLibre copies its own properties, and a `GeolocationPosition`'s are getters),
  // so read the fix the control just got, which needs no new permission.
  // The location button also brings a dropped start back to your location, keeping the destination.
  geolocate.on("trackuserlocationstart", () => {
    if (customStart === null) {
      return;
    }
    followLocation();
    if (destination !== null && located !== null) {
      plan();
    }
  });
  geolocate.on("geolocate", () => {
    navigator.geolocation.getCurrentPosition(onPosition, () => undefined, { maximumAge: 30_000 });
  });

  map.once("load", () => {
    map.addSource(SOURCE_ID, { type: "geojson", data: EMPTY });
    // Neutral gray and faint, so it reads on the light and dark map styles and under the route.
    map.addSource(SHORTEST_SOURCE_ID, { type: "geojson", data: EMPTY });
    map.addLayer({
      id: SHORTEST_LAYER_ID,
      type: "line",
      source: SHORTEST_SOURCE_ID,
      layout: { "line-join": "round", "line-cap": "round" },
      paint: { "line-color": "#666", "line-width": 3, "line-opacity": 0.5 },
    });
    map.addLayer({
      id: LAYER_ID,
      type: "line",
      source: SOURCE_ID,
      layout: { "line-join": "round", "line-cap": "round" },
      paint: { "line-color": COLORS[mode], "line-width": 5, "line-opacity": 0.9 },
    });
    source = map.getSource<maplibregl.GeoJSONSource>(SOURCE_ID) ?? null;
    shortestSource = map.getSource<maplibregl.GeoJSONSource>(SHORTEST_SOURCE_ID) ?? null;
    if (destination !== null) {
      plan();
    }
  });

  setMode(mode);
  showDetour();
  showLeave();
  setStatus("Tap the map to set a destination");
  return {
    /** Redo the route's status line, without re-planning: the cloud forecast may have landed since. */
    refreshStatus: () => {
      if (shownRoute !== null) {
        renderRouteStatus(shownRoute);
      }
    },
  };
}
