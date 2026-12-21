import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extractChecked, makeScratch } from "./first-run/package.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const temporary = [];

afterEach(() => {
  for (const root of temporary.splice(0)) fs.rmSync(root, { force: true, recursive: true });
});

const archive = "bongdal-pocket-1.0.0-linux-x86_64.tar.gz";
const binary = "src-tauri/target/release/bongdal-pocket";
const installer = "remote/install-service.sh";
const entry = "dist/assets/index-Abcd1234.js";

function fixture() {
  const scratch = makeScratch(repo, "bundle-test-");
  temporary.push(scratch);
  const root = fs.mkdtempSync(path.join(scratch, "omher release "));
  const local = file => path.join(root, file);
  const write = (file, content, mode = 0o644) => {
    fs.mkdirSync(path.dirname(local(file)), { recursive: true });
    fs.writeFileSync(local(file), content, { mode });
  };
  write("scripts/build-release-bundle.sh", fs.readFileSync(path.join(repo, "scripts/build-release-bundle.sh")));
  for (const file of ["package", "catalog", "cases/package", "cases/release", "cases/lifecycle",
    "cases/profiles", "fixtures/matrix"]) {
    const name = `scripts/first-run/${file}.mjs`;
    write(name, fs.readFileSync(path.join(repo, name)));
  }
  fs.mkdirSync(local(".omo/scratch"), { recursive: true });
  write(installer, fs.readFileSync(path.join(repo, installer)));
  for (const base of ["README", "SECURITY", "DESIGN", "CHANGELOG", "THIRD_PARTY_NOTICES", "docs/OMHER-BOUNDARY",
    "docs/omher/api", "docs/omher/harness-identification", "docs/omher-linux", "INSTALL-AGENT", "docs/host-support"]) {
    write(base + ".md", fs.readFileSync(path.join(repo, base + ".md")));
  }
  for (const dir of ["docs/start", "docs/images/start", "setup", "remote/pwa"]) {
    fs.cpSync(path.join(repo, dir), local(dir), { recursive: true });
  }
  write("LICENSE", "Synthetic license");
  const licensed = ["katex", "react", "react-dom", "@xterm/xterm", "three"].map((name) =>
    ({ name, version: "1.0.0", identifier: "MIT", text: "Synthetic " + name + " license" }));
  write("dist/third-party-licenses.json", JSON.stringify(licensed));
  write("dist/index.html", '<link href="/assets/index-Abcd1234.css"><script src="/assets/index-Abcd1234.js"></script>');
  for (const lang of ["index", "ja", "ko", "zh"]) {
    write(`dist/assets/${lang}-Abcd1234.js`, `export default {"home.install.prompt":"${lang}"}`);
  }
  for (const file of ["bridge/omher_bridge.py", "dist/remote-host.html", "dist/assets/index-Abcd1234.css",
    "dist/her/nous.vrm", "dist/assets/pdfjs-1.0/cmaps/test.bcmap",
    "remote/server.mjs", "remote/relay.mjs", "remote/access.mjs", "remote/push.mjs",
    "remote/wire.js", "remote/phone.js"]) write(file, "fixture\n");
  write("package.json", JSON.stringify({ name: "bongdal-pocket", version: "1.0.0" }));
  write("src-tauri/tauri.conf.json", JSON.stringify({ productName: "bongdal-pocket", version: "1.0.0" }));
  write("src-tauri/Cargo.toml", '[package]\nname = "bongdal-pocket"\nversion = "1.0.0"\n');
  write(binary, fs.readFileSync("/bin/true"), 0o755);
  write("tools/pnpm", "#!/bin/sh\nexit 8\n", 0o755);
  write("node_modules/typescript/bin/tsc", `
    if (process.argv[2] !== "-b") process.exit(8);
    require("node:fs").writeFileSync("checked", "");
  `);
  write("node_modules/vite/bin/vite.js", `
    if (process.argv[2] !== "build") process.exit(8);
    require("node:fs").renameSync("checked", "built");
  `);
  write("tools/cargo", `#!/bin/sh
set -eu
[ -f built ] || exit 8
[ "$1" = build ] || exit 9
[ "\${CARGO_NET_OFFLINE:-}" = "true" ] || exit 10
offline=0
target="$CARGO_TARGET_DIR"
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--offline" ]; then offline=1; fi
  if [ "$1" = "--target-dir" ]; then target=$2; shift; fi
  shift
done
[ "$offline" -eq 1 ] || exit 11
printf '%s' "\${CARGO_ENCODED_RUSTFLAGS:-}" > cargo-encoded-rustflags.txt
mkdir -p "$target/release"
cp /bin/false "$target/release/bongdal-pocket"
printf '{"reason":"compiler-artifact","target":{"name":"bongdal-pocket","kind":["bin"]},"executable":"%s/release/bongdal-pocket"}\\n' "$target"
`, 0o755);
  const run = (...args) => spawnSync("sh", ["scripts/build-release-bundle.sh", ...args, "publication"], {
    cwd: root, encoding: "utf8", env: {
      PATH: [local("tools"), path.dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
      HOME: root, TMPDIR: root, CARGO_TARGET_DIR: local("elsewhere"),
      COREPACK_ENABLE_NETWORK: "0", XDG_DATA_HOME: local("data"), XDG_CONFIG_HOME: local("config"),
      XDG_STATE_HOME: local("state"), XDG_CACHE_HOME: local("cache"), XDG_RUNTIME_DIR: root,
    },
  });
  return { local, write, run };
}

describe.skipIf(process.platform !== "linux" || process.arch !== "x64")("Linux remote release bundle", () => {
  it("uses the current build under a custom cargo target and includes linked English-only documents", () => {
    const { run, local } = fixture();
    const result = run();
    expect(result.status, result.stderr).toBe(0);
    execFileSync("sha256sum", ["-c", "SHA256SUMS.txt"], { cwd: local("publication") });
    execFileSync("tar", ["-xzf", archive], { cwd: local("publication") });
    const packaged = file => local("publication/" + archive.slice(0, -7) + "/" + file);
    expect(JSON.parse(fs.readFileSync(packaged("dist/third-party-licenses.json"), "utf8")))
      .toContainEqual(expect.objectContaining({ name: "katex", text: "Synthetic katex license" }));
    expect(fs.readFileSync(packaged("bin/bongdal-pocket")).equals(fs.readFileSync("/bin/false"))).toBe(true);
    expect(fs.readFileSync(packaged(installer)).equals(fs.readFileSync(path.join(repo, installer)))).toBe(true);
    const links = fs.readFileSync(packaged("README.md"), "utf8").matchAll(/\]\(([^):#\s]+)\)/g);
    for (const [, file] of links) expect(fs.existsSync(packaged(file)), file).toBe(true);
    for (const removed of ["README.ko.md", "THIRD_PARTY_NOTICES.ko.md", "docs/start/en.html", "docs/images/start/jeju.svg"]) {
      expect(fs.existsSync(packaged(removed)), removed).toBe(false);
    }
    for (const file of ["docs/start/index.html", "docs/start/start.css", "docs/start/story.js",
      "docs/images/start/jeju-en.svg", "docs/images/start/paste.svg",
      "docs/images/start/tool.svg", "setup/entry.mjs", "setup/bootstrap.ps1", "setup/progress/card.html",
      "setup/handoff/card.html", "remote/pwa/apple-touch-icon.png", "dist/her/nous.vrm",
      "dist/assets/pdfjs-1.0/cmaps/test.bcmap"]) {
      expect(fs.readFileSync(packaged(file)).equals(fs.readFileSync(local(file))), file).toBe(true);
    }
    for (const entry of ["bin/bongdal-pocket", installer, "setup/bootstrap.sh"]) {
      expect(fs.statSync(packaged(entry)).mode & 0o111).toBe(0o111);
    }
    for (const file of ["setup/run.test.mjs", "setup/hosts/probes/fixture-bridge.mjs", "scripts/first-run/catalog.mjs",
      "remote/pwa/make-icons.mjs"]) expect(fs.existsSync(packaged(file))).toBe(false);
    const remapFlags = fs.readFileSync(local("cargo-encoded-rustflags.txt"), "utf8").split("\x1f");
    expect(remapFlags).toEqual(expect.arrayContaining([
      `--remap-path-prefix=${local("")}=/src`.replace(/\/=\/src$/, "=/src"),
      `--remap-path-prefix=${local(".cargo")}=/cargo`,
      `--remap-path-prefix=${local(".rustup")}=/rustup`,
    ]));
    const members = execFileSync("tar", ["-tzf", archive], { cwd: local("publication"), encoding: "utf8" })
      .trim().split("\n");
    for (const member of members) {
      expect(member).not.toMatch(/(^|\/)\.git(\/|$)|(^|\/)\.github(\/|$)|\.map$|\.ko\.md$|(^|\/)(plans|evidence)\//);
    }
  });

  it.each(["dist link", "extra model", "new asset", "missing notice", "missing licenses", "empty license",
    "missing license identifier", "extra empty license", "version", "changelog version",
    "private file", "sourcemap", "wrong executable", "host path leak"])(
    "stops before publication on %s", (issue) => {
      const { write, local, run } = fixture();
      if (issue === "dist link") fs.symlinkSync("../package.json", local("dist/settings.json"));
      if (issue === "extra model") write("dist/her/retired.vrm", "fixture");
      if (issue === "new asset") fs.utimesSync(local(entry), 2e9, 2e9);
      if (issue === "missing licenses") fs.unlinkSync(local("dist/third-party-licenses.json"));
      if (issue === "empty license") {
        const name = "dist/third-party-licenses.json";
        const licenses = JSON.parse(fs.readFileSync(local(name), "utf8"));
        licenses.find(p => p.name === "katex").text = "";
        write(name, JSON.stringify(licenses));
        fs.utimesSync(local(name), 1, 1);
      }
      if (issue === "missing license identifier") {
        const name = "dist/third-party-licenses.json";
        const licenses = JSON.parse(fs.readFileSync(local(name), "utf8"));
        licenses.push({ name: "khroma", version: "2.1.0", text: "MIT license" });
        write(name, JSON.stringify(licenses));
        fs.utimesSync(local(name), 1, 1);
      }
      if (issue === "extra empty license") {
        const name = "dist/third-party-licenses.json";
        const licenses = JSON.parse(fs.readFileSync(local(name), "utf8"));
        licenses.push({ name: "@xterm/addon-serialize", version: "0.15.0", identifier: "MIT", text: "" });
        write(name, JSON.stringify(licenses));
        fs.utimesSync(local(name), 1, 1);
      }
      if (issue === "missing notice") fs.unlinkSync(local("THIRD_PARTY_NOTICES.md"));
      if (issue === "version") write("package.json", JSON.stringify({ name: "bongdal-pocket", version: "2.0.0" }));
      if (issue === "changelog version") write("CHANGELOG.md", "# Bongdal Pocket changes\n\n## [0.9.0] - Old\n");
      if (issue === "private file") write("dist/.env", "fixture");
      if (issue === "sourcemap") write("dist/assets/index-Abcd1234.js.map", "{}");
      if (issue === "wrong executable") write(binary, "wrong executable\n", 0o755);
      if (issue === "host path leak") {
        const leaked = Buffer.concat([fs.readFileSync("/bin/true"), Buffer.from(`\0${local(".cargo")}/registry/src/crate\0`)]);
        write(binary, leaked, 0o755);
      }
      const result = run("--skip-build");
      expect(result.status, result.stderr).not.toBe(0);
      expect(fs.existsSync(local("publication/SHA256SUMS.txt"))).toBe(false);
      expect(fs.existsSync(local("publication/" + archive))).toBe(false);
    },
  );

  it.each(["docs/images/start/jeju-en.svg", "docs/start/story.js", "setup/connect/index.mjs", "setup/bootstrap.ps1",
    "dist/assets/zh-Abcd1234.js", "remote/pwa/icon-maskable-512.png"])("requires %s before publication", file => {
    const { run, local } = fixture();
    fs.unlinkSync(local(file));
    expect(run("--skip-build").status).not.toBe(0);
    expect(fs.readdirSync(local("publication"))).toEqual([]);
  });

  describe("local archive rehearsal", () => {
    let local;
    beforeEach(() => {
      const build = fixture();
      const result = build.run("--skip-build");
      expect(result.status, result.stderr).toBe(0);
      local = build.local;
    });

    it("extracts and rehearses the exact local bytes, not a substitute Linux payload", () => {
      const output = execFileSync(process.execPath, ["scripts/first-run/package.mjs", "publication"],
        { cwd: local(""), encoding: "utf8" });
      expect(JSON.parse(output)).toMatchObject({ status: "pass", mode: "fixture", live: "unverified",
        archive, sha256: createHash("sha256").update(fs.readFileSync(local(`publication/${archive}`))).digest("hex"),
        platforms: 2, checks: 27, scratchRemoved: true });
      expect(fs.readdirSync(local(".omo/scratch"))).toEqual([]);
    });
  });

  it("rejects a re-checksummed archive with missing, extra, linked, non-executable or replaced members", () => {
    const { run, local } = fixture();
    const result = run("--skip-build");
    expect(result.status, result.stderr).toBe(0);
    const output = local("publication");
    const stem = archive.slice(0, -7);
    const check = () => extractChecked(local(""), output, fs.mkdtempSync(local(".omo/scratch/read-")));
    const original = check();
    expect(original.bytes.equals(fs.readFileSync(path.join(output, archive)))).toBe(true);
    const parent = path.dirname(original.tree);
    const repack = () => {
      execFileSync("tar", ["--owner=0", "--group=0", "--numeric-owner", "-czf", path.join(output, archive), stem],
        { cwd: parent });
      fs.writeFileSync(path.join(output, "SHA256SUMS.txt"), execFileSync("sha256sum", [archive], { cwd: output }));
    };
    const file = name => path.join(original.tree, name);
    fs.writeFileSync(file("remote/remote.env"), "synthetic");
    repack();
    expect(check).toThrow(/unexpected archive member/);
    fs.unlinkSync(file("remote/remote.env"));
    fs.chmodSync(file(installer), 0o644);
    repack();
    expect(check).toThrow(/unexpected archive member/);
    fs.chmodSync(file(installer), 0o755);
    fs.unlinkSync(file(entry));
    repack();
    expect(check).toThrow(/missing archive members/);
    fs.symlinkSync("ko-Abcd1234.js", file(entry));
    repack();
    expect(check).toThrow(/unexpected archive member/);
    fs.unlinkSync(file(entry));
    fs.copyFileSync(file("dist/assets/ko-Abcd1234.js"), file(entry));
    repack();
    expect(check).toThrow(/wrong content/);
  });

  it("keeps the explicit local packaging path and validates shell examples", () => {
    const { run, local } = fixture();
    const result = run("--skip-build");
    expect(result.status, result.stderr).toBe(0);
    const readme = fs.readFileSync(local("README.md"), "utf8");
    for (const block of readme.matchAll(/```sh\n([\s\S]+?)\n```/g)) {
      const { status, stderr } = spawnSync("sh", ["-n"], { input: block[1], encoding: "utf8" });
      expect(status, stderr).toBe(0);
    }
  });

  it.each(["SHA256SUMS.txt", archive])("leaves a prior %s intact", (file) => {
    const { write, local, run } = fixture();
    write("publication/" + file, "previous");
    expect(run("--skip-build").status).not.toBe(0);
    expect(fs.readFileSync(local("publication/" + file), "utf8")).toBe("previous");
    expect(fs.readdirSync(local("publication"))).toEqual([file]);
  });
});
