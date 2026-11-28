import { createMap } from "./map";
import { addSunPanel } from "./sunPanel";
import "./style.css";

const mapElement = document.getElementById("map");
if (mapElement === null) {
  throw new Error("missing #map element");
}
const map = createMap(mapElement);
addSunPanel(map, document.body);
