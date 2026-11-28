const mapElement = document.getElementById("map");
if (mapElement === null) {
  throw new Error("missing #map element");
}
mapElement.textContent = "sunlight";
