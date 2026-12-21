import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { planConnection } from "../connect/index.mjs";
import { accessFixture } from "./access-fixture.mjs";
import { createHandoff } from "./index.mjs";
import { serveHandoff } from "./local.mjs";
import { fixtureQR } from "./qr.mjs";

function writePbm(filePath, rows, scale = 8, quiet = 4) {
  const size = rows.length;
  const total = (size + quiet * 2) * scale;
  const lines = [`P1`, `${total} ${total}`];
  for (let y = 0; y < size + quiet * 2; y++) {
    const rowBits = [];
    for (let x = 0; x < size + quiet * 2; x++) {
      const inBounds = y >= quiet && y < quiet + size && x >= quiet && x < quiet + size;
      const bit = inBounds && rows[y - quiet][x - quiet] === "1" ? "1" : "0";
      for (let sx = 0; sx < scale; sx++) rowBits.push(bit);
    }
    const line = rowBits.join(" ");
    for (let sy = 0; sy < scale; sy++) lines.push(line);
  }
  fs.writeFileSync(filePath, lines.join("\n") + "\n", "ascii");
}

function makeFixturePlan(route, now = 1_797_552_000_000, overrides = {}, obsOverrides = {}) {
  const selection = "c".repeat(64);
  const access = route === "access";
  const origin = access ? "https://mobile.example" : "https://pc.group.ts.net.example";
  const inspection = {
    selection,
    decision: { status: "verified" },
    facts: {
      mode: "fixture",
      accountVerified: true,
      serviceOwner: "self",
      workOwner: "self",
      platform: "ubuntu-24.04-x64",
      mobile: "current",
      running: true,
      power: "awake",
      network: "online",
    },
  };
  const target = {
    port: 15863,
    owner: "u1",
    phone: "fixture-phone",
    ...(access
      ? { team: "demo.cloudflareaccess.com", audience: "a".repeat(64) }
      : { privateOrigin: origin }),
  };
  const provider = access ? {
    ...accessFixture(origin, "http://127.0.0.1:15863"),
    issuer: "https://demo.cloudflareaccess.com",
    audience: "a".repeat(64),
    upstream: "http://127.0.0.1:15863",
    identitySource: "access-verified-user",
    policy: "single-user-all-paths",
    bypass: false,
    protectedBeforePublish: true,
  } : {
    sharing: "tailnet-only",
    policy: "owner-device-only",
    nameDisclosureAccepted: true,
    pcApp: "connected",
    phoneApp: "connected",
    pcOwner: "u1",
    phoneOwner: "u1",
    deviceApproved: true,
    privatePort: 15864,
    upstream: "http://127.0.0.1:15864",
    directLocal: "denied",
    identitySource: "server-verified-user",
    sharedUser: "denied",
    taggedDevice: "denied",
    clientIdentity: "ignored",
    refusalParity: true,
    independentReview: "approved",
  };
  const plan = planConnection({
    mode: "fixture",
    inspection,
    target,
    now,
    policy: "personal",
    termsAccepted: true,
    address: access ? origin : null,
    intent: access ? "existing" : "new",
    approval: access ? "reuse" : "browser-approved",
    ...overrides,
    observation: {
      mode: "fixture",
      route,
      origin,
      selection,
      phone: "fixture-phone",
      checkedAt: now,
      expiresAt: now + 60_000,
      tls: "trusted",
      scope: "dedicated",
      accessEnforced: true,
      allowedOwners: ["u1"],
      subject: "u1",
      anonymous: "denied",
      otherUser: "denied",
      expiredSession: "denied",
      otherServices: "unchanged",
      ...provider,
      ...obsOverrides,
    },
  });
  return { plan, selection, origin, now };
}

test("Access failures retire the QR and give a specific recovery step", () => {
  const now = 1_797_552_000_000;
  const { tunnel } = accessFixture("https://mobile.example", "http://127.0.0.1:15863");
  const handoff = createHandoff();
  for (const [reason, changes, step] of [
    ["dns-mismatch", { dns: null }, /proxied CNAME/],
    ["wrong-tunnel", { tunnel: { ...tunnel, ingress: [] } }, /ingress/],
    ["tunnel-unconfirmed", { tunnel: null }, /tunnel ID/],
    ["tunnel-error-1033", { tunnel: { ...tunnel, connectors: 0 } }, /connector logs/],
    ["login-redirect-only", { probe: { loginOnly: true } }, /Sign in/],
    ["endpoint-unconfirmed", { probe: null }, /HTTP 200/],
    ["access-unconfirmed", { probe: { unauthenticatedStatus: 200 } }, /Access policy/],
  ]) {
    handoff.update(makeFixturePlan("access", now));
    assert.ok(handoff.read().qr);
    const failed = makeFixturePlan("access", now, {}, changes);
    assert.equal(failed.plan.decision.reason, reason);
    handoff.update(failed);
    const card = handoff.read();
    assert.deepEqual([card.state, card.address, card.qr, card.canCopy, card.connected],
      ["blocked", null, null, false, false]);
    assert.match(card.action, step);
  }
});

