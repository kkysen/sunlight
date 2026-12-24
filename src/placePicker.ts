import type { Map as MapLibreMap } from "maplibre-gl";
import { searchPlaces, type Pin } from "./places";
import type { Point } from "./routeMap";
import { element, icon } from "./ui";

const TYPES: Record<string, string> = {
  railway: "Station", bus: "Bus stop", bicycle_rental: "Bike station", atm: "ATM", fast_food: "Food",
};

/** Search is local to the current viewport. Panning refreshes an open search after tiles arrive. */
export function addPlacePicker(
  map: MapLibreMap,
  origin: () => Point,
  pick: (pin: Pin) => void,
  cancel: () => void,
) {
  const picker = element("place-picker");
  const input = element<HTMLInputElement>("place-query");
  const list = element("places");
  const note = element("place-note");
  let timer: number | undefined;
  let waitingForMap = false;

  function showMatches(query: string): void {
    const matches = searchPlaces(map, query, origin());
    for (const place of matches) {
      const { kind, distanceM } = place;
      const button = document.createElement("button");
      const name = document.createElement("span");
      name.textContent = place.name;
      const hint = document.createElement("small");
      const type = TYPES[kind] ?? kind.replaceAll("_", " ");
      const distance = distanceM < 1000 ? `${Math.round(distanceM)} m` : `${(distanceM / 1000).toFixed(1)} km`;
      hint.textContent = `${type} · ${distance}`;
      name.append(hint);
      button.append(icon(kind === "railway" ? "train" : "pin"), name);
      button.addEventListener("click", () => pick(place));
      list.append(button);
    }
    if (matches.length === 0) {
      note.textContent = waitingForMap ? "Loading places…" : "No matches in view. Pan or zoom in to search another area.";
    }
  }

  function search(immediate = false): void {
    window.clearTimeout(timer);
    list.replaceChildren();
    note.textContent = "";
    const query = input.value.trim().toLowerCase();
    waitingForMap = !picker.hidden && query.length >= 2 && (!map.loaded() || map.isMoving());
    if (picker.hidden || query.length < 2 || map.isMoving()) return;
    if (immediate) {
      showMatches(query);
    } else {
      timer = window.setTimeout(() => showMatches(query), 120);
    }
  }

  input.addEventListener("input", () => search());
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.isComposing && input.value.trim() !== "") {
      event.preventDefault();
      if (!list.firstChild) search(true);
      list.querySelector("button")?.click();
    }
  });
  picker.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const buttons = [...list.querySelectorAll("button")];
    if (buttons.length === 0) return;
    event.preventDefault();
    const index = buttons.findIndex((button) => button === document.activeElement);
    const next = event.key === "ArrowDown" ? Math.min(index + 1, buttons.length - 1) : index - 1;
    (buttons[next] ?? input).focus();
  });
  element("cancel-pick").addEventListener("click", cancel);
  const moved = (): void => {
    if (!picker.hidden && input.value !== "") search();
  };
  map.on("movestart", moved);
  map.on("moveend", moved);
  map.on("idle", () => {
    if (waitingForMap) search();
  });
  map.once("remove", () => window.clearTimeout(timer));

  return (open: boolean): void => {
    picker.hidden = !open;
    input.value = "";
    search();
    if (open) {
      const focus = window.matchMedia("(pointer: coarse)").matches ? map.getCanvas() : input;
      focus.focus({ preventScroll: true });
    }
  };
}
