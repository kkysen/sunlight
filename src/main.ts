import { registerSW } from "virtual:pwa-register";
import { createMap } from "./map";
import { addSunPanel } from "./sunPanel";
import "./style.css";

const mapElement = document.getElementById("map");
if (mapElement === null) {
  throw new Error("missing #map element");
}
const map = createMap(mapElement);
addSunPanel(map, document.body);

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
