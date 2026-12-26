import type { Map as MapLibreMap } from "maplibre-gl";
import { addressIndex, parseAddress } from "./addressSearch";
import { nearestCity } from "./cities";
import { placesFrom, rankPlaces, searchPlaces, withAddresses, type Line, type Pin, type Place } from "./places";
import { isStation, placeIndex, railwayOf } from "./placeSearch";
import type { Point } from "./routeMap";
import { parseStations, searchStations, withoutCopies, type Station } from "./stationSearch";
import subwayUrl from "./subway.geojson?url";
import { element, icon } from "./ui";

const searchCity = placeIndex(`${import.meta.env.BASE_URL}data/places/`);
const searchAddresses = addressIndex(`${import.meta.env.BASE_URL}data/places/`);

let stations: Promise<Station[]> | null = null;
/** The subway's stations, or none if they can't be loaded, which the next search tries again. */
function loadStations(): Promise<Station[]> {
  stations ??= fetch(subwayUrl).then(async (response) => {
    if (!response.ok) throw new Error(`stations: HTTP ${response.status}`);
    return parseStations(await response.json());
  });
  return stations.catch(() => {
    stations = null;
    return [];
  });
}

const TYPES: Record<string, string> = {
  railway: "Station", bus: "Bus stop", bicycle_rental: "Bike station", atm: "ATM", fast_food: "Food",
};

/** Black on yellow, as on the signs, and white on the rest. */
function textColor(color: string): string {
  const [red = 0, green = 0, blue = 0] = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16));
  return 0.299 * red + 0.587 * green + 0.114 * blue > 170 ? "#000" : "#fff";
}

function lineSymbol({ name, color }: Line): HTMLElement {
  const symbol = document.createElement("b");
  symbol.className = "line";
  symbol.textContent = name;
  symbol.style.background = color;
  symbol.style.color = textColor(color);
  return symbol;
}

/** Searches the labels on screen at once, then the whole city around them. Panning refreshes an open search after tiles arrive. */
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
  /** Only the newest search shows its results. */
  let latest = 0;
  /** The city's results haven't come yet, so the first in the list may not stay first. */
  let searching = false;
  /** `Enter` came before the results did. */
  let pickFirst = false;

  async function showMatches(query: string): Promise<void> {
    latest += 1;
    const id = latest;
    searching = true;
    const from = origin();
    const city = nearestCity(from);
    const address = parseAddress(query);
    note.textContent = "Searching…";
    const all = await loadStations();
    if (id !== latest) return;
    let subway = searchStations(all, city.id, query, from, address !== null && address.street[0] !== "saint");
    const onScreen = [...subway, ...withoutCopies(searchPlaces(map, query, from), subway)];
    showPlaces(rankPlaces([...onScreen], query));
    note.textContent = onScreen.length === 0 ? "Searching…" : "";
    try {
      const [inCity, addresses] = await Promise.allSettled([
        searchCity(city.id, query),
        address === null ? [] : searchAddresses(city.id, address),
      ]);
      if (id !== latest) return;
      const located = addresses.status === "fulfilled" ? addresses.value : [];
      if (address !== null && addresses.status === "fulfilled" && located.length + subway.length === 0) {
        // "7 av q" isn't an address, so it's a station and its line.
        subway = searchStations(all, city.id, query, from, false);
        onScreen.push(...subway);
      }
      const found = withoutCopies(placesFrom(from, inCity.status === "fulfilled" ? inCity.value : []), subway);
      // Either is worth showing without the other.
      if (found.length + located.length === 0 && (inCity.status === "rejected" || addresses.status === "rejected")) {
        throw new Error("couldn't search the city");
      }
      // The city's first, since they know which are notable.
      const matches = withAddresses(rankPlaces([...found, ...onScreen], query), located, query, from);
      showPlaces(matches);
      note.textContent = matches.length > 0 ? "" : waitingForMap ? "Loading places…"
        : address !== null ? `We couldn't find that address in ${city.name}. Check the spelling, or tap the map.`
          : `No places found in ${city.name}. Check the spelling, or tap the map.`;
    } catch {
      if (id !== latest) return;
      note.textContent = onScreen.length > 0 ? "" : "Couldn't search the city. Check your connection, or tap the map.";
    }
    searching = false;
    if (pickFirst) {
      pickFirst = false;
      list.querySelector("button")?.click();
    }
  }

  function showPlaces(places: readonly Place[]): void {
    // Keep the keyboard's place in the list while the rest of the results arrive.
    const focused = [...list.children].indexOf(document.activeElement ?? list);
    list.replaceChildren();
    for (const place of places) {
      const { kind, distanceM } = place;
      const button = document.createElement("button");
      const name = document.createElement("span");
      name.textContent = place.name;
      const hint = document.createElement("small");
      const lines = place.lines ?? [];
      const type = place.area ?? railwayOf(kind) ?? (lines.length > 0 ? null : TYPES[kind] ?? kind.replaceAll("_", " "));
      const distance = distanceM < 1000 ? `${Math.round(distanceM)} m` : `${(distanceM / 1000).toFixed(1)} km`;
      // The spaces are for screen readers.
      hint.append(...lines.flatMap((line) => [lineSymbol(line), " "]), type === null ? distance : `${type} · ${distance}`);
      name.append(hint);
      button.append(icon(isStation(kind) ? "train" : "pin"), name);
      button.addEventListener("click", () => pick({ point: place.point, name: place.pickedName ?? place.name }));
      list.append(button);
    }
    if (focused >= 0) {
      list.querySelectorAll("button")[focused]?.focus();
    }
  }

  function search(immediate = false): void {
    window.clearTimeout(timer);
    latest += 1;
    searching = false;
    list.replaceChildren();
    note.textContent = "";
    const query = input.value.trim().toLowerCase();
    waitingForMap = !picker.hidden && query.length >= 2 && (!map.loaded() || map.isMoving());
    if (picker.hidden || query.length < 2 || map.isMoving()) return;
    if (immediate) {
      void showMatches(query);
    } else {
      timer = window.setTimeout(() => void showMatches(query), 120);
    }
  }

  input.addEventListener("input", () => {
    pickFirst = false;
    search();
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.isComposing && input.value.trim() !== "") {
      event.preventDefault();
      const first = list.querySelector("button");
      if (first && !searching) {
        first.click();
        return;
      }
      // Kept through a pan or a load, until the results are in.
      pickFirst = true;
      if (!searching) search(true);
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
    pickFirst = false;
    search();
    if (open) {
      void loadStations();
      const focus = window.matchMedia("(pointer: coarse)").matches ? map.getCanvas() : input;
      focus.focus({ preventScroll: true });
    }
  };
}
