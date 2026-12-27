"""Download a city's bare-earth DEM, resampled to each zoom-15 tile, from an ImageServer.

Sources, both in meters above NAVD88:

- New York: `NYC_TopoBathymetric_2017_1_meter` on `elevation.its.ny.gov`,
  the 2017 topobathymetric LiDAR's (1 ft pixels).
- Washington, DC: `Hydro_Enforced_DTM_2024` on `imagery.dcgis.dc.gov`, the 2024 LiDAR's (1 m pixels).

`exportImage` returns each tile's raster in EPSG:3857,
`OVERSAMPLE` times finer than the tile's cells and grown by half a cell on each side,
so `terrain_build.py` can average it into cell-sized boxes centered on the samples (`TERRAIN.md`).

The tiles are every zoom-15 tile in the given manifests (buildings, trees, and walking graph).
Each lands at `<out_dir>/15/<x>/<y>.bsq`, `format=bsq`'s raw response:
little-endian F32 rows from the north, then a 1-bit valid mask, most significant bit first.
A tile already downloaded is skipped, so a rerun resumes.
"""

import argparse
import http.client
import json
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import terrainformat as tef
import tileformat as tf

URLS = {
    "nyc": "https://elevation.its.ny.gov/arcgis/rest/services/NYC_TopoBathymetric_2017_1_meter/ImageServer/exportImage",
    "dc": "https://imagery.dcgis.dc.gov/dcgis/rest/services/Lidar/Hydro_Enforced_DTM_2024/ImageServer/exportImage",
}
OVERSAMPLE = 4
# At most this many requests at once, to be polite to the servers.
WORKERS = 4
TIMEOUT_S = 120
ATTEMPTS = 5


def raster_side(oversample: int) -> int:
    """Pixels per side of a tile's raster: `SAMPLES` boxes of `oversample` pixels."""
    return tef.SAMPLES * oversample


def response_bytes(side: int) -> int:
    """A `bsq` response's exact length: F32 values, then the mask's bits padded to a byte."""
    return side * side * 4 + (side * side + 7) // 8


def raster_path(out_dir: Path, tx: int, ty: int) -> Path:
    return out_dir / str(tf.TILE_ZOOM) / str(tx) / f"{ty}.bsq"


def fetch_raster(tx: int, ty: int, oversample: int, interpolation: str = "RSP_BilinearInterpolation", city: str = "nyc") -> bytes:
    """Fetch one tile's raster, retrying on network errors and malformed responses."""
    side = raster_side(oversample)
    # Grown by half a cell, so the first and last boxes are centered on the tile's edges.
    bbox = tef.tile_bounds_3857(tx, ty, pad_units=tef.CELL_UNITS / 2)
    params = {
        "bbox": ",".join(repr(v) for v in bbox),
        "bboxSR": "3857",
        "imageSR": "3857",
        "size": f"{side},{side}",
        "format": "bsq",
        "pixelType": "F32",
        "interpolation": interpolation,
        "f": "image",
    }
    # DC's server refuses Python's default name.
    request = urllib.request.Request(URLS[city] + "?" + urllib.parse.urlencode(params), headers={"User-Agent": "terrain-map-build/1.0"})
    expected = response_bytes(side)
    for attempt in range(ATTEMPTS):
        try:
            with urllib.request.urlopen(request, timeout=TIMEOUT_S) as response:
                data: bytes = response.read()
            if len(data) == expected:
                return data
            # The server reports errors as a short JSON body with status 200.
            print(f"{tx}/{ty}: {len(data)} bytes, not {expected}: {data[:200]!r}", flush=True)
        except (OSError, http.client.HTTPException) as error:
            print(f"{tx}/{ty}: attempt {attempt + 1} failed: {error}", flush=True)
        time.sleep(5 * (attempt + 1))
    raise RuntimeError(f"failed to fetch tile {tx}/{ty}")


def tiles_in(manifests: list[Path]) -> list[tuple[int, int]]:
    tiles: set[tuple[int, int]] = set()
    for path in manifests:
        manifest = json.loads(path.read_text())
        if manifest["tileZoom"] != tf.TILE_ZOOM:
            raise ValueError(f"{path} is not zoom {tf.TILE_ZOOM}")
        tiles |= {(t["x"], t["y"]) for t in manifest["tiles"]}
    return sorted(tiles)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("out_dir", type=Path, help="directory for `15/<x>/<y>.bsq` rasters")
    parser.add_argument("manifests", type=Path, nargs="+", help="`manifest.json` files whose tiles to fetch")
    parser.add_argument("--city", choices=sorted(URLS), default="nyc", help="default nyc")
    args = parser.parse_args()

    tiles = tiles_in(args.manifests)
    todo = [t for t in tiles if not raster_path(args.out_dir, *t).exists()]
    print(f"{len(tiles)} tiles, {len(tiles) - len(todo)} already downloaded", flush=True)
    started = time.monotonic()

    def download(tile: tuple[int, int]) -> None:
        path = raster_path(args.out_dir, *tile)
        data = fetch_raster(*tile, OVERSAMPLE, city=args.city)
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".part")
        tmp.write_bytes(data)
        tmp.rename(path)

    with ThreadPoolExecutor(WORKERS) as pool:
        for done, _ in enumerate(pool.map(download, todo), 1):
            if done % 50 == 0 or done == len(todo):
                print(f"{done}/{len(todo)} in {time.monotonic() - started:.0f} s", flush=True)
    (args.out_dir / "tiles.json").write_text(json.dumps({"oversample": OVERSAMPLE, "tiles": tiles}) + "\n")


if __name__ == "__main__":
    main()
