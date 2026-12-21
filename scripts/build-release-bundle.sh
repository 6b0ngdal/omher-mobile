#!/bin/sh
# Builds a standalone Linux x86_64 release bundle for Bongdal Pocket so users can install
# remote web mode without Rust, Node dev dependencies, or a source checkout.
#
# Usage:
#   sh scripts/build-release-bundle.sh [--skip-build] [output_dir]
set -eu

SKIP_BUILD=0
OUT_DIR=""

while [ $# -gt 0 ]; do
  [ -z "$OUT_DIR" ] || { echo "expected one output directory" >&2; exit 2; }
  case "$1" in
    --skip-build)
      SKIP_BUILD=1
      shift
      ;;
    -h|--help)
      echo "Usage: sh scripts/build-release-bundle.sh [--skip-build] [output_dir]" >&2
      exit 0
      ;;
    --)
      shift
      if [ $# -gt 0 ]; then
        OUT_DIR=$1
        shift
      fi
      ;;
    -*)
      echo "unknown option: $1" >&2
      exit 2
      ;;
    *)
      OUT_DIR=$1
      shift
      ;;
  esac
done

HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
ROOT=$(cd "$HERE/.." && pwd -P)
OUT_DIR=${OUT_DIR:-"$ROOT/release-dist"}
[ "$(uname -s)-$(uname -m)" = Linux-x86_64 ] || { echo "requires Linux x86_64" >&2; exit 2; }
mkdir -p -- "$OUT_DIR"
OUT_DIR=$(CDPATH= cd -- "$OUT_DIR" && pwd -P)
case "$OUT_DIR/" in
  "$ROOT/dist/"*|"$ROOT/public/"*) echo "keep the release outside the frontend tree" >&2; exit 2 ;;
esac
cd "$ROOT"
VERSION=$(node - <<'NODE'
const fs = require("node:fs");
const {version} = require("./package.json");
const config = require("./src-tauri/tauri.conf.json");
const rust = fs.readFileSync("src-tauri/Cargo.toml", "utf8").match(/^version *= *"([^"]+)"/m)?.[1];
const changelog = fs.readFileSync("CHANGELOG.md", "utf8");
const escaped = typeof version === "string" ? version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : "";
const hasChangelog = Boolean(escaped) && new RegExp(`^## \\[${escaped}\\](?:\\s|$)`, "m").test(changelog);
if (require("./package.json").name !== "bongdal-pocket" ||
    typeof version !== "string" || !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version) ||
    version !== config.version || version !== rust || !hasChangelog ||
    config.productName !== "bongdal-pocket" || (config.mainBinaryName ?? config.productName) !== "bongdal-pocket") {
  console.error("inconsistent product name, version, or changelog entry");
  process.exit(2);
}
console.log(version);
NODE
)
PRODUCT_NAME=bongdal-pocket
BUNDLE_NAME="bongdal-pocket-${VERSION}-linux-x86_64"
ARCHIVE="$BUNDLE_NAME.tar.gz"
for file in "$OUT_DIR/$ARCHIVE" "$OUT_DIR/SHA256SUMS.txt"; do
  if [ -e "$file" ] || [ -L "$file" ]; then echo "refusing to overwrite $file" >&2; exit 2; fi
