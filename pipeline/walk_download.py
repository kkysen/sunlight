"""Download Geofabrik's New York State OpenStreetMap extract, cached.

The extract (`new-york-latest.osm.pbf`, about 500 MB) is rebuilt by Geofabrik daily.
Next to it Geofabrik publishes `new-york-latest.osm.pbf.md5`
and `new-york/updates/state.txt`, whose `timestamp` is the OSM data's date.
A rerun first fetches the small `.md5` file
and skips the download when the cached extract's MD5 matches it
(the cached MD5 is kept in `<pbf>.md5`, so the 500 MB file isn't rehashed),
unless `--force` is given.
The download goes to a `.part` file, renamed only once its MD5 matches,
so an interrupted download never leaves a bad extract behind.
"""

import argparse
import hashlib
import json
import time
import urllib.request
from pathlib import Path

BASE = "https://download.geofabrik.de/north-america/us/new-york"
PBF_NAME = "new-york-latest.osm.pbf"
PBF_URL = f"{BASE}/{PBF_NAME}"
MD5_URL = f"{PBF_URL}.md5"
STATE_URL = f"{BASE}/updates/state.txt"


def fetch_text(url: str) -> str:
    for attempt in range(5):
        try:
            with urllib.request.urlopen(url, timeout=60) as response:
                return response.read().decode("utf-8")
        except OSError as error:
            print(f"retry {attempt + 1} after {error}", flush=True)
            time.sleep(5 * (attempt + 1))
    raise RuntimeError(f"failed to fetch {url}")


def osm_timestamp(state: str) -> str:
    for line in state.splitlines():
        if line.startswith("timestamp="):
            return line.removeprefix("timestamp=").replace("\\:", ":")
    raise ValueError("no timestamp in state.txt")


def download(url: str, dest: Path) -> tuple[str, str]:
    """Download to `dest`, returning its MD5 and the server's `Last-Modified`."""
    md5 = hashlib.md5()
    with urllib.request.urlopen(url, timeout=300) as response, dest.open("wb") as out:
        last_modified = response.headers.get("Last-Modified", "")
        total = int(response.headers.get("Content-Length", "0"))
        done = 0
        next_report = 0
        while chunk := response.read(1 << 20):
            out.write(chunk)
            md5.update(chunk)
            done += len(chunk)
            if done >= next_report:
                print(f"{done >> 20} / {total >> 20} MiB", flush=True)
                next_report += 50 << 20
    return md5.hexdigest(), last_modified


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cache_dir", type=Path, help="where the extract is kept between runs")
    parser.add_argument("--force", action="store_true", help="download even if the cache is current")
    args = parser.parse_args()
    args.cache_dir.mkdir(parents=True, exist_ok=True)

    pbf = args.cache_dir / PBF_NAME
    md5_file = args.cache_dir / f"{PBF_NAME}.md5"
    source_file = args.cache_dir / "source.json"
    remote_md5 = fetch_text(MD5_URL).split()[0]

    if not args.force and pbf.exists() and md5_file.exists() and md5_file.read_text().strip() == remote_md5:
        print(f"{pbf} is current (md5 {remote_md5}), skipping download")
        return

    # Read the state before the extract: if Geofabrik publishes a new extract mid-download,
    # the MD5 check below fails rather than recording the wrong date.
    timestamp = osm_timestamp(fetch_text(STATE_URL))
    part = pbf.with_suffix(".pbf.part")
    got_md5, last_modified = download(PBF_URL, part)
    if got_md5 != remote_md5:
        raise RuntimeError(f"md5 mismatch: got {got_md5}, expected {remote_md5}; rerun")
    part.replace(pbf)
    md5_file.write_text(got_md5 + "\n")
    source_file.write_text(
        json.dumps(
            {
                "url": PBF_URL,
                "md5": got_md5,
                "lastModified": last_modified,
                "osmTimestamp": timestamp,
                "downloaded": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            },
            indent=2,
        )
        + "\n"
    )
    print(f"downloaded {pbf} ({pbf.stat().st_size} bytes), OSM data as of {timestamp}")


if __name__ == "__main__":
    main()
