import type { Map as MapLibreMap } from "maplibre-gl";
import { describeSun, sunPosition } from "./sun";

const UPDATE_INTERVAL_MS = 60_000;

/** Overlay showing the sun's position at the map center, refreshed every minute. */
export function addSunPanel(map: MapLibreMap, parent: HTMLElement): void {
  const panel = document.createElement("div");
  panel.className = "sun-panel";
  panel.setAttribute("role", "status");
  parent.appendChild(panel);

  const update = (): void => {
    const center = map.getCenter();
    panel.textContent = describeSun(sunPosition(new Date(), center.lat, center.lng));
  };

  update();
  map.on("moveend", update);
  window.setInterval(update, UPDATE_INTERVAL_MS);
}
