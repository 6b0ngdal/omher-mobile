import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { planConnection } from "../../../setup/connect/index.mjs";
import { accessFixture } from "../../../setup/handoff/access-fixture.mjs";
import { createHandoff } from "../../../setup/handoff/index.mjs";
import { serveHandoff } from "../../../setup/handoff/local.mjs";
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
      system: {
        platform: "linux", distribution: "ubuntu", version: "24.04",
        arch: "x64", supported: true, uid: fs.statSync(home).uid,
      },
    }),
  });
}

function makeRequest(ctx, inspection, route, override = {}, obsOverride = {}) {
  const [port, privatePort] = ctx.ports;
  const now = ctx.now();
  const access = route === "access";
  const origin = access ? "https://mobile.example" : "https://pc.group.ts.net.example";
  const target = {
    port, owner: "u1", phone: "fixture-phone",
    ...(access
      ? { team: "demo.cloudflareaccess.com", audience: "a".repeat(64) }
      : { privateOrigin: origin }),
  };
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
    ...override,
    observation: {
      mode: "fixture", route, origin, selection: inspection.selection, phone: "fixture-phone",
      checkedAt: now, expiresAt: now + 60_000, tls: "trusted", scope: "dedicated",
      accessEnforced: true, allowedOwners: ["u1"], subject: "u1", anonymous: "denied",
      otherUser: "denied", expiredSession: "denied", otherServices: "unchanged",
      ...provider,
      ...obsOverride,
    },
  };
}