test("fixtureQR generates valid scannable QR decoded identically by zbarimg", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omher-qr-decode-"));
  try {
    for (const origin of ["https://mobile.example", "https://pc.group.ts.net.example"]) {
      const rows = fixtureQR(origin);
      assert.equal(rows.length, 29);
      const pbm = path.join(dir, `${origin.replace(/[^a-z0-9]/gi, "_")}.pbm`);
      writePbm(pbm, rows);
      const decoded = execFileSync("zbarimg", ["--quiet", "--raw", pbm], { encoding: "utf8" }).trim();
      assert.equal(decoded, origin);
    }
    assert.throws(() => fixtureQR("https://example.com"), TypeError);
    assert.throws(() => fixtureQR("https://mobile.example/path?token=abc"), TypeError);
    assert.throws(() => fixtureQR("http://mobile.example"), TypeError);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("handoff enforces host-verified confirmation, generation invalidation, and adverse hiding", () => {
  const now = 1_797_552_000_000;
  const handoff = createHandoff({ clock: () => now });
  const { plan, selection, origin } = makeFixturePlan("access", now);

  handoff.update({ plan, selection, mode: "camera", now });
  const first = handoff.read();
  assert.equal(first.address, origin);
  assert.equal(first.connected, false);
  assert.equal(first.qr.length, 29);

  // Guessing from scan or wrong host/origin cannot mark connected.
  assert.equal(handoff.confirm({ generation: first.generation, selection, origin, verifiedByHost: false, now }), false);
  assert.equal(handoff.confirm({ generation: first.generation, selection: "d".repeat(64), origin, verifiedByHost: true, now }), false);
  assert.equal(handoff.confirm({ generation: first.generation, selection, origin: "https://wrong.example", verifiedByHost: true, now }), false);
  assert.equal(handoff.read().connected, false);

  // Switching to private route bumps generation and invalidates prior generation.
  const priv = makeFixturePlan("private", now);
  handoff.update({ plan: priv.plan, selection: priv.selection, mode: "camera", now });
  const second = handoff.read();
  assert.ok(second.generation > first.generation);
  assert.equal(handoff.confirm({ generation: first.generation, selection, origin, verifiedByHost: true, now }), false);
  assert.equal(handoff.confirm({ generation: second.generation, selection: priv.selection, origin: priv.origin, verifiedByHost: true, now }), true);
  assert.equal(handoff.read().connected, true);
  // Connected keeps the address as plain text only: no QR, no copy control.
  assert.equal(handoff.read().qr, null);
  assert.equal(handoff.read().canCopy, false);
  assert.equal(handoff.read().address, priv.origin);
  // Re-applying the same plan keeps the retired state instead of reopening the QR.
  handoff.update({ plan: priv.plan, selection: priv.selection, mode: "camera", now });
  assert.equal(handoff.read().connected, true);
  assert.equal(handoff.read().qr, null);
  assert.equal(handoff.read().canCopy, false);

  // Connection app not ready hides address & QR completely.
  const unready = makeFixturePlan("private", now, {}, { phoneApp: "offline" });
  handoff.update({ plan: unready.plan, selection: unready.selection, mode: "camera", now });
  assert.equal(handoff.read().address, null);
  assert.equal(handoff.read().qr, null);
  assert.equal(handoff.read().state, "user");
});

test("serveHandoff restricts methods, headers, and exposes only sanitized state", async t => {
  const now = 1_797_552_000_000;
  const handoff = createHandoff({ clock: () => now });
  const { plan, selection } = makeFixturePlan("access", now);
  handoff.update({ plan, selection, mode: "camera", now });

  const local = await serveHandoff(handoff.read, 15863);
  t.after(local.close);

  const html = await fetch(local.url);
  assert.equal(html.status, 200);
  assert.equal(html.headers.get("cache-control"), "no-store");
  assert.match(html.headers.get("content-security-policy"), /default-src 'self'/);

  const post = await fetch(local.url + "state", { method: "POST" });
  assert.equal(post.status, 403);

  const cross = await fetch(local.url + "state", { headers: { "sec-fetch-site": "cross-site" } });
  assert.equal(cross.status, 403);

  const stateRes = await fetch(local.url + "state");
  assert.equal(stateRes.status, 200);
  const body = await stateRes.text();
  assert.equal(body.includes(selection), false);
  assert.equal(JSON.parse(body).address, "https://mobile.example");
});