done
STAGE=$(mktemp -d "$OUT_DIR/.omher-bundle-XXXXXXXX")
trap 'rm -rf -- "$STAGE"' EXIT
trap 'exit 1' HUP INT TERM
BIN="$ROOT/src-tauri/target/release/bongdal-pocket"
if [ "$SKIP_BUILD" -eq 0 ]; then
  export PATH="$HOME/.cargo/bin:$PATH"
  export COREPACK_ENABLE_NETWORK=0
  export CARGO_NET_OFFLINE="${CARGO_NET_OFFLINE:-true}"
  CARGO_PREFIX="${CARGO_HOME:-$HOME/.cargo}"
  RUSTUP_PREFIX="${RUSTUP_HOME:-$HOME/.rustup}"
  export CARGO_ENCODED_RUSTFLAGS=$(node - "$ROOT" "$CARGO_PREFIX" "$RUSTUP_PREFIX" "$HOME" <<'NODE'
const [rootDir, cargoHome, rustupHome, homeDir] = process.argv.slice(2);
const sep = "\x1f";
const existing = process.env.CARGO_ENCODED_RUSTFLAGS
  ? process.env.CARGO_ENCODED_RUSTFLAGS.split(sep).filter(Boolean)
  : (process.env.RUSTFLAGS ? process.env.RUSTFLAGS.trim().split(/\s+/).filter(Boolean) : []);
const remaps = [
  `--remap-path-prefix=${rootDir}=/src`,
  `--remap-path-prefix=${cargoHome}=/cargo`,
  `--remap-path-prefix=${rustupHome}=/rustup`,
  `--remap-path-prefix=${homeDir}=/build-home`,
];
process.stdout.write([...existing, ...remaps].join(sep));
NODE
)
  unset RUSTFLAGS
  # Match package.json's build without allowing an implicit dependency install.
  node node_modules/typescript/bin/tsc -b
  node node_modules/vite/bin/vite.js build
  cargo build --locked --offline --release --manifest-path src-tauri/Cargo.toml --features tauri/custom-protocol \
    --target-dir "$ROOT/src-tauri/target" --message-format=json-render-diagnostics > "$STAGE/build.jsonl"
fi

node - "$BIN" "$SKIP_BUILD" "$STAGE/build.jsonl" "$ROOT" "${CARGO_HOME:-$HOME/.cargo}" "${RUSTUP_HOME:-$HOME/.rustup}" <<'NODE'
const fs = require("node:fs");
const [bin, skip, log, rootDir, cargoHome, rustupHome] = process.argv.slice(2);
function fail(message) { console.error(message); process.exit(2); }
if (skip === "0") {
  const built = fs.readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line))
    .filter(row => row.reason === "compiler-artifact" && row.target?.kind.includes("bin") && row.target.name === "bongdal-pocket");
  if (built.length !== 1 || built[0].executable !== bin) fail("unexpected cargo output path");
}
const program = fs.lstatSync(bin);
if (!program.isFile() || !(program.mode & 0o111) || fs.realpathSync(bin) !== bin) fail("unsafe release binary");
const binBytes = fs.readFileSync(bin);
if (binBytes.length < 20 || binBytes.readUInt32BE(0) !== 0x7f454c46 || binBytes[4] !== 2 || binBytes[5] !== 1 ||
    ![2, 3].includes(binBytes.readUInt16LE(16)) || binBytes.readUInt16LE(18) !== 62) fail("expected an x86_64 ELF executable");
for (const leak of [rootDir, cargoHome, rustupHome].filter(p => p && p.length > 1)) {
  if (binBytes.includes(Buffer.from(leak, "utf8"))) fail("release binary leaks host build path: " + leak);
}
function check(file) {
  const s = fs.lstatSync(file);
  if (s.isDirectory()) {
    for (const name of fs.readdirSync(file)) {
      if (name.startsWith(".") || /^(?:node_modules|__tests__|test-results)$|\.map$|\.ko\.md$/.test(name)) fail("private build input");
      check(file + "/" + name);
    }
  } else if (!s.isFile() || s.mtimeMs > program.mtimeMs) {
    fail("unsafe frontend input or binary older than " + file);
  }
}
check("dist");
const notices = JSON.parse(fs.readFileSync("dist/third-party-licenses.json", "utf8"));
if (!Array.isArray(notices) || notices.length === 0) fail("invalid frontend license inventory");
for (const entry of notices) {
  if (!entry || typeof entry.name !== "string" || !entry.name.trim() ||
      typeof entry.version !== "string" || !entry.version.trim() ||
      typeof entry.identifier !== "string" || !entry.identifier.trim() ||
      typeof entry.text !== "string" || !entry.text.trim()) {
    fail("incomplete frontend license entry for " + (entry?.name || "<unknown>"));
  }
}
for (const name of ["katex", "react", "react-dom", "@xterm/xterm", "three"]) {
  const entries = notices.filter(n => n?.name === name);
  if (!entries.length) {
    fail("missing frontend license for " + name);
  }
}
for (const name of ["dist/index.html", "dist/remote-host.html"]) if (!fs.statSync(name).isFile()) fail("missing " + name);
NODE

