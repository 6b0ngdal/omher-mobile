import assert from "node:assert/strict";
import { targetsB } from "../fixtures/matrix.mjs";
import { hostPlan } from "../../../setup/hosts/contract.mjs";
import { probeHost } from "../../../setup/hosts/probes/session.mjs";
import { linuxFixture } from "../../../setup/hosts/probes/linux-fixture.mjs";

const user = {
  target: "linux-server-x64", account: "standard", owner: "current", desktop: "none",
  policy: "allowed", local: true, existing: "empty", sharedChange: false, native: "available",
};

export async function run(context) {
  assert.equal(context.mode, "fixture");
  let checks = 0;
  for (const target of targetsB) {
    const plan = hostPlan({ ...user, target });
    assert.equal(plan.route, "native");
    assert.equal(plan.supported, false);
    checks++;
  }
  for (const [patch, reason] of [
    [{ policy: "blocked" }, "policy"],
    [{ owner: "other" }, "other-account"],
    [{ target: "macos-arm64", native: "unavailable", virtualization: "unavailable" }, "virtualization"],
    [{ target: "windows-11-x64", native: "unavailable", virtualization: "available", consent: "declined" }, "declined"],
    [{ target: "windows-11-arm64" }, "unsupported"],
  ]) {
    const blocked = await probeHost({ ...user, ...patch }, () => assert.fail("unexpected launch"));
    assert.equal(blocked.reason, reason);
    checks++;
  }
  if (process.platform !== "linux" || process.arch !== "x64") return { status: "unverified", checks };
  await context.releasePorts();
  const result = await probeHost(user, () => linuxFixture(context.scratch));
  assert.equal(result.supported, false);
  return { status: "pass", checks: checks + result.checks };
}
