import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { tmpdir } from "node:os";
import { createFixture, differences, snapshot } from "../scripts/first-run/fixtures/matrix.mjs";
import { inspectHost } from "./inspect.mjs";

function machine(t) {
  const root = fs.realpathSync(tmpdir());
  const scratch = fs.mkdtempSync(join(root, "inspect-test-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const { dir, home } = createFixture({ scratch, now: () => 100 }, "both-standard");
  const host = {
    machine: "sample-pc", account: "u1", admin: false, writable: true, canExecute: true,
    system: { uid: fs.statSync(home).uid, platform: "linux", distribution: "ubuntu",
      version: "24.04", arch: "x64", supported: true },
    jobs: 0, power: "awake", network: "online", desktop: "none", service: { state: "absent" },
    conflict: false, profileDeleted: false,
  };
  const request = {
    fixture: true, execution: "local", target: "pc", destination: host.machine, profile: "default",
    account: host.account, home, workdir: join(dir, "work"), targetVersion: "1.10.0", observe: () => host,
  };
  return { dir, host, request, inspect: () => inspectHost(request) };
}

test("web readers and remote agents cannot inspect a local PC", () => {
  let observed = false;
  const observe = () => { observed = true; };
  const target = { target: "pc", destination: "here", profile: "default", targetVersion: "1.0.0", observe };
  assert.equal(inspectHost({ ...target, execution: "web" }).decision.next, "open-local-tool");
  assert.equal(inspectHost({ ...target, execution: "remote" }).decision.next, "choose-host");
  assert.equal(observed, false);
});

test("only the chosen remote server and account can reach the metadata check", t => {
  const { request, inspect } = machine(t);
  Object.assign(request, { execution: "remote", target: "server" });
  assert.equal(inspect().facts.platform, "linux-server-x64");
  request.destination = "other";
  assert.equal(inspect().decision.reason, "wrong-host");
  request.destination = "sample-pc";
  request.account = "u2";
  assert.equal(inspect().decision.next, "choose-account");
});

test("failed, unknown and unsupported OS observations stay guidance-only", t => {
  const { host, request, inspect } = machine(t);
  for (const change of [{ supported: false }, { supported: undefined }, { distribution: "other" },
    { version: "20.04" }, { platform: "win32", edition: "11", release: "10.0.22631", arch: "arm64" },
    { platform: "win32", edition: "11", release: "10.0.19045" }, { arch: "ia32" }]) {
    const result = inspectHost({ ...request, observe: () => ({ ...host, system: { ...host.system, ...change } }) });
    assert.equal(result.decision.next, "show-guide");
  }
  request.observe = () => { throw new RangeError("private diagnostic"); };
  assert.equal(inspect().decision.status, "blocked");
  assert.doesNotMatch(JSON.stringify(inspect()), /private diagnostic/);
});

test("missing observations stop at a single relevant action", t => {
  const { host, request } = machine(t);
  for (const [change, next] of [
    [{ canExecute: false }, "check-permission"], [{ network: "offline" }, "check-network"],
    [{ network: undefined }, "check-network"], [{ power: "may-sleep" }, "check-power"],
    [{ jobs: -1 }, "recheck"], [{ service: null }, "recheck"], [{ desktop: undefined }, "recheck"],
    [{ conflict: undefined }, "review-settings"], [{ profileDeleted: undefined }, "choose-profile"],
  ]) {
    const { decision } = inspectHost({ ...request, observe: () => ({ ...host, ...change }) });
    assert.equal(decision.next, next);
    assert.notEqual(decision.status, "verified");
  }
});

test("checks executable bits and incomplete profiles even with elevated fixture access", t => {
  const { request: { home }, inspect } = machine(t);
  const omh = join(home, ".local/bin/omh");
  fs.chmodSync(omh, 0o600);
  assert.equal(inspect().facts.omh, "denied");
  assert.equal(inspect().decision.reason, "permission");
  fs.chmodSync(omh, 0o700);
  fs.truncateSync(join(home, ".hermes/config.yaml"));
  assert.equal(inspect().decision.next, "connect-account");
  fs.unlinkSync(join(home, ".hermes/profiles/omh-tui/omh-tui-home.json"));
  assert.equal(inspect().decision.reason, "incomplete-profile");
});

test("no profile or work text escapes, nothing executes or changes on disk", t => {
  const { request, dir, inspect } = machine(t);
  const config = join(request.home, ".hermes/config.yaml");
  fs.writeFileSync(config, "private-content");
  const before = snapshot(dir);
  const result = inspect();
  assert.equal(result.decision.next, "verify-profiles");
  assert.doesNotMatch(JSON.stringify(result), /private-content|unfinished fixture|users|sample-pc|u1/);
  assert.deepEqual(differences(before, snapshot(dir)), []);
  fs.unlinkSync(config);
  fs.symlinkSync(join(dir, "users/u2/identity.json"), config);
  assert.equal(inspect().decision.status, "blocked");
});

for (const [file, field, next] of [
  ["config.yaml", "primary", "connect-account"],
  ["profiles/omh-tui/config.yaml", "dedicated", "review-profile"],
  ["profiles/omh-tui/omh-tui-home.json", "dedicated", "review-profile"],
]) {
  test(`a one-byte ${file} cannot qualify as a profile`, t => {
    const { request, inspect } = machine(t);
    fs.writeFileSync(join(request.home, ".hermes", file), "{");
    const { facts, decision } = inspect();
    assert.equal(facts[field], "invalid");
    assert.equal(decision.next, next);
    assert.notEqual(decision.status, "verified");
  });
}

test("presence is not validity and unrelated file changes do not replace the selection", t => {
  const { request, inspect } = machine(t);
  const first = inspect();
  assert.equal(first.facts.profileValidity, "unverified");
  fs.appendFileSync(join(request.home, ".local/bin/omh"), "\n");
  fs.writeFileSync(join(request.home, ".hermes/profiles/omh-tui/draft"), "private");
  const after = inspect();
  assert.notEqual(after.facts.files, first.facts.files);
  assert.equal(after.selection, first.selection);
  fs.appendFileSync(join(request.home, ".hermes/config.yaml"), "\n");
  assert.notEqual(inspect().selection, first.selection);
});

test("a missing or linked work location never becomes a new install", t => {
  const { request, dir, inspect } = machine(t);
  request.workdir = join(dir, "elsewhere");
  assert.equal(inspect().decision.status, "blocked");
  fs.symlinkSync(join(dir, "users/u2"), request.workdir, "dir");
  assert.equal(inspect().decision.status, "blocked");
});

for (const [installed, target, next] of [
  ["1.11.0", "001.011.00", "verify-services"],
  ["01.009.000", "1.010.0", "review-update"],
  ["1.9007199254740992.9", "1.9007199254740993.0", "review-update"],
  ["1.9007199254740993.0", "1.9007199254740992.9", "keep-version"],
  [`1.0.${"9".repeat(400)}`, `1.0.1${"0".repeat(400)}`, "review-update"],
  ["1.0.0", "1.2.3.4", "verify-release"],
  ["1.0.0", "1.2e3.0", "verify-release"],
  ["1.2.-1", "1.2.0", "recheck"],
]) {
  test(`version order ${installed.slice(0, 24)} vs ${target.slice(0, 24)}: ${next}`, t => {
    const { host, request, inspect } = machine(t);
    request.targetVersion = target;
    host.service = { owner: "u1", state: "running", version: installed };
    assert.equal(inspect().decision.next, next);
  });
}

test("numeric versions distinguish update, downgrade, restart and unknown ownership", t => {
  const { host, request, inspect } = machine(t);
  host.service = { owner: "u1", state: "running", version: "1.9.9" };
  assert.equal(inspect().decision.next, "review-update");
  host.service.version = "1.10.1";
  assert.equal(inspect().decision.next, "keep-version");
  host.service.version = "1.10.0";
  host.service.state = "stopped";
  assert.equal(inspect().decision.next, "review-restart");
  host.service.owner = undefined;
  assert.equal(inspect().decision.status, "blocked");
  request.targetVersion = "1.10.0-beta";
  assert.equal(inspect().decision.next, "verify-release");
});

test("Bun global OMH install paths and in-home symlinks are recognized, escaping links stay blocked", t => {
  const { dir, request, inspect } = machine(t);
  const localOmh = join(request.home, ".local/bin/omh");
  fs.unlinkSync(localOmh);
  const pkgBin = join(request.home, ".bun/install/global/node_modules/oh-my-hermes/bin");
  const bunBin = join(request.home, ".bun/bin");
  const cacheCopy = join(request.home, ".bun/install/cache");
  fs.mkdirSync(pkgBin, { recursive: true });
  fs.mkdirSync(bunBin, { recursive: true });
  fs.mkdirSync(cacheCopy, { recursive: true });
  const entry = join(pkgBin, "omh.js");
  fs.writeFileSync(entry, "#!/usr/bin/env node\n", { mode: 0o755 });
  // Bun global installs commonly hardlink files from the global cache (nlink > 1).
  fs.linkSync(entry, join(cacheCopy, "omh.js"));
  const bunOmh = join(bunBin, "omh");
  fs.symlinkSync("../install/global/node_modules/oh-my-hermes/bin/omh.js", bunOmh);

  const bunOnly = inspect();
  assert.equal(bunOnly.facts.omh, "executable");
  assert.equal(bunOnly.decision.status, "verified");
  assert.equal(bunOnly.decision.reason, "tools-present");

  // ~/.local/bin/omh pointing to ~/.bun/bin/omh within the same home.
  fs.symlinkSync(bunOmh, localOmh);
  const linked = inspect();
  assert.equal(linked.facts.omh, "executable");
  assert.equal(linked.decision.status, "verified");

  // An OMH symlink escaping outside the user's home must still be blocked.
  fs.unlinkSync(localOmh);
  fs.symlinkSync(join(dir, "users/u2/identity.json"), localOmh);
  assert.equal(inspect().decision.status, "blocked");

  // Do not collapse a symlink followed by '..' before inspecting it.
  fs.unlinkSync(localOmh);
  fs.symlinkSync(join(dir, "users/u2"), join(bunBin, "foreign"));
  fs.symlinkSync(`${bunBin}/foreign/../omh`, localOmh);
  assert.equal(inspect().decision.status, "blocked");
});
