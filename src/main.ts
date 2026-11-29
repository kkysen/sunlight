import { registerSW } from "virtual:pwa-register";
import { cloudCover, describeClouds } from "./clouds";
import { formatDepartureLabel, getDepartureDate, getDepartureMs, onDepartureChange } from "./departure";
import { createMap } from "./map";
import { addRouting } from "./routeLayer";
import { addShadowLayer } from "./shadowLayer";
import { addShedLayer } from "./shedLayer";
import { sunPosition } from "./sun";
import { addSunPanel } from "./sunPanel";
import "./style.css";

const mapElement = document.getElementById("map");
if (mapElement === null) {
  throw new Error("missing #map element");
}
const { map, geolocate } = createMap(mapElement);
const panels = document.createElement("div");
panels.className = "panels";
document.body.append(panels);
const routing = addRouting(map, geolocate, panels);
const sunPanel = addSunPanel(panels);
const shadows = addShadowLayer(map, (note) => {
  sunPanel.setNote(note);
});
addShedLayer(map);

const SUN_UPDATE_INTERVAL_MS = 60_000;

/** The sun at the map center at the departure time (now, by default), in the panel and the shadows. */
function updateSun(): void {
  const center = map.getCenter();
  const sun = sunPosition(getDepartureDate(), center.lat, center.lng);
  const departure = getDepartureMs();
  sunPanel.show(sun, departure === null ? null : formatDepartureLabel(departure));
  const clouds = cloudCover(center.lat, center.lng, departure ?? Date.now(), () => {
    updateSun();
    // A route that finished before the forecast came gets its overcast note now.
    routing.refreshStatus();
  });
  sunPanel.setClouds(clouds === null ? null : describeClouds(clouds));
  // No shadow work in the background; catch up when the app comes back.
  if (document.visibilityState === "visible") {
    shadows.update(sun, getDepartureDate());
  }
}

updateSun();
map.on("moveend", updateSun);
onDepartureChange(updateSun);
window.setInterval(() => {
  // A fixed time never changes, so only "now" needs the minute tick.
  if (getDepartureMs() === null) {
    updateSun();
  }
}, SUN_UPDATE_INTERVAL_MS);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    updateSun();
  }
});

const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;

registerSW({
  immediate: true,
  onRegisteredSW(_swScriptUrl, registration) {
    if (registration === undefined) {
      return;
    }
    const checkForUpdate = (): void => {
      void registration.update();
    };
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        checkForUpdate();
      }
    });
    setInterval(checkForUpdate, UPDATE_CHECK_INTERVAL_MS);
  },
});
