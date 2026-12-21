import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { hostPlan } from "./contract.mjs";
import { probeHost } from "./probes/session.mjs";
import { linuxFixture } from "./probes/linux-fixture.mjs";

const base = {
  target: "windows-11-x64", policy: "allowed", account: "standard",
  local: true, owner: "current", existing: "reuse", desktop: "local",
  native: "available", sharedChange: false,
};
const isolated = {
  ...base, native: "unavailable", virtualization: "available", consent: "granted",
  compatibility: "ready", reboot: "not-needed",
};

test("native user launch wins even if isolation is unavailable", () => {
  for (const target of ["windows-11-x64", "macos-arm64", "macos-x64",
    "ubuntu-24.04-x64", "ubuntu-24.04-arm64", "linux-server-x64"]) {
    const plan = hostPlan({ ...base, target, virtualization: "unavailable" });
    assert.equal(plan.route, "native");
    assert.equal(plan.supported, false);
  }
  assert.equal(hostPlan(isolated).route, "isolated-linux");
  assert.equal(hostPlan({ ...isolated, target: "macos-arm64", desktop: "none", existing: "empty" }).route, "isolated-linux");
});

for (const [reason, patch] of [
  ["unsupported", { target: "windows-11-arm64" }],
  ["unsupported", { target: "ubuntu-22.04-x64" }],
  ["policy", { policy: "managed-block" }],
  ["policy", { policy: undefined }],
  ["not-local", { local: false }],
  ["other-account", { owner: "other" }],
  ["standard-user-required", { account: "admin" }],
  ["remote-only", { desktop: "remote" }],
  ["coexistence", { existing: "copy" }],
  ["coexistence", { existing: "unavailable" }],
  ["shared-approval", { sharedChange: true }],
  ["native-unverified", { native: "unknown" }],
  ["native-unavailable", { target: "linux-server-x64" }],
  ["virtualization", { virtualization: "unavailable" }],
  ["consent-required", { consent: undefined }],
  ["declined", { consent: "declined" }],
  ["compatibility-required", { compatibility: "missing" }],
  ["reboot-required", { reboot: "needed" }],
]) {
  test(`${reason} stops before launch or writes`, async () => {
    let starts = 0;
    const result = await probeHost({ ...isolated, ...patch }, async () => { starts++; });
    assert.equal(result.reason, reason);
    assert.equal(result.supported, false);
    assert.equal(starts, 0);
  });
}

test("mismatched running processes stop before touching a conversation", async () => {
  let closed = 0;
  for (const patch of [{ web: "other" }, { app: "other" }, { elevated: true },
    { mobileOnly: false }, { local: false }, { route: "isolated-linux" }]) {
    await assert.rejects(probeHost(base, async () => ({
      identity: { user: "a", app: "a", web: "a", elevated: false, mobileOnly: true,
        local: true, route: "native", ...patch },
      close() { closed++; },
    })), /host-identity/);
  }
  assert.equal(closed, 6);
});

const linuxOnly = { skip: process.platform !== "linux" || process.arch !== "x64", timeout: 8000 };
const server = { ...base, target: "linux-server-x64", desktop: "none", existing: "empty" };

function scratchFor(t) {
  const scratch = mkdtempSync(join(tmpdir(), "mobile-host-"));
  t.after(() => rmSync(scratch, { recursive: true }));
  return scratch;
}

test("Linux web reload retains a single write without granting live support", linuxOnly, async t => {
  const result = await probeHost(server, () => linuxFixture(scratchFor(t)));
  assert.equal(result.supported, false);
  assert.equal(result.reason, "live-unverified");
});

for (const [label, patch, reason] of [
  ["same numeric id, different app", { boot: "changed" }, /session-replaced/],
  ["replacement session", { startedAt: 1 }, /session-replaced/],
  ["duplicate output", { output: "731\n731\n" }, /terminal-output/],
]) {
  test(`reject ${label} after a real relay reattach`, linuxOnly, async t => {
    await assert.rejects(probeHost(server, async () => {
      const host = await linuxFixture(scratchFor(t));
      const web = await host.connect();
      return { ...host, connect: () => ({ ...web, async reconnect() {
        const next = await web.reconnect();
        return { ...next, async attach(link) { return { ...await next.attach(link), ...patch }; } };
      } }) };
    }), reason);
  });
}

test("lost acknowledgement never repeats a write", linuxOnly, async t => {
  let attempts = 0;
  await assert.rejects(probeHost(server, async () => {
    const host = await linuxFixture(scratchFor(t));
    const web = await host.connect();
    return { ...host, connect: () => ({ ...web, async writeMarker(term) {
      attempts++;
      await web.writeMarker(term);
      throw new Error("reply-lost");
    } }) };
  }), /reply-lost/);
  assert.equal(attempts, 1);
});
