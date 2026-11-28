import { createMap } from "./map";
import "./style.css";

const mapElement = document.getElementById("map");
if (mapElement === null) {
  throw new Error("missing #map element");
}
createMap(mapElement);
