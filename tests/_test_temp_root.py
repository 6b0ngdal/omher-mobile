"""Private temporary directories owned by the test that creates them."""

from __future__ import annotations

from tempfile import TemporaryDirectory


def make_test_tempdir(prefix: str) -> TemporaryDirectory[str]:
    """The owner cleans up its own directory. Never sweep a shared temp tree by age."""
    return TemporaryDirectory(prefix=prefix)
