import * as maplibregl from "maplibre-gl";
import { ceilToInputStep, formatClock, getDepartureMs, onDepartureChange, toInputValue } from "./departure";
import { includeFirstView } from "./firstView";
import { addLocation, isResizing } from "./map";
import { addPlacePicker } from "./placePicker";
import { nearbyName, type Pin } from "./places";
import { SLICE_S, type RouteMode } from "./route";
import { addRouteMap, fitWalk, type Point } from "./routeMap";
import { isRouteResponse, type RouteCancel, type RouteRequest, type RouteResponse } from "./routeProtocol";
import { routeResults } from "./routeResults";
import { element, icon } from "./ui";

/** A new location this far from the last route's start, in meters, replans the route. */
const REPLAN_MOVE_M = 50;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Allow a second click or a zoom to cancel an unprompted destination tap. */
const TAP_DELAY_MS = 250;

type Stop = "from" | "to";

/** Sun from October to April, when warmth is welcome, and shade from May to September. */
export function defaultMode(date: Date): RouteMode {
  const month = Number(toInputValue(date.getTime()).slice(5, 7));
  return month >= 5 && month <= 9 ? "shade" : "sun";
}

function marker(stop: Stop): maplibregl.Marker {
  const node = document.createElement("div");
  node.className = stop === "from" ? "route-start" : "route-pin";
  node.title = stop === "from" ? "Drag to move the start" : "Drag to move the destination";
  node.setAttribute("aria-label", node.title);
  if (stop === "to") {
    node.append(icon("pin"));
  }
  return new maplibregl.Marker({ element: node, draggable: true, anchor: stop === "to" ? "bottom" : "center" });
}

