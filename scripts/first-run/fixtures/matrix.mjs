import { createHash } from "node:crypto";
import fs from "node:fs";
import { dirname, join } from "node:path";

const installs = {
  empty: {},
  hermes: { hermes: true },
  omh: { omh: true },
  both: { hermes: true, omh: true },
  desktop: { desktop: "local" },
  "desktop-both": { desktop: "local", hermes: true, omh: true },
  "mobile-current": { mobile: "1.10.0" },
  "mobile-older": { mobile: "1.9.9" },
  "mobile-newer": { mobile: "1.11.0" },
  "mobile-interrupted": { mobile: "1.9.9", interrupted: true },
  "multiple-users": { hermes: true, omh: true, otherOwner: true },
  "desktop-remote": { desktop: "remote" },
};
const variants = ["standard", "deleted-profile", "conflict", "denied", "admin"];
export const matrixA = Object.freeze(Object.keys(installs).flatMap(install =>
  variants.map(variant => Object.freeze({ id: `${install}-${variant}`, install, variant }))));
export const targetsB = Object.freeze([
  "windows-11-x64", "macos-arm64", "macos-x64", "ubuntu-24.04-x64", "ubuntu-24.04-arm64", "linux-server-x64",
]);
export const phonesC = Object.freeze(["ios-safari", "android-chrome"].flatMap(browser =>
  ["current", "previous"].flatMap(version => ["tab", "home"].map(view => `${browser}-${version}-${view}`))));
export const failureStages = Object.freeze(["prepare", "copy", "switch", "start", "verify"]);
export const draft = "work/731/draft.txt";
export const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

// Local test catalog only. No official URL, signing keys or downloadable artifacts.
export function catalog() {
  return [
    [{ tag: "bongdal-pocket-v1.9.9" }, { tag: "omher-v9.0.0" }],
    [{ tag: "bongdal-pocket-v2.0.0", prerelease: true }, { tag: "bongdal-pocket-v2.1.0", draft: true }],
    [{ tag: "bongdal-pocket-v1.10.0" }],
  ];
}

export function createFixture({ scratch, now }, id) {
  const row = matrixA.find(entry => entry.id === id);
  if (!row || fs.realpathSync(scratch) !== scratch) throw new RangeError("invalid fixture");
  const { install, variant } = row;
  const spec = installs[install];
  const dir = fs.mkdtempSync(join(scratch, "fixture-"));
  const home = join(dir, "users/u1");
  const denied = variant === "denied";
  const hermes = Boolean(spec.hermes || spec.mobile);
  const omh = Boolean(spec.omh || spec.mobile);
  const write = (file, content, mode = 0o600) => {
    const path = join(dir, file);
    fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path, content, { mode, flag: "wx" });
  };
  const users = ["u1", "u2"].map(uid => ({ uid, name: "Sample", bot: { id: `bot-${uid}`, name: "Helper" } }));
  for (const user of users) write(`users/${user.uid}/identity.json`, JSON.stringify(user));
  const state = {
    ...row, hermes, omh, desktop: spec.desktop ?? null, mobile: spec.mobile ?? null,
    interrupted: Boolean(spec.interrupted), owner: spec.otherOwner ? "u2" : "u1",
    accounts: spec.otherOwner ? ["u1", "u2"] : ["u1"],
    admin: variant === "admin", writable: !denied, conflict: variant === "conflict",
    profileDeleted: variant === "deleted-profile",
  };
  write("host.json", JSON.stringify(state));
  const executable = denied ? 0o600 : 0o700;
  const stub = "#!/bin/sh\nexit 1\n";
  if (hermes) {
    write("users/u1/.hermes/hermes-agent/venv/bin/python", stub, executable);
    write("users/u1/.hermes/config.yaml", "model: local-test\n");
  }
  if (omh) write("users/u1/.local/bin/omh", stub, executable);
  if (hermes && omh) {
    write("users/u1/.hermes/plugins/omh/plugin.json", "{}");
    if (!state.profileDeleted) {
      write("users/u1/.hermes/profiles/omh-tui/config.yaml", "model: local-test\n");
      write("users/u1/.hermes/profiles/omh-tui/omh-tui-home.json", "{}");
    }
  }
  if (state.profileDeleted) write("history/removed-profile", "omh-tui");
  if (state.conflict) write("settings/override.json", JSON.stringify({ owner: "u2", runtime: "shared" }));
  if (state.desktop) write("desktop/mode", state.desktop);
  if (state.mobile) write("mobile/package.json", JSON.stringify({ name: "bongdal-pocket", version: state.mobile }));
  if (state.interrupted) write("mobile/staging/checkpoint", "copy");
  if (spec.otherOwner) write("users/u2/.hermes/config.yaml", "model: other-test\n");
  // Keep the preservation canaries separate from installed programs, including on an empty PC.
  write("work/731/job.json", JSON.stringify({ id: 731, owner: state.owner, started: now(), status: "running" }));
  write(draft, "unfinished fixture");
  write("work/731/attachment.bin", Buffer.from([0, 7, 3, 1, 255]));
  write("work/731/marker", "keep-731", denied ? 0o400 : 0o600);
  return { dir, home, state };
}

export function snapshot(dir) {
  if (fs.realpathSync(dir) !== dir) throw new TypeError("unsafe fixture root");
  const entries = new Map();
  function visit(base) {
    for (const file of fs.readdirSync(join(dir, base)).sort()) {
      const relative = base ? `${base}/${file}` : file;
      const path = join(dir, relative);
      const stat = fs.lstatSync(path);
      const mode = stat.mode & 0o7777;
      if (stat.isDirectory()) {
        entries.set(relative, `dir:${mode}`);
        visit(relative);
      } else if (stat.isFile() && stat.nlink === 1) {
        entries.set(relative, `file:${mode}:${sha256(fs.readFileSync(path))}`);
      } else {
        throw new TypeError("unexpected fixture entry");
      }
    }
  }
  visit("");
  return entries;
}

export function differences(before, after) {
  return [...new Set([...before.keys(), ...after.keys()])].filter(file => before.get(file) !== after.get(file)).sort();
}
