"""When a layer was built, and by which commit's scripts, for its `source`, so that it can be traced and built again."""

import subprocess
from datetime import UTC, datetime
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
# What a build reads from the repo.
SCRIPTS = ("pipeline", "src/streetWords.json")


def git(repo: Path, *args: str) -> str:
    return subprocess.run(("git", "-C", str(repo), *args), check=True, capture_output=True, text=True).stdout.strip()


def commit(repo: Path = REPO) -> str:
    """The commit checked out, with `+changes` if the scripts have any that aren't in it."""
    changes = git(repo, "status", "--porcelain", "--", *SCRIPTS)
    return git(repo, "rev-parse", "HEAD") + ("+changes" if changes else "")


def build_record() -> dict[str, str]:
    return {"built": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"), "commit": commit()}
