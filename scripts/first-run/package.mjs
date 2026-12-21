import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Explicit public inventory. Never ship a checkout of docs/, setup/ or remote/:
// they also contain development notes, tests and fixture adapters.
const under = (folder, names) => names.map(name => `${folder}/${name}`);
const support = [
  "LICENSE",
  ...["README", "INSTALL-AGENT", "SECURITY", "CHANGELOG", "THIRD_PARTY_NOTICES", "DESIGN",
    "docs/OMHER-BOUNDARY", "docs/omher-linux", "docs/omher/api", "docs/omher/harness-identification",
    "docs/host-support", "docs/start/README"].map(stem => `${stem}.md`),
  ...under("docs/images/start", ["jeju-en.svg", "mobile.svg", "paste.svg", "tool.svg"]),
  ...under("docs/start", ["index.html", "start.css", "story.js"]),
  ...under("setup", ["bootstrap.sh", "bootstrap.ps1", "entry.mjs", "run.mjs", "release.mjs", "inspect.mjs",
    "journey.mjs", "profiles.mjs", "connect/access.mjs", "connect/private.mjs", "connect/index.mjs",
    "hosts/contract.mjs", "hosts/linux.mjs", "hosts/macos.mjs", "hosts/windows.mjs",
    "package/linux.mjs", "package/macos/index.mjs", "package/windows/autostart.mjs",
    "package/windows/isolation.mjs", "package/windows/lifecycle.mjs", "package/windows/verify.mjs",
    "handoff/qr.mjs", "progress/terminal.mjs"]),
  ...["progress", "handoff"].flatMap(card =>
    under(`setup/${card}`, ["index.mjs", "local.mjs", "card.css", "card.html", "card.js"])),
];
const runtime = [
  ...under("remote", ["install-service.sh", "server.mjs", "relay.mjs", "access.mjs", "push.mjs", "wire.js", "phone.js"]),
  ...under("remote/pwa", ["manifest.webmanifest", "sw.js", "icon-192.png", "icon-512.png",
    "icon-maskable-512.png", "apple-touch-icon.png"]),
];
const executables = new Set(["bin/bongdal-pocket", "remote/install-service.sh", "setup/bootstrap.sh"]);
const mode = name => executables.has(name) ? 0o755 : 0o644;

function regular(path, cargoOutput = false) {
  const stat = fs.lstatSync(path);
  assert.ok(stat.isFile() && (cargoOutput || stat.nlink === 1) && stat.size > 0 && fs.realpathSync(path) === path,
    "expected nonempty, unlinked file");
  return fs.readFileSync(path);
}

