import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { planConnection } from "../../../setup/connect/index.mjs";
import { accessFixture } from "../../../setup/handoff/access-fixture.mjs";
import { inspectHost } from "../../../setup/inspect.mjs";
import { createFixture, differences, snapshot } from "../fixtures/matrix.mjs";

function inspect({ dir, home, state }) {
  return inspectHost({
    fixture: true, home, workdir: join(dir, "work"), execution: "local", target: "pc",
    destination: "fixture-pc", account: "u1", profile: "default", targetVersion: "1.10.0",
    observe: () => ({
      machine: "fixture-pc", account: "u1", admin: state.admin, writable: state.writable,
      canExecute: true, power: "awake", network: "online", desktop: "none",
      jobs: 1, workOwner: state.owner, conflict: state.conflict, profileDeleted: state.profileDeleted,
      service: { owner: state.owner, state: "running", version: state.mobile },
      system: { platform: "linux", distribution: "ubuntu", version: "24.04",
        arch: "x64", supported: true, uid: fs.statSync(home).uid },
    }),
  });
}

function scenario(ctx, inspection, route) {
  const [port, privatePort] = ctx.ports;
  const now = ctx.now();
  const access = route === "access";
  const origin = access ? "https://mobile.example" : "https://pc.group.ts.net.example";
  const target = { port, owner: "u1", phone: "fixture-phone", ...(access
    ? { team: "demo.cloudflareaccess.com", audience: "a".repeat(64) }
    : { privateOrigin: origin }) };
  const provider = access ? {
    ...accessFixture(origin, `http://127.0.0.1:${port}`),
    issuer: "https://demo.cloudflareaccess.com", audience: "a".repeat(64),
    upstream: `http://127.0.0.1:${port}`, identitySource: "access-verified-user",
    policy: "single-user-all-paths", bypass: false, protectedBeforePublish: true,
  } : {
    sharing: "tailnet-only", policy: "owner-device-only", nameDisclosureAccepted: true,
    pcApp: "connected", phoneApp: "connected", pcOwner: "u1", phoneOwner: "u1", deviceApproved: true,
    privatePort, upstream: `http://127.0.0.1:${privatePort}`, directLocal: "denied",
    identitySource: "server-verified-user", sharedUser: "denied", taggedDevice: "denied",
    clientIdentity: "ignored", refusalParity: true, independentReview: "approved",
  };
  return {
    mode: ctx.mode, inspection, target, now, policy: "personal", termsAccepted: true,
    address: access ? origin : null, intent: access ? "existing" : "new",
    approval: access ? "reuse" : "browser-approved",
    observation: {
      mode: "fixture", route, origin, selection: inspection.selection, phone: "fixture-phone",
      checkedAt: now, expiresAt: now + 60_000, tls: "trusted", scope: "dedicated",
      accessEnforced: true, allowedOwners: ["u1"], subject: "u1", anonymous: "denied",
      otherUser: "denied", expiredSession: "denied", otherServices: "unchanged", ...provider,
    },
  };
}

// Virtual phone only. Neither provider is contacted. Only a successful
// simulation can select the synthetic account's list; no commands are run.
function phone(fixture, request) {
  const result = planConnection(request);
  assert.equal(result.enabled, false);
  assert.equal(result.handoff, null);
  assert.notEqual(result.decision.status, "verified");
  if (!result.simulation) {
    const output = JSON.stringify(result);
    for (const value of ["bot-u1", "bot-u2", "keep-731", "unfinished fixture",
      request.observation.origin, request.observation.phone, request.inspection.selection]) {
      assert.equal(output.includes(value), false);
    }
    return { reason: result.decision.reason, bots: [] };
  }
  assert.deepEqual(result.simulation, {
    route: request.observation.route, origin: request.observation.origin, expiresAt: request.now + 60_000,
  });
  const subject = request.observation.subject;
  assert.ok(["u1", "u2"].includes(subject));
  const user = JSON.parse(fs.readFileSync(join(fixture.dir, "users", subject, "identity.json"), "utf8"));
  return { reason: "simulation", bots: [user.bot.id] };
}

function exercise(ctx) {
  let checks = 0;
  for (const route of ["access", "private"]) {
    const fixture = createFixture(ctx, "mobile-current-standard");
    const before = snapshot(fixture.dir);
    const request = scenario(ctx, inspect(fixture), route);
    assert.deepEqual(phone(fixture, request), { reason: "simulation", bots: ["bot-u1"] });
    checks++;
    const failures = [
      ["cancelled", { approval: "cancelled" }],
      ["declined-cost", { approval: "declined-cost" }],
      ["declined-policy", { approval: "declined-policy" }],
      ["company-restriction", { policy: "denied" }],
      ["other-owner", {}, { subject: "u2" }],
      ["other-owner", {}, { allowedOwners: ["u1", "u2"] }],
      ["expired", { now: request.observation.expiresAt }],
      ["wrong-target", {}, { selection: "0".repeat(64) }],
      ["unprotected", {}, { accessEnforced: false }],
      ["unprotected", {}, { tls: "warning" }],
      ["denial-unconfirmed", {}, { anonymous: "allowed" }],
      ["service-conflict", {}, { otherServices: "changed" }],
      [route === "private" ? "identity-unconfirmed" : "access-unconfirmed", {}, { identitySource: "client-header" }],
      [route === "private" ? "security-review" : "provider-unverified", { mode: "local" }],
      ...(route === "private" ? [
        ["review-required", {}, { independentReview: "pending" }],
        ["entrance-unconfirmed", {}, { directLocal: "allowed" }],
        ["device-unconfirmed", {}, { phoneApp: "offline" }],
      ] : [
        ["wrong-application", {}, { audience: "b".repeat(64) }],
        ["access-unconfirmed", {}, { bypass: true }],
        ["invalid-address", { address: "http://mobile.example" }],
      ]),
    ];
    for (const [reason, change, observed] of failures) {
      const actual = phone(fixture, { ...request, ...change, observation: { ...request.observation, ...observed } });
      assert.deepEqual(actual, { reason, bots: [] });
      checks++;
    }
    assert.deepEqual(differences(before, snapshot(fixture.dir)), []);
    checks++;
  }
  return checks;
}

// A separate service must still answer on the same established connection
// after both scenarios. The runner's two reserved slots remain untouched.
export async function run(ctx) {
  if (ctx.mode !== "fixture") return { status: "unverified", checks: 1 };
  const service = createServer(socket => socket.pipe(socket));
  let client;
  try {
    service.listen(0, "127.0.0.1");
    await once(service, "listening");
    client = connect(service.address().port, "127.0.0.1");
    await once(client, "connect");
    const ping = async marker => {
      const answer = once(client, "data", { signal: AbortSignal.timeout(3000) });
      client.write(marker);
      const [bytes] = await answer;
      assert.equal(bytes.toString(), marker);
    };
    await ping("a");
    const checks = exercise(ctx);
    await ping("b");
    return { status: "pass", checks: checks + 1 };
  } finally {
    client?.destroy();
    if (service.listening) await new Promise(resolve => service.close(resolve));
  }
}
