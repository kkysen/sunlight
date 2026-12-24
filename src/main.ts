import "@fontsource-variable/dm-sans";
import { cloudCover } from "./clouds";
import { getDepartureDate, getDepartureMs, onDepartureChange } from "./departure";
import { rememberFirstView } from "./firstView";
import { createMap } from "./map";
import { addRouting } from "./routeLayer";
import { addShadowLayer } from "./shadowLayer";
import { addShedLayer } from "./shedLayer";
import { sunPosition } from "./sun";
import { addSunPanel } from "./sunPanel";
import { addIcons, element } from "./ui";
import { offerUpdates } from "./update";
import "./style.css";

addIcons();
rememberFirstView();
offerUpdates(document.body);
const map = createMap(element("map"));
const routing = addRouting(map);
const sunPanel = addSunPanel();
const shadows = addShadowLayer(map, sunPanel.setNote);
const showSheds = addShedLayer(map);
const shadowButton = element("shadows");
shadowButton.addEventListener("click", () => {
  const enabled = shadowButton.getAttribute("aria-pressed") !== "true";
  shadowButton.setAttribute("aria-pressed", String(enabled));
  shadows.setVisible(enabled);
  showSheds(enabled);
});

const SUN_UPDATE_INTERVAL_MS = 60_000;
let lastFrame = -Infinity;
let trailing: number | undefined;

/** Forecast completion doesn't change the shadows, and shouldn't ask for another mesh. */
function updateClouds(): void {
  const center = map.getCenter();
  sunPanel.setClouds(cloudCover(center.lat, center.lng, getDepartureMs() ?? Date.now(), () => {
    updateClouds();
    routing.refreshStatus();
  }));
}

/** Respond immediately to the scrubber, coalescing the expensive updates while it moves. */
function updateSun(scrubbing = false): void {
  const center = map.getCenter();
  const date = getDepartureDate();
  const sun = sunPosition(date, center.lat, center.lng);
  sunPanel.show(sun, date, center.lat, center.lng);
  updateClouds();
  window.clearTimeout(trailing);
  const remaining = 90 - (performance.now() - lastFrame);
  const draw = (): void => {
    lastFrame = performance.now();
    shadows.update(sun, date, scrubbing);
  };
  if (scrubbing && remaining > 0) {
    trailing = window.setTimeout(draw, Math.ceil(remaining));
  } else {
    draw();
  }
}

updateSun();
map.on("move", () => {
  // A long drag can outrun the padded mesh. Start the next one before the pointer comes up.
  if (!map.isZooming() && !map.isRotating() && performance.now() - lastFrame >= 125) {
    const center = map.getCenter();
    const date = getDepartureDate();
    lastFrame = performance.now();
    shadows.update(sunPosition(date, center.lat, center.lng), date);
  }
});
map.on("moveend", () => updateSun());
onDepartureChange(() => updateSun(true));

function refresh(): void {
  if (!document.hidden) {
    updateSun();
    routing.refreshTime();
  }
}
window.setInterval(() => {
  if (getDepartureMs() === null) {
    refresh();
  }
}, SUN_UPDATE_INTERVAL_MS);
document.addEventListener("visibilitychange", refresh);