export function addRouting(map: maplibregl.Map) {
  const planner = element("planner");
  const plan = element("plan");
  const fold = element("fold");
  const foldLabel = element("fold-label");
  const status = element("route-status");
  const resultBox = element("results");
  const fromButton = element("from");
  const toButton = element("to");
  const detour = element<HTMLInputElement>("detour");
  const options = element("options");
  const flex = element<HTMLSelectElement>("flex");
  const radios = plan.querySelectorAll<HTMLInputElement>("input[name=mode]");
  const fromMarker = marker("from");
  const toMarker = marker("to");
  const lines = addRouteMap(map);
  const results = routeResults(lines.set, (hours) => { flex.value = String(hours); }, setStatus);
  const showSearch = addPlacePicker(map,
    () => choosing === "to" ? origin() : map.getCenter().toArray(),
    (pin) => {
      if (choosing !== null) {
        setPin(choosing, pin.point, pin.name);
      }
    }, cancelPick);

  // A map-center start freezes at the first destination tap, so fitting and panning can't move it.
  let start: Pin | null = null;
  let location: Point | null = null;
  let staleLocation = false;
  let end: Pin | null = null;
  let choosing: Stop | null = null;
  let message = "";
  let mode = defaultMode(new Date());
  let nextId = 1;
  let request: RouteRequest | null = null;
  let shouldFit = false;
  let worker: Worker | null = null;
  let timer: number | undefined;
  let tap: number | undefined;

  function origin(): Point {
    return start?.point ?? location ?? map.getCenter().toArray();
  }

  // Picking a pin temporarily replaces the message, including errors and work in progress.
  function setStatus(text: string): void {
    message = text;
    if (choosing === null) {
      status.textContent = text;
    }
  }

  function showPins(): void {
    const fromName = start?.name ?? (location === null ? "Map center" : staleLocation ? "Last location" : "My location");
    element("from-name").textContent = fromName;
    element("to-name").textContent = end?.name ?? "Search or tap the map";
    fromButton.setAttribute("aria-label", `Start, ${fromName}. Search or pick on map`);
    toButton.setAttribute("aria-label", `Destination, ${end?.name ?? "not set"}. Search or pick on map`);
    toButton.classList.toggle("placeholder", end === null);
    element<HTMLButtonElement>("swap").disabled = end === null;
    element("fit").hidden = end === null;
    resultBox.hidden = start === null && end === null;
    foldLabel.textContent = plan.hidden ? planner.dataset.summary ?? (end === null ? "Plan a walk" : "Show walk") : "";
    const node = fromMarker.getElement();
    node.classList.toggle("following", start === null);
    node.classList.toggle("center", start === null && location === null);
    if (plan.hidden && start === null && location === null && end === null) {
      fromMarker.remove();
    } else {
      fromMarker.setLngLat(origin());
      if (!node.isConnected) {
        fromMarker.addTo(map);
      }
    }
    if (end !== null) {
      toMarker.setLngLat(end.point);
      if (!toMarker.getElement().isConnected) {
        toMarker.addTo(map);
      }
    } else {
      toMarker.remove();
    }
  }

  function setChoosing(stop: Stop | null): void {
    window.clearTimeout(tap);
    choosing = stop;
    map.getCanvas().classList.toggle("choosing", stop !== null);
    fromButton.setAttribute("aria-pressed", String(stop === "from"));
    toButton.setAttribute("aria-pressed", String(stop === "to"));
    showSearch(stop !== null);
    if (stop !== null) {
      status.textContent = stop === "from" ? "Tap the map to move the start" : "Tap the map to set a destination";
    } else {
      status.textContent = message;
    }
  }

  function cancelPick(): void {
    const button = choosing === "from" ? fromButton : toButton;
    setChoosing(null);
    button.focus({ preventScroll: true });
  }

  function expand(expanded: boolean): void {
    plan.hidden = !expanded;
    fold.setAttribute("aria-expanded", String(expanded));
    fold.setAttribute("aria-label", expanded ? "Collapse planner to explore shadows" : "Show walk planner");
    fold.title = expanded ? "Explore without setting pins" : "Plan a walk";
    if (!expanded) {
      setChoosing(null);
    }
    showPins();
  }

  function fit(onlyIfNeeded: boolean): void {
    if (end !== null) {
      const box = planner.getBoundingClientRect();
      const room = element("daylight").getBoundingClientRect().top - box.bottom;
      // On short screens the cards can otherwise meet and hide both pins.
      if (window.innerWidth - box.right < 270 && room < 165) {
        expand(false);
      }
      fitWalk(map, [origin(), end.point, ...results.points()], onlyIfNeeded);
    }
  }

  function show(response: RouteResponse): void {
    if (request === null || response.id !== request.id) {
      return;
    }
    resultBox.removeAttribute("aria-busy");
    if (response.type === "route" && response.line.length >= 2 && response.lengthM > 0) {
      results.show(response, request, map.getCenter().toArray());
      console.debug(`route: loaded in ${Math.round(response.loadMs)} ms, routed in ${Math.round(response.routeMs)} ms`);
      if (shouldFit) {
        shouldFit = false;
        fit(true);
      }
    } else {
      results.reset(false);
      switch (response.type) {
        case "route":
          setStatus("Start and destination meet on the same path. Move a pin to walk farther.");
          break;
        case "none":
          setStatus(response.reason);
          break;
        case "unavailable":
          setStatus("Walking data unavailable. Check your connection and try again.");
          break;
        case "error":
          setStatus("Couldn't find a route. Try moving a pin.");
          console.error("sunlight: route worker failed", response.message);
          break;
      }
      showPins();
    }
  }

  function startWorker(): Worker {
    const started = new Worker(new URL("./routeWorker.ts", import.meta.url), { type: "module" });
    includeFirstView(started);
    started.addEventListener("message", (event: MessageEvent<unknown>) => {
      if (isRouteResponse(event.data)) {
        show(event.data);
      }
    });
    started.addEventListener("error", (event) => {
      started.terminate();
      worker = null;
      if (request !== null) {
        show({ type: "error", id: request.id, message: event.message });
      }
    });
    return started;
  }

  /** Keep the departure stable within a live minute so a mode switch reuses the shade calculations. */
  function replan({ moved = false, delay = 0, refresh = false } = {}): void {
    if (end === null) {
      return;
    }
    const windowMs = Number(flex.value) * HOUR;
    const now = Date.now();
    const fixed = getDepartureMs();
    const departureMs = windowMs > 0 ? ceilToInputStep(fixed ?? now) : fixed ?? Math.floor(now / MINUTE) * MINUTE;
    if (refresh && departureMs === request?.departureMs
      && (results.hasWalk() || resultBox.hasAttribute("aria-busy"))) {
      return;
    }
    window.clearTimeout(timer);
    const resetChoice = moved || mode !== request?.mode;
    request = {
      id: nextId++,
      from: origin(),
      to: end.point,
      mode,
      detour: detour.valueAsNumber / 100,
      departureMs,
      ...(windowMs > 0 ? { windowMs } : {}),
    };
    results.reset(!moved, resetChoice);
    resultBox.setAttribute("aria-busy", "true");
    setStatus(windowMs > 0
      ? `Comparing ${windowMs / (SLICE_S * 1000) + 1} times to leave…`
      : "Finding a walk…");
    const send = (): void => {
      worker ??= startWorker();
      worker.postMessage(request);
    };
    if (delay > 0) {
      timer = window.setTimeout(send, delay);
    } else {
      send();
    }
  }

  const tracking = addLocation(map, (point, follow, stale) => {
    const previous = location;
    location = point;
    staleLocation = stale;
    if (follow) {
      start = null;
      if (choosing === "from") setChoosing(null);
    }
    if (start !== null) {
      return;
    }
    if (point === null && end !== null && previous !== null) {
      start = { point: previous, name: "Last location" };
    }
    showPins();
    if (point !== null && end !== null && (follow || request === null
      || new maplibregl.LngLat(...request.from).distanceTo(new maplibregl.LngLat(...point)) > REPLAN_MOVE_M)) {
      replan();
    }
  });

  function setPin(stop: Stop, point: Point, name?: string): void {
    options.setAttribute("aria-expanded", "false");
    if (stop === "from") {
      start = { point, name: name ?? nearbyName(map, point, "Dropped start") };
      tracking.stop();
    } else {
      tracking.stopCentering();
      if (start === null && location === null) {
        const center = origin();
        start = { point: center, name: nearbyName(map, center, "Map start") };
        tracking.stop();
      }
      end = { point, name: name ?? nearbyName(map, point, "Dropped pin") };
    }
    setChoosing(null);
    showPins();
    shouldFit = end !== null;
    replan({ moved: true });
  }

  fold.addEventListener("click", () => expand(Boolean(plan.hidden)));
  options.addEventListener("click", () => {
    options.setAttribute("aria-expanded", String(options.getAttribute("aria-expanded") === "false"));
  });
  fromButton.addEventListener("click", () => setChoosing(choosing === "from" ? null : "from"));
  toButton.addEventListener("click", () => setChoosing(choosing === "to" ? null : "to"));
  element("fit").addEventListener("click", () => fit(false));
  element("swap").addEventListener("click", () => {
    if (end !== null) {
      const old = start ?? { point: origin(), name: "Previous start" };
      start = end;
      end = old;
      tracking.stop();
      setChoosing(null);
      showPins();
      shouldFit = true;
      replan({ moved: true });
    }
  });
  element("clear").addEventListener("click", () => {
    window.clearTimeout(timer);
    request = null;
    const cancel: RouteCancel = { type: "cancel" };
    worker?.postMessage(cancel);
    end = null;
    start = null;
    shouldFit = false;
    results.reset(false, true);
    setStatus("");
    resultBox.removeAttribute("aria-busy");
    setChoosing(null);
    showPins();
    toButton.focus({ preventScroll: true });
  });
  element("exposure").title = "Orange for mostly sunny stretches, blue for mostly shaded stretches";
  fromMarker.on("dragend", () => setPin("from", fromMarker.getLngLat().toArray()));
  toMarker.on("dragend", () => setPin("to", toMarker.getLngLat().toArray()));
  map.on("click", (event) => {
    window.clearTimeout(tap);
    const target = event.originalEvent.target;
    if (plan.hidden || map.isZooming() || event.originalEvent.detail > 1 || (target instanceof Node
      && (toMarker.getElement().contains(target) || fromMarker.getElement().contains(target)))) {
      return;
    }
    const point = event.lngLat.toArray();
    if (choosing !== null) {
      setPin(choosing, point);
      return;
    }
    if (end !== null) {
      const hit = lines.hit(event.point);
      if (hit !== null) {
        if (hit === "other") {
          results.swapRoute();
        }
        return;
      }
    }
    tap = window.setTimeout(() => setPin("to", point), TAP_DELAY_MS);
  });
  document.addEventListener("keydown", (event) => {
    const query = element<HTMLInputElement>("place-query");
    if (event.key === "Enter" && choosing !== null
      && (event.target === map.getCanvas() || (event.target === query && query.value === ""))) {
      event.preventDefault();
      setPin(choosing, map.getCenter().toArray());
    }
    if (event.key === "Escape") {
      window.clearTimeout(tap);
    }
    if (event.key === "Escape" && choosing !== null) {
      cancelPick();
    }
  });
  map.on("movestart", () => {
    if (isResizing()) return;
    window.clearTimeout(tap);
    shouldFit = false;
  });
  map.on("move", () => {
    if (start === null && location === null && end === null && !plan.hidden) {
      fromMarker.setLngLat(map.getCenter());
    }
  });

  for (const radio of radios) {
    radio.checked = radio.value === mode;
    radio.addEventListener("change", () => {
      mode = radio.value === "sun" ? "sun" : "shade";
      planner.dataset.mode = mode;
      replan();
    });
  }
  function showDetour(): void {
    element("detour-value").textContent = `${detour.value}%`;
    detour.style.setProperty("--fill", `${detour.valueAsNumber / Number(detour.max) * 100}%`);
    detour.setAttribute("aria-valuetext", `${detour.value}% farther`);
  }
  function showLeave(): void {
    const fixed = getDepartureMs();
    element("leave-time").textContent = fixed === null ? "now" : formatClock(fixed);
  }
  detour.addEventListener("input", showDetour);
  detour.addEventListener("change", () => replan());
  flex.addEventListener("change", () => replan());
  onDepartureChange(() => {
    showLeave();
    replan({ delay: 160 });
  });
  map.once("remove", () => {
    window.clearTimeout(tap);
    window.clearTimeout(timer);
    worker?.terminate();
  });
  planner.dataset.mode = mode;
  showDetour();
  showLeave();
  const shortScreen = window.matchMedia("(max-height: 559px)");
  expand(!shortScreen.matches);
  shortScreen.addEventListener("change", () => {
    // A software keyboard can shrink the viewport while someone is typing.
    if (choosing === null) expand(!shortScreen.matches);
  });
  return {
    refreshStatus: results.refreshStatus,
    refreshTime: () => {
      if (end !== null && getDepartureMs() === null) {
        replan({ refresh: true });
      }
    },
  };
}
