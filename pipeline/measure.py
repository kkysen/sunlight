"""Report the size of the built tiles, raw and gzip-compressed.

Gzip uses level 6, the usual default for servers that compress on the fly.
"""

import argparse
import gzip
import json
import statistics
from pathlib import Path


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("out_dir", type=Path)
    args = parser.parse_args()

    files = sorted(p for p in args.out_dir.rglob("*") if p.is_file())
    tiles = [p for p in files if p.suffix == ".bin"]
    raw = {p: p.stat().st_size for p in files}
    gz = {p: len(gzip.compress(p.read_bytes(), compresslevel=6)) for p in files}

    def summary(sizes: dict[Path, int]) -> dict[str, int]:
        t = [sizes[p] for p in tiles]
        return {
            "total_all_files": sum(sizes.values()),
            "total_tiles": sum(t),
            "largest_tile": max(t),
            "median_tile": int(statistics.median(t)),
            "smallest_tile": min(t),
        }

    largest = max(tiles, key=lambda p: raw[p])
    manifest = args.out_dir / "manifest.json"
    report = {
        "files": len(files),
        "tiles": len(tiles),
        "largest_tile_path": str(largest.relative_to(args.out_dir)),
        "manifest_bytes": {"raw": raw[manifest], "gzip": gz[manifest]},
        "raw": summary(raw),
        "gzip": summary(gz),
    }
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