BDIR="$STAGE/$BUNDLE_NAME"
node --input-type=module - "$BDIR" <<'NODE'
import { stageSupport } from "./scripts/first-run/package.mjs";
stageSupport(process.cwd(), process.argv[2]);
NODE

install -d -m 0755 \
  "$BDIR/bin" \
  "$BDIR/lib/omher/bridge" \
  "$BDIR/remote/pwa"

install -m 0755 "$BIN" "$BDIR/bin/bongdal-pocket"
install -m 0644 "$ROOT/bridge/omher_bridge.py" "$BDIR/lib/omher/bridge/omher_bridge.py"
if [ "$PRODUCT_NAME" != "omher" ]; then
  install -d -m 0755 "$BDIR/lib/$PRODUCT_NAME/bridge"
  install -m 0644 "$ROOT/bridge/omher_bridge.py" "$BDIR/lib/$PRODUCT_NAME/bridge/omher_bridge.py"
fi

cp -r "$ROOT/dist" "$BDIR/dist"

install -m 0755 "$ROOT/remote/install-service.sh" "$BDIR/remote/install-service.sh"
for f in server.mjs relay.mjs access.mjs push.mjs wire.js phone.js; do
  install -m 0644 "$ROOT/remote/$f" "$BDIR/remote/$f"
done
for f in manifest.webmanifest sw.js icon-192.png icon-512.png icon-maskable-512.png apple-touch-icon.png; do
  install -m 0644 "$ROOT/remote/pwa/$f" "$BDIR/remote/pwa/$f"
done

node -e '
const fs = require("fs");
const [version, productName, outPath] = process.argv.slice(1);
fs.writeFileSync(outPath, JSON.stringify({ name: "bongdal-pocket", productName, private: true, version }, null, 2) + "\n");
' "$VERSION" "$PRODUCT_NAME" "$BDIR/package.json"
chmod 0644 "$BDIR/package.json"

# Keep archive permissions independent of the builder's umask. Only the
# binary, service installer and POSIX starter need executable permission.
find "$BDIR" -type d -exec chmod 0755 {} +
find "$BDIR/dist" -type f -exec chmod 0644 {} +
node --input-type=module - "$BDIR" <<'NODE'
import { verifyTree } from "./scripts/first-run/package.mjs";
verifyTree(process.cwd(), process.argv[2]);
NODE

(
  cd "$STAGE"
  tar --owner=0 --group=0 --numeric-owner -czf "$ARCHIVE" "$BUNDLE_NAME"
  sha256sum "$ARCHIVE" > SHA256SUMS.txt
  sha256sum -c SHA256SUMS.txt >/dev/null
  if tar -tzf "$ARCHIVE" | grep -Eq '(^|/)\.git(/|$)|(^|/)\.github(/|$)|\.map$|\.ko\.md$'; then
    echo "forbidden metadata or translated doc in archive" >&2
    exit 2
  fi
)
# Link complete files only. A competing build cannot overwrite this one's result.
ln -T "$STAGE/$ARCHIVE" "$OUT_DIR/$ARCHIVE"
ln -T "$STAGE/SHA256SUMS.txt" "$OUT_DIR/SHA256SUMS.txt"
echo "Built $OUT_DIR/$ARCHIVE"
cat "$OUT_DIR/SHA256SUMS.txt"