function checkLinks(name, bytes) {
  const text = bytes.toString("utf8");
  const links = name.endsWith(".md") ? /\]\(([^)\s]+)\)/g : /(?:href|src)=["']([^"']+)["']|url\(["']?([^"')]+)/g;
  for (const [, ref, url] of text.matchAll(links)) {
    const path = (ref ?? url).split(/[?#]/)[0];
    if (!path || /^[a-z]+:/i.test(path)) continue;
    assert.ok(!path.startsWith("/") && support.includes(posix.join(posix.dirname(name), decodeURIComponent(path))),
      `unpackaged local reference in ${name}`);
  }
}

export function stageSupport(root, destination) {
  fs.mkdirSync(destination, { mode: 0o700 });
  for (const name of support) {
    const bytes = regular(join(root, name));
    if (name.endsWith(".md") || /^docs\/start\/.*\.(html|css)$/.test(name)) checkLinks(name, bytes);
    const file = join(destination, name);
    fs.mkdirSync(dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes, { flag: "wx" });
    fs.chmodSync(file, mode(name));
  }
}

const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const binary = "src-tauri/target/release/bongdal-pocket";

// Also usable by the no-child-process QA case, without a frontend/native build.
export function supportInventory(root) {
  const files = new Map();
  for (const file of [...support, ...runtime]) files.set(file, digest(regular(join(root, file))));
  const manifest = JSON.parse(regular(join(root, "remote/pwa/manifest.webmanifest")));
  for (const icon of manifest.icons) assert.ok(files.has(`remote${icon.src}`), "unpackaged PWA icon");
  return files;
}

function filesBelow(base) {
  const files = [];
  function walk(dir) {
    const path = join(base, dir);
    assert.ok(fs.lstatSync(path).isDirectory() && fs.realpathSync(path) === path, "unsafe directory");
    const entries = fs.readdirSync(path, { withFileTypes: true });
    assert.ok(entries.length, "empty directory");
    for (const entry of entries) {
      const name = posix.join(dir, entry.name);
      if (entry.isDirectory()) walk(name);
      else {
        assert.ok(entry.isFile(), "unexpected link or special file");
        files.push(name);
      }
    }
  }
  walk("");
  return files;
}

function frontend(root) {
  const dir = join(root, "dist");
  const names = filesBelow(dir);
  const pages = ["index.html", "remote-host.html", "third-party-licenses.json", "her/nous.vrm"];
  for (const file of pages) assert.ok(names.includes(file), `missing ${file}`);
  const asset = /^assets\/[\w.-]+-[\w-]{8}\.(?:css|js|mjs|png|svg|ttf|woff2?|wasm)$/;
  const pdf = /^assets\/pdfjs-[\d.]+\/(?:(?:cmaps|standard_fonts|iccs|wasm|legacy\/build)\/)?(?:LICENSE\w*|[\w.-]+\.(?:bcmap|icc|m?js|ttf|pfb|wasm))$/;
  for (const file of names) {
    assert.ok(!file.includes("/.") && (pages.includes(file) || asset.test(file) || pdf.test(file)),
      "unexpected frontend input");
  }
  const html = regular(join(dir, "index.html")).toString();
  for (const [, ref] of html.matchAll(/(?:src|href)=["']\/(assets\/[^"']+)["']/g)) {
    assert.ok(names.includes(ref), "missing frontend reference");
  }
  for (const suffix of ["js", "css"]) {
    assert.ok(names.some(name => name.startsWith("assets/index-") && name.endsWith(`.${suffix}`) &&
      html.includes(`/${name}`)), `missing index ${suffix}`);
  }
  // English is bundled into the entry; the other dictionaries are lazy chunks.
  for (const lang of ["index", "ko", "ja", "zh"]) {
    const chunks = names.filter(name => name.startsWith(`assets/${lang}-`) && name.endsWith(".js"));
    assert.ok(chunks.some(name => regular(join(dir, name)).includes("home.install.prompt")),
      `missing phone dictionary: ${lang}`);
  }
  return under("dist", names);
}

export function sourceInventory(root) {
  const { name, version } = JSON.parse(regular(join(root, "package.json")));
  assert.ok(name === "bongdal-pocket" && /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version), "wrong product");
  const files = supportInventory(root);
  for (const file of frontend(root)) {
    files.set(file, digest(regular(join(root, file))));
  }
  // Cargo can hard-link the release output to its own build cache.
  files.set("bin/bongdal-pocket", digest(regular(join(root, binary), true)));
  const bridge = digest(regular(join(root, "bridge/omher_bridge.py")));
  for (const lib of ["omher", "bongdal-pocket"]) files.set(`lib/${lib}/bridge/omher_bridge.py`, bridge);
  files.set("package.json", digest(JSON.stringify({ name, productName: name, private: true, version }, null, 2) + "\n"));
  const directories = new Set([""]);
  for (const file of files.keys()) {
    for (let dir = posix.dirname(file); dir !== "."; dir = posix.dirname(dir)) directories.add(dir);
  }
  return { version, files, directories };
}

function compareTree(tree, { files, directories }) {
  const found = filesBelow(tree);
  assert.equal(found.length, files.size, "different file count");
  for (const dir of directories) {
    assert.equal(fs.lstatSync(join(tree, dir)).mode & 0o7777, 0o755, "wrong directory permissions");
  }
  for (const name of found) {
    assert.ok(files.has(name), "unexpected bundle file");
    const path = join(tree, name);
    assert.equal(fs.lstatSync(path).mode & 0o7777, mode(name), `wrong permissions: ${name}`);
    assert.equal(digest(regular(path)), files.get(name), `wrong content: ${name}`);
  }
}

export function verifyTree(root, tree) {
  compareTree(tree, sourceInventory(root));
}

// Local Linux builder only. List, unpack and rehearse the very same buffer.
// Check every member (including directories) BEFORE letting tar write files.
export function extractChecked(root, output, scratch) {
  const inventory = sourceInventory(root);
  const stem = `bongdal-pocket-${inventory.version}-linux-x86_64`;
  const name = `${stem}.tar.gz`;
  const bytes = regular(join(output, name));
  const sha256 = digest(bytes);
  assert.ok(regular(join(output, "SHA256SUMS.txt")).equals(Buffer.from(`${sha256}  ${name}\n`)), "wrong checksum");
  const members = new Map();
  for (const dir of inventory.directories) members.set(posix.join(stem, dir) + "/", "drwxr-xr-x");
  for (const file of inventory.files.keys()) {
    members.set(`${stem}/${file}`, executables.has(file) ? "-rwxr-xr-x" : "-rw-r--r--");
  }
  const tar = args => execFileSync("tar", args, {
    cwd: scratch, input: bytes, encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, stdio: ["pipe", "pipe", "pipe"],
  });
  const listing = tar(["--absolute-names", "--numeric-owner", "--quoting-style=escape", "--ignore-zeros", "-tvzf", "-"]);
  for (const line of listing.trimEnd().split("\n")) {
    const row = /^(\S+) 0\/0\s+\d+ \S+ \S+ (\S+)$/.exec(line);
    assert.ok(row && members.get(row[2]) === row[1] && members.delete(row[2]), "unexpected archive member");
  }
  assert.equal(members.size, 0, "missing archive members");
  const tree = join(scratch, stem);
  assert.ok(!fs.lstatSync(tree, { throwIfNoEntry: false }), "fresh extraction directory required");
  tar(["--no-same-owner", "--keep-old-files", "-xzpf", "-"]);
  compareTree(tree, inventory);
  return { tree, version: inventory.version, name, sha256, bytes, files: inventory.files.size };
}

export function makeScratch(root, prefix) {
  const parent = join(root, ".omo/scratch");
  for (const dir of [dirname(parent), parent]) {
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })) {
      fs.mkdirSync(dir, { mode: 0o700, recursive: true });
    }
    assert.ok(fs.lstatSync(dir).isDirectory() && fs.realpathSync(dir) === dir, "unsafe scratch parent");
  }
  assert.match(prefix, /^[\w-]+$/);
  return fs.mkdtempSync(join(parent, prefix));
}

// node scripts/first-run/package.mjs <local bundle output directory>
// Keep the test catalog and its short-lived key entirely out of the bundle.
async function checkLocal(output) {
  const root = fileURLToPath(new URL("../../", import.meta.url)).slice(0, -1);
  assert.ok(process.cwd() === root && process.argv.length === 3 && output, "expected local output directory");
  const scratch = makeScratch(root, "package-");
  try {
    const archive = extractChecked(root, resolve(output), scratch);
    const { rehearse } = await import("./cases/package.mjs");
    const result = await rehearse(archive.tree, () => Date.UTC(2026, 11, 18), archive);
    return { ...result, mode: "fixture", live: "unverified", archive: archive.name,
      sha256: archive.sha256, files: archive.files };
  } finally {
    fs.rmSync(scratch, { recursive: true });
    assert.ok(!fs.existsSync(scratch));
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify({ ...await checkLocal(process.argv[2]), scratchRemoved: true }));
  } catch {
    console.error("Local archive verification or fixture cleanup failed.");
    process.exitCode = 1;
  }
}
