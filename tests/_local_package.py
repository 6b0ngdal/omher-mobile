from __future__ import annotations

import atexit
import os
import sys
import unittest
from pathlib import Path
from types import ModuleType

from _test_temp_root import make_test_tempdir

# The oh-my-hermes checkout (its repo root, its `src` folder, or an installed `omh` package folder) whose `omh` the
# boundary suite reads. Set, it wins over any `omh` already on the path; unset, `omh` comes from PYTHONPATH or the
# environment, and the suite's omh-dependent tests skip with this name in their reason when there is none.
OMH_SRC_ENV = "OMHER_OMH_SRC"


def omh_import_dir(given: Path) -> Path:
    """The folder to put on sys.path so that `import omh` finds the omh under *given*. Raises on any other folder."""
    given = given.expanduser().resolve()
    for candidate in (given / "src", given):
        if (candidate / "omh" / "__init__.py").is_file():
            return candidate
    if given.name == "omh" and (given / "__init__.py").is_file():
        return given.parent
    raise RuntimeError(f"{OMH_SRC_ENV}={given} holds no omh package (looked for src/omh, omh and the folder itself)")


def _put_omh_checkout_first() -> None:
    given = os.environ.get(OMH_SRC_ENV, "").strip()
    if given:
        sys.path.insert(0, str(omh_import_dir(Path(given))))


_put_omh_checkout_first()


def _redirect_home_env_to_temp_root() -> None:
    """Point OMH/Hermes home defaults at a temp root for the whole test process."""
    holder = make_test_tempdir(prefix="omh-test-home-")
    atexit.register(holder.cleanup)
    root = Path(holder.name)
    os.environ["HOME"] = os.environ["USERPROFILE"] = str(root)
    os.environ["XDG_CONFIG_HOME"] = str(root / ".config")
    os.environ["XDG_CACHE_HOME"] = str(root / ".cache")
    os.environ["XDG_DATA_HOME"] = str(root / ".local" / "share")
    os.environ["OMHER_HOME"] = str(root / "omher")
    os.environ["OMHER_USAGE_ONLINE"] = "0"
    os.environ["OMH_HOME"] = str(root / "omh")
    os.environ["HERMES_HOME"] = str(root / "hermes")
    os.environ["HERMES_KANBAN_HOME"] = ""
    os.environ["HERMES_KANBAN_BOARD"] = ""
    os.environ["OMH_TUI_UPDATE_CHECK"] = "0"
    os.environ["OMH_AGENT_SKILLS_HOME"] = str(root / "agent-skills-home")
    os.environ["OMH_OMHER_TERMINALS"] = str(root / "omher" / "terminals")


_redirect_home_env_to_temp_root()


def omh_part_dir(pkg_root: Path, name: str) -> Path:
    """OMH's `omh.<name>` folder (`plugin_bundle`, `install`, `maintenance`): inside the package of an installed omh
    (`<site-packages>/omh/<name>`), beside it in a source checkout (`src/omh` + `src/<name>`, mapped by pyproject's
    package-dir). Raises when neither holds it, so a test reading it fails rather than skips."""
    candidates = (pkg_root / name, pkg_root.parent / name)
    for candidate in candidates:
        if candidate.is_dir():
            return candidate
    raise FileNotFoundError(f"omh.{name} is in neither " + " nor ".join(str(c) for c in candidates))


def load_local_package() -> ModuleType:
    """The `omh` package. Only when it is absent and OMHER_OMH_SRC is unset does the calling test skip, saying how
    to point it at a checkout; a set OMHER_OMH_SRC that still gives no omh, or a broken omh, is an error."""
    try:
        import omh
    except ModuleNotFoundError as exc:
        if exc.name != "omh" or os.environ.get(OMH_SRC_ENV, "").strip():
            raise
        raise unittest.SkipTest(f"the oh-my-hermes `omh` package is not importable: set {OMH_SRC_ENV} to an"
                                " oh-my-hermes checkout (or put its src folder on PYTHONPATH)") from exc
    return omh
