"""Python 3.11+: run from checkout root. No network or compilation required."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tarfile
import tomllib

TARGET = "x86_64-unknown-linux-gnu"
MARK = "## Linux host dependency notices"
CACHE = Path(os.environ.get("CARGO_HOME", Path.home() / ".cargo")) / "registry/cache"

# These crates omit the repository-level LICENSE from the published archive.
UPSTREAM = {
    "alloc-stdlib-0.3.0": ("dropbox/rust-alloc-no-stdlib", "0a81fd6928ea3b33c8cd484aa4575d50ffb98012",
                           "c0c56f26d9c051cac4d200c34c84e7ae9aaa853e01a982a1df08b09931e518ae"),
    "dlopen2-0.8.2": ("OpenByteDev/dlopen2", "cc80e4a0a90d499b677fdf7743699b4b3a43a989",
                     "39fa265207450e77c62e90c5594a06c085b655d8374c7ced4bf7894b6bd95dd2"),
}


def graph(edges):
    out = subprocess.check_output([
        "cargo", "tree", "--locked", "--offline", "--target", TARGET,
        "--features", "tauri/custom-protocol", "--manifest-path", "src-tauri/Cargo.toml",
        "--prefix", "none", "--format", "{p}", "--edges", edges,
    ], text=True)
    return {(line.split()[0], line.split()[1].removeprefix("v")) for line in out.splitlines()}


def collect(pkg):
    stem = f"{pkg['name']}-{pkg['version']}"
    archives = sorted(CACHE.glob(f"*/{stem}.crate"))
    if not archives:
        return None, {}
    archive = archives[0]
    if hashlib.sha256(archive.read_bytes()).hexdigest() != pkg["checksum"]:
        raise ValueError(f"Lock checksum mismatch: {stem}")
    texts = {}
    with tarfile.open(archive, "r:gz") as tar:
        meta = tomllib.loads(tar.extractfile(f"{stem}/Cargo.toml").read().decode())["package"]
        for member in tar:
            path = Path(member.name).relative_to(stem)
            if member.isfile() and (re.match(r"^(licen[cs]e|notice|copyright|copying|unlicense)([._-]|$)", path.name, re.I)
                                    or str(path) == meta.get("license-file")):
                raw = tar.extractfile(member).read().decode()
                text = "\n".join(line.rstrip() for line in raw.splitlines()).strip()
                if text:
                    texts[str(path)] = text
        if not texts and stem in UPSTREAM:
            repo, revision, digest = UPSTREAM[stem]
            vcs = json.load(tar.extractfile(f"{stem}/.cargo_vcs_info.json"))
            raw = Path(__file__).with_name(f"{stem}.LICENSE").read_bytes()
            if (vcs["git"]["sha1"] != revision or vcs["path_in_vcs"] != pkg["name"]
                    or hashlib.sha256(raw).hexdigest() != digest):
                raise ValueError(f"Upstream license mismatch: {stem}")
            texts[f"https://github.com/{repo}/blob/{revision}/LICENSE"] = raw.decode().strip()
    return meta.get("license"), texts


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--inventory", type=Path, required=True)
    parser.add_argument("--write", action="store_true", help="replace the final generated appendix")
    args = parser.parse_args()
    runtime = graph("normal,no-proc-macro")
    built = graph("normal,build")
    rows, blocks, gaps = [], {}, []
    packages = tomllib.loads(Path("src-tauri/Cargo.lock").read_text())["package"]
    for pkg in packages:
        key = pkg["name"], pkg["version"]
        scope = "runtime" if key in runtime else "build" if key in built else "other"
        row = dict(name=key[0], version=key[1], scope=scope)
        rows.append(row)
        if "source" not in pkg:
            if key[0] != "bongdal-pocket":
                raise ValueError(key)
            row["scope"] = "project"
            continue
        license_id, files = collect(pkg)
        # sys/ is part of the same upstream checkout, not a similarly named crate.
        if key == ("libappindicator-sys", "0.9.0") and not files:
            parent = next(p for p in packages if (p["name"], p["version"]) == ("libappindicator", key[1]))
            root_id, root_files = collect(parent)
            if root_files and root_id == license_id:
                for name, folder in [("libappindicator", ""), (key[0], "sys")]:
                    stem = f"{name}-{key[1]}"
                    with tarfile.open(next(CACHE.glob(f"*/{stem}.crate"))) as archive:
                        vcs = json.load(archive.extractfile(f"{stem}/.cargo_vcs_info.json"))
                    if vcs["path_in_vcs"] != folder or vcs["git"]["sha1"] != "eafd1e3682a1247f595410266091e9684021cb6f":
                        raise ValueError(stem)
                files = {f"libappindicator {key[1]} root/{p}": t for p, t in root_files.items()}
        row.update(license=license_id, checksum=pkg["checksum"], files={})
        for path, text in sorted(files.items()):
            digest = hashlib.sha256(text.encode()).hexdigest()
            row["files"][path] = digest
            if scope == "runtime":
                blocks.setdefault(text, []).append(f"{key[0]} {key[1]} — {path}")
        if not files:
            row["gap"] = "no notice file" if license_id else "archive unavailable"
            if scope == "runtime":
                gaps.append(f"{key[0]} {key[1]} ({license_id or 'unknown'})")
    if not runtime <= built <= {(p["name"], p["version"]) for p in packages}:
        raise ValueError("Graph not covered by lock")
    args.inventory.write_text(json.dumps(rows, indent=2) + "\n")
    parts = [MARK, "Generated by `scripts/licenses/rust.py` for Linux x86_64 with `tauri/custom-protocol`. "
             "The normal dependency graph excludes build-only tools and procedural macros. "
             "Identical texts appear once with all corresponding package versions and file names."]
    if gaps:
        parts.append("**Redistribution on hold.** Missing upstream notices: " + ", ".join(gaps) + ".")
    for text, labels in blocks.items():
        fence = "`" * max(3, max(map(len, re.findall(r"`+", text)), default=0) + 1)
        parts.append("\n".join(f"- `{label}`" for label in labels) + f"\n\n{fence}\n{text}\n{fence}")
    doc = Path("THIRD_PARTY_NOTICES.md")
    old = doc.read_text()
    new = old.partition(MARK)[0].rstrip() + "\n\n" + "\n\n".join(parts) + "\n"
    if args.write:
        doc.write_text(new)
    elif old != new:
        raise SystemExit("Stale appendix; regenerate with --write")
    print(len(rows), "lock entries;", len(blocks), "distinct texts; missing:", gaps)


if __name__ == "__main__":
    main()