export async function run(ctx) {
  if (ctx.mode !== "fixture") return { status: "unverified", checks: 1 };
  let time = ctx.now();
  const handoff = createHandoff({ clock: () => time });
  await ctx.releasePorts();
  const local = await serveHandoff(handoff.read, ctx.ports[0]);
  let checks = 0;

  try {
    for (const route of ["access", "private"]) {
      const fixture = createFixture(ctx, "mobile-current-standard");
      const before = snapshot(fixture.dir);
      const inspection = inspect(fixture);
      const request = makeRequest(ctx, inspection, route);
      const plan = planConnection(request);
      assert.equal(plan.enabled, false);
      assert.equal(plan.handoff, null);
      assert.ok(plan.simulation);
      checks++;

      // 1. Valid fixture simulation renders clean HTTPS origin + 29x29 QR, never connected yet.
      handoff.update({ plan, selection: inspection.selection, mode: "camera", now: time });
      const card = handoff.read();
      assert.equal(card.address, plan.simulation.origin);
      assert.equal(card.connected, false);
      assert.equal(card.needsUserCheck, true);
      assert.equal(card.qr.length, 29);
      assert.ok(card.qr.every(row => row.length === 29 && /^[01]+$/.test(row)));
      checks++;

      // Local server serves card HTML and sanitized JSON state with zero secret/work leakage.
      assert.equal((await fetch(local.url)).status, 200);
      const stateRes = await fetch(local.url + "state");
      assert.equal(stateRes.status, 200);
      const rawBody = await stateRes.text();
      for (const forbidden of [inspection.selection, "bot-u1", "bot-u2", "keep-731", "users/", "token"]) {
        assert.equal(rawBody.includes(forbidden), false);
      }
      assert.deepEqual(JSON.parse(rawBody), card);
      checks++;

      // 2. Non-host confirmations (static QR scan guess, wrong PC, wrong origin) must never connect.
      const gen1 = card.generation;
      assert.equal(handoff.confirm({
        generation: gen1, selection: inspection.selection, origin: card.address,
        verifiedByHost: false, now: time,
      }), false);
      assert.equal(handoff.confirm({
        generation: gen1, selection: "0".repeat(64), origin: card.address,
        verifiedByHost: true, now: time,
      }), false);
      assert.equal(handoff.confirm({
        generation: gen1, selection: inspection.selection, origin: "https://other.example",
        verifiedByHost: true, now: time,
      }), false);
      assert.equal(handoff.read().connected, false);
      checks++;

      // 3. Fallback modes (no-camera, same-device, headless) omit QR while preserving visible address.
      for (const fallback of ["no-camera", "same-device", "headless"]) {
        handoff.update({ plan, selection: inspection.selection, mode: fallback, now: time });
        const fbCard = handoff.read();
        assert.equal(fbCard.qr, null);
        assert.equal(fbCard.address, plan.simulation.origin);
        assert.equal(fbCard.canCopy, true);
        assert.equal(fbCard.connected, false);
        checks++;
      }

      // 4. Refreshing to a new origin/expiry bumps generation; stale generation confirmation fails.
      const refreshedPlan = planConnection(makeRequest(
        ctx, inspection, route, {},
        { expiresAt: time + 120_000 },
      ));
      handoff.update({ plan: refreshedPlan, selection: inspection.selection, mode: "camera", now: time });
      const gen2 = handoff.read().generation;
      assert.ok(gen2 > gen1);
      assert.equal(handoff.confirm({
        generation: gen1, selection: inspection.selection, origin: refreshedPlan.simulation.origin,
        verifiedByHost: true, now: time,
      }), false);
      assert.equal(handoff.read().connected, false);
      checks++;

      // 5. Verified host signal on current generation transitions to connected.
      assert.equal(handoff.confirm({
        generation: gen2, selection: inspection.selection, origin: refreshedPlan.simulation.origin,
        verifiedByHost: true, now: time,
      }), true);
      assert.equal(handoff.read().connected, true);
      assert.equal(handoff.read().state, "verified");
      checks++;

      // 5b. Once connected the QR and copy control are retired; the address remains as plain text.
      assert.equal(handoff.read().qr, null);
      assert.equal(handoff.read().canCopy, false);
      assert.equal(handoff.read().address, refreshedPlan.simulation.origin);
      handoff.update({ plan: refreshedPlan, selection: inspection.selection, mode: "camera", now: time });
      assert.equal(handoff.read().connected, true);
      assert.equal(handoff.read().qr, null);
      checks++;

      // 6. Adverse plans hide address and QR and block confirmation.
      const adverseCases = [
        makeRequest(ctx, inspection, route, { approval: "cancelled" }),
        makeRequest(ctx, inspection, route, { mode: "local" }),
        makeRequest(ctx, inspection, route, { now: time + 60_000 }),
        makeRequest(ctx, inspection, route, {}, { accessEnforced: false }),
        ...(route === "private"
          ? [makeRequest(ctx, inspection, route, {}, { phoneApp: "offline" })]
          : [makeRequest(ctx, inspection, route, { address: "https://mobile.example/login?token=1" })]),
      ];
      for (const badReq of adverseCases) {
        const badPlan = planConnection(badReq);
        handoff.update({ plan: badPlan, selection: inspection.selection, mode: "camera", now: time });
        const badCard = handoff.read();
        assert.equal(badCard.address, null);
        assert.equal(badCard.qr, null);
        assert.equal(badCard.canCopy, false);
        assert.equal(badCard.connected, false);
        assert.equal(handoff.confirm({
          generation: badCard.generation, selection: inspection.selection,
          origin: plan.simulation.origin, verifiedByHost: true, now: time,
        }), false);
        checks++;
      }

      // 7. Expiry after display invalidates the active card and rejects late confirmation.
      handoff.update({ plan, selection: inspection.selection, mode: "camera", now: time });
      const liveGen = handoff.read().generation;
      assert.equal(handoff.expire(time + 60_000), true);
      assert.equal(handoff.read().address, null);
      assert.equal(handoff.read().qr, null);
      assert.equal(handoff.confirm({
        generation: liveGen, selection: inspection.selection, origin: plan.simulation.origin,
        verifiedByHost: true, now: time + 60_000,
      }), false);
      checks++;

      assert.deepEqual(differences(before, snapshot(fixture.dir)), []);
      checks++;
    }

    return { status: "pass", checks };
  } finally {
    await local.close();
  }
}
