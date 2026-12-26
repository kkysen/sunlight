"""Turn Philadelphia's 2025 elevation model into the per-tile rasters that `terrain_build.py` reads.

The city's LiDAR elevation model (3 ft pixels, feet above NAVD88, EPSG:2272) comes as one zipped GeoTIFF per 2,640 ft square.
For every zoom-15 tile in the given manifests, writes what `terrain_download.py` fetches for New York:
`<out_dir>/15/<x>/<y>.bsq`, meters in EPSG:3857, `OVERSAMPLE` times finer than the tile's cells
and grown by half a cell on each side, then the mask of known pixels. See `PHILLY.md`.
"""

import argparse
import json
import zipfile
from pathlib import Path

import numpy as np
import numpy.typing as npt
import rasterio
import shapely
from pyproj import Transformer
from rasterio.transform import from_bounds
from rasterio.warp import Resampling, reproject

import terrain_download as td
import terrainformat as tef

FEET = 1200 / 3937
EPSG = 2272


class Mosaic:
    """The elevation model's squares, read as they're needed."""

    def __init__(self, dem_dir: Path) -> None:
        self.paths: list[str] = []
        boxes = []
        for path in sorted(dem_dir.glob("*.zip")):
            with zipfile.ZipFile(path) as archive:
                [name] = [n for n in archive.namelist() if n.endswith(".tif")]
            url = f"/vsizip/{path.resolve()}/{name}"
            with rasterio.open(url) as source:
                if source.crs.to_epsg() != EPSG:
                    raise ValueError(f"{path}: expected EPSG:{EPSG}, got {source.crs}")
                self.res: float = source.res[0]
                boxes.append(shapely.box(*source.bounds))
            self.paths.append(url)
        self.tree = shapely.STRtree(boxes)

    def read(self, west: float, south: float, east: float, north: float) -> tuple[npt.NDArray[np.float32], rasterio.Affine]:
        """The pixels in a box, in feet, `NaN` where unknown, and their transform."""
        # The squares share one grid.
        west, south = (np.floor(v / self.res) * self.res for v in (west, south))
        east, north = (np.ceil(v / self.res) * self.res for v in (east, north))
        width, height = round((east - west) / self.res), round((north - south) / self.res)
        out = np.full((height, width), np.nan, np.float32)
        for i in sorted(self.tree.query(shapely.box(west, south, east, north)).tolist()):
            with rasterio.open(self.paths[i]) as source:
                values = source.read(1)
                left, top = source.bounds.left, source.bounds.top
                values = np.where((values == source.nodata) | ~np.isfinite(values), np.nan, values)
            col, row = round((left - west) / self.res), round((north - top) / self.res)
            r0, c0 = max(row, 0), max(col, 0)
            r1, c1 = min(row + values.shape[0], height), min(col + values.shape[1], width)
            if r1 <= r0 or c1 <= c0:
                continue
            part = values[r0 - row : r1 - row, c0 - col : c1 - col]
            into = out[r0:r1, c0:c1]
            into[:] = np.where(np.isnan(part), into, part)
        return out, rasterio.Affine(self.res, 0, west, 0, -self.res, north)


def tile_raster(mosaic: Mosaic, to_feet: Transformer, tx: int, ty: int) -> bytes:
    side = td.raster_side(td.OVERSAMPLE)
    bounds = tef.tile_bounds_3857(tx, ty, pad_units=tef.CELL_UNITS / 2)
    west, south, east, north = to_feet.transform_bounds(*bounds)
    # Pixels around the edge, to interpolate from.
    pad = 4 * mosaic.res
    source, transform = mosaic.read(west - pad, south - pad, east + pad, north + pad)
    out = np.full((side, side), np.nan, np.float32)
    reproject(
        source,
        out,
        src_transform=transform,
        src_crs=f"EPSG:{EPSG}",
        src_nodata=np.nan,
        dst_transform=from_bounds(*bounds, side, side),
        dst_crs="EPSG:3857",
        dst_nodata=np.nan,
        resampling=Resampling.bilinear,
    )
    valid = np.isfinite(out)
    meters = np.where(valid, out * FEET, 0).astype("<f4")
    data = meters.tobytes() + np.packbits(valid.reshape(-1)).tobytes()
    if len(data) != td.response_bytes(side):
        raise AssertionError(f"{len(data)} bytes, expected {td.response_bytes(side)}")
    return data


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dem_dir", type=Path, help="the elevation model's zipped squares")
    parser.add_argument("out_dir", type=Path)
    parser.add_argument("manifests", type=Path, nargs="+", help="`manifest.json` files whose tiles to write")
    args = parser.parse_args()
    mosaic = Mosaic(args.dem_dir)
    to_feet = Transformer.from_crs(3857, EPSG, always_xy=True)
    tiles = td.tiles_in(args.manifests)
    for done, (tx, ty) in enumerate(tiles, 1):
        path = td.raster_path(args.out_dir, tx, ty)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(tile_raster(mosaic, to_feet, tx, ty))
        if done % 100 == 0 or done == len(tiles):
            print(f"{done}/{len(tiles)}", flush=True)
    (args.out_dir / "tiles.json").write_text(json.dumps({"oversample": td.OVERSAMPLE, "tiles": tiles}) + "\n")


if __name__ == "__main__":
    main()
