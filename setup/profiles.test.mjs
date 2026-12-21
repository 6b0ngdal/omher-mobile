import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createFixture, differences, snapshot } from "../scripts/first-run/fixtures/matrix.mjs";
import { inspectHost } from "./inspect.mjs";
import { planProfiles } from "./profiles.mjs";

function machine(t, id = "both-standard") {
  const scratch = fs.mkdtempSync(join(tmpdir(), "profiles-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const { dir, home, state } = createFixture({ scratch, now: () => 1 }, id);
  const host = {
    machine: "pc", account: "u1", admin: state.admin, writable: state.writable, canExecute: true,
    system: { platform: "linux", distribution: "ubuntu", version: "24.04", arch: "x64",
      supported: true, uid: fs.statSync(home).uid },
    jobs: 0, power: "awake", network: "online", desktop: state.desktop ?? "none",
    conflict: state.conflict, profileDeleted: state.profileDeleted, service: { state: "absent" },
  };
  const request = {
    home, workdir: join(dir, "work"), fixture: true, execution: "local", target: "pc",
    account: "u1", destination: "pc", targetVersion: "1.10.0", profile: "default",
    botId: "bot-u1", providerId: "provider-one", observe: () => host,
  };
  const { facts, selection } = inspectHost(request);
  const identity = { account: "u1", machine: "pc", providerId: "provider-one" };
  const primary = { ...identity, id: facts.profileIds?.primary, botId: "bot-u1", valid: true };
  const dedicated = { ...identity, id: facts.profileIds?.dedicated, botId: "second", valid: true };
  const proof = {
    selection, files: facts.files, account: state.hermes ? "connected" : "absent", prerequisites: "verified",
    hermes: state.hermes ? "verified" : "absent", omh: state.omh ? "verified" : "absent",
    link: state.hermes ? "matched" : "absent", plugin: facts.plugin, runtime: "own",
    messaging: false, locked: false, location: "standard",
    primary: state.hermes ? primary : null, dedicated: facts.dedicated === "present" ? dedicated : null,
    desktop: state.desktop ? { ...identity, mode: state.desktop, running: true, botId: "bot-u1",
      profileId: primary.id, access: "read-only" } : null,
  };
  return { dir, request, host, proof, plan: () => planProfiles(request, () => proof) };
}

function stopped(result, next) {
  assert.equal(result.next, next);
  assert.deepEqual(result.tools, []);
  assert.deepEqual(result.steps, []);
  assert.notEqual(result.status, "verified");
}

test("presence without a trusted runtime observation cannot qualify either profile", t => {
  const { request } = machine(t);
  const result = planProfiles(request);
  stopped(result, "verify-profiles");
});

for (const [id, tools, steps] of [
  ["empty", ["hermes", "omh"], ["install-hermes", "connect-account", "install-omh", "review-profile"]],
  ["hermes", ["omh"], ["install-omh", "review-profile"]],
  ["omh", ["hermes"], ["install-hermes", "connect-account", "review-profile"]],
  ["both", [], ["verify-runtime"]],
]) {
  test(`${id}: preserve installed tools and keep the account gate ahead of OMH`, t => {
    const { plan, dir } = machine(t, `${id}-standard`);
    const before = snapshot(dir);
    const result = plan();
    assert.deepEqual(result.tools, tools);
    assert.deepEqual(result.steps, steps);
    assert.equal(result.next, steps[0]);
    assert.deepEqual(differences(before, snapshot(dir)), []);
  });
}

for (const [id, change, next] of [
  ["empty", { prerequisites: "unknown" }, "check-tools"],
  ["empty", { account: "connected" }, "choose-environment"],
  ["empty", { desktop: { mode: "remote", running: true } }, "choose-environment"],
  ["empty", { hermes: "verified" }, "review-location"],
  ["omh", { link: "unknown" }, "locate-hermes"],
  ["omh", { link: "matched" }, "locate-hermes"],
  ["omh", { hermes: "unknown" }, "locate-hermes"],
  ["hermes", { account: "disconnected" }, "connect-account"],
  ["hermes", { account: "cancelled" }, "resume"],
  ["both", { hermes: "absent" }, "review-location"],
  ["both", { omh: "unknown" }, "review-location"],
  ["both", { plugin: false }, "review-profile"],
  ["both", { link: "other" }, "locate-hermes"],
  ["both", { location: "custom" }, "choose-environment"],
  ["both", { locked: true }, "review-work"],
  ["both", { locked: undefined }, "review-work"],
  ["both", { messaging: true }, "review-settings"],
  ["both", { runtime: "shared" }, "choose-environment"],
  ["both", { runtime: undefined }, "choose-environment"],
  ["both", { primary: null }, "connect-account"],
  ["both", { dedicated: null }, "review-profile"],
]) {
  test(`${id}: ${JSON.stringify(change)} ${Object.keys(change)} stops at ${next}`, t => {
    const { proof, plan } = machine(t, `${id}-standard`);
    Object.assign(proof, change);
    stopped(plan(), next);
  });
}

for (const [part, field, value, next] of [
  ["primary", "valid", false], ["primary", "providerId", "other"],
  ["primary", "account", "u2", "choose-account"], ["primary", "botId", "other"],
  ["dedicated", "valid", false], ["dedicated", "id", "replaced"],
  ["dedicated", "machine", "elsewhere", "choose-host"], ["dedicated", "account", "u2", "choose-account"],
  ["dedicated", "providerId", "other"], ["dedicated", "botId", "bot-u1"],
]) {
  test(`cannot reuse a mismatched ${part} ${field}`, t => {
    const { proof, plan } = machine(t);
    proof[part][field] = value;
    stopped(plan(), next ?? (part === "primary" ? "connect-account" : "review-profile"));
  });
}

test("a chosen dedicated bot is matched against its own identity, never the default", t => {
  const { request, proof } = machine(t);
  request.profile = "omh-tui";
  request.botId = "second";
  proof.selection = inspectHost(request).selection;
  assert.equal(planProfiles(request, () => proof).next, "verify-runtime");
});

for (const [field, value] of [
  ["account", "u2"], ["machine", "remote"], ["mode", "remote"], ["running", false],
  ["botId", "bot-u2"], ["profileId", "replaced"], ["access", "write"], ["providerId", "other"],
]) {
  test(`local Desktop ${field} must agree with the selected read-only target`, t => {
    const { plan, proof } = machine(t, "desktop-both-standard");
    proof.desktop[field] = value;
    stopped(plan(), "choose-environment");
  });
}

for (const [id, next] of [
  ["desktop-remote-standard", "choose-host"], ["both-deleted-profile", "choose-profile"],
  ["both-conflict", "review-settings"], ["both-admin", "choose-account"], ["both-denied", "check-permission"],
  ["desktop-both-conflict", "review-settings"], ["desktop-both-deleted-profile", "choose-profile"],
]) {
  test(`${id} stops before probing any user's profile`, t => {
    const { request } = machine(t, id);
    let called = false;
    const result = planProfiles(request, () => { called = true; });
    stopped(result, next);
    assert.equal(called, false);
  });
}

for (const file of [".hermes/config.yaml", ".hermes/profiles/omh-tui/omh-tui-home.json", ".local/bin/omh"]) {
  test(`a same-name change to ${file} during verification invalidates the probe`, t => {
    const { request, proof } = machine(t);
    const result = planProfiles(request, () => {
      fs.appendFileSync(join(request.home, file), " ");
      return proof;
    });
    stopped(result, "recheck");
  });
}

test("a new job during the probe invalidates an otherwise safe install", t => {
  const { request, proof, host } = machine(t, "empty-standard");
  const result = planProfiles(request, () => {
    Object.assign(host, { jobs: 1, workOwner: "u1" });
    return proof;
  });
  stopped(result, "recheck");
});

test("cancelling before inspection never consults the host", t => {
  const { request } = machine(t);
  let observed = false;
  const result = planProfiles({ ...request, cancelled: true, observe() { observed = true; } });
  stopped(result, "resume");
  assert.equal(observed, false);
});

test("cancelling as an account check finishes discards the next installation", t => {
  const { request, proof } = machine(t, "hermes-standard");
  const result = planProfiles(request, () => {
    request.cancelled = true;
    return proof;
  });
  stopped(result, "resume");
});

test("old observation after same-name profile replacement is refused", t => {
  const { plan, request } = machine(t);
  fs.writeFileSync(join(request.home, ".hermes/config.yaml"), "    ");
  stopped(plan(), "recheck");
});

test("an empty default configuration takes precedence over the missing OMH install", t => {
  const { request, plan } = machine(t, "hermes-standard");
  fs.truncateSync(join(request.home, ".hermes/config.yaml"));
  stopped(plan(), "connect-account");
});

test("a missing dedicated profile never triggers a silent rebuild", t => {
  const { request, proof } = machine(t);
  const path = join(request.home, ".hermes/profiles/omh-tui");
  fs.renameSync(path, `${path}.saved`);
  const result = planProfiles(request, ({ selection, facts }) => ({
    ...proof, selection, files: facts.files, dedicated: null,
  }));
  stopped(result, "review-profile");
  assert.equal(fs.existsSync(path), false);
});

test("a diagnostic exception cannot expose private text or grant permission", t => {
  const { request } = machine(t);
  const result = planProfiles(request, () => { throw new RangeError("private content"); });
  stopped(result, "recheck");
  assert.doesNotMatch(JSON.stringify(result), /private content|bot-u1|provider-one|users/);
});
