"""Tests of the record of what built a layer: `uv run python -m unittest build_record_test`."""

import tempfile
import unittest
from pathlib import Path

from build_record import commit, git


class CommitTest(unittest.TestCase):
    def test_scripts_that_arent_committed_are_marked(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            repo = Path(directory)
            script = repo / "pipeline" / "build.py"
            script.parent.mkdir()
            script.write_text("1\n")
            git(repo, "init", "--quiet")
            git(repo, "add", ".")
            identity = ("-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null")
            git(repo, *identity, "commit", "--quiet", "--message", "Test")
            head = git(repo, "rev-parse", "HEAD")
            self.assertEqual(commit(repo), head)
            # Not something the build doesn't read.
            (repo / "notes.md").write_text("notes\n")
            self.assertEqual(commit(repo), head)
            new = script.with_name("new.py")
            new.write_text("1\n")
            self.assertEqual(commit(repo), f"{head}+changes")
            new.unlink()
            script.write_text("2\n")
            self.assertEqual(commit(repo), f"{head}+changes")


if __name__ == "__main__":
    unittest.main()
