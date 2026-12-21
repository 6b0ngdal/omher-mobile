import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { chromium } from "@playwright/test";
import { planConnection } from "../connect/index.mjs";
import { accessFixture } from "./access-fixture.mjs";
import { createHandoff } from "./index.mjs";
import { serveHandoff } from "./local.mjs";

function buildPlan(route, now = 1_797_552_000_000, overrides = {}, obsOverrides = {}) {
  const selection = "e".repeat(64);
  const access = route === "access";
  const origin = access ? "https://mobile.example" : "https://pc.group.ts.net.example";
  const inspection = {
    selection,
    decision: { status: "verified" },
    facts: {
      mode: "fixture", accountVerified: true, serviceOwner: "self", workOwner: "self",
      platform: "ubuntu-24.04-x64", mobile: "current", running: true, power: "awake", network: "online",
    },
  };
  const target = {
    port: 15863, owner: "u1", phone: "fixture-phone",
    ...(access ? { team: "demo.cloudflareaccess.com", audience: "a".repeat(64) } : { privateOrigin: origin }),
  };
  const provider = access ? {
    ...accessFixture(origin, "http://127.0.0.1:15863"),
    issuer: "https://demo.cloudflareaccess.com", audience: "a".repeat(64),
    upstream: "http://127.0.0.1:15863", identitySource: "access-verified-user",
    policy: "single-user-all-paths", bypass: false, protectedBeforePublish: true,
  } : {
    sharing: "tailnet-only", policy: "owner-device-only", nameDisclosureAccepted: true,
    pcApp: "connected", phoneApp: "connected", pcOwner: "u1", phoneOwner: "u1", deviceApproved: true,
    privatePort: 15864, upstream: "http://127.0.0.1:15864", directLocal: "denied",
    identitySource: "server-verified-user", sharedUser: "denied", taggedDevice: "denied",
    clientIdentity: "ignored", refusalParity: true, independentReview: "approved",
  };
  return {
    selection,
    origin,
    plan: planConnection({
      mode: "fixture", inspection, target, now, policy: "personal", termsAccepted: true,
      address: access ? origin : null, intent: access ? "existing" : "new",
      approval: access ? "reuse" : "browser-approved",
      ...overrides,
      observation: {
        mode: "fixture", route, origin, selection, phone: "fixture-phone",
        checkedAt: now, expiresAt: now + 60_000, tls: "trusted", scope: "dedicated",
        accessEnforced: true, allowedOwners: ["u1"], subject: "u1", anonymous: "denied",
        otherUser: "denied", expiredSession: "denied", otherServices: "unchanged",
        ...provider, ...obsOverrides,
      },
    }),
  };
}

function decodePng(file) {
  try {
    return execFileSync("zbarimg", ["--quiet", "--raw", file], { encoding: "utf8" }).trim();
  } catch (err) {
    // zbarimg exits 4 when the image holds no barcode; anything else is a real failure.
    if (err.status === 4) return null;
    throw err;
  }
}

const now = 1_797_552_000_000;
const sizes = [[390, 844], [1440, 900]];
const schemes = ["light", "dark"];

test("every captured QR state decodes to the shown address; connected retires QR and copy", async t => {
  const keep = process.env.OMHER_HANDOFF_SHOT_DIR;
  const shotDir = keep ?? fs.mkdtempSync(path.join(os.tmpdir(), "omher-handoff-shot-"));
  if (keep) fs.mkdirSync(shotDir, { recursive: true });
  else t.after(() => fs.rmSync(shotDir, { recursive: true, force: true }));
  const receipts = [];

  const browser = await chromium.launch();
  t.after(() => browser.close());

  async function open(url, width, height, colorScheme) {
    const context = await browser.newContext({
      viewport: { width, height },
      colorScheme,
      reducedMotion: "reduce",
      permissions: ["clipboard-read", "clipboard-write"],
    });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", err => errors.push(err.message));
    await page.goto(url);
    return { context, page, errors };
  }

  async function capture(page, name) {
    await page.evaluate(() => document.fonts.ready);
    const file = path.join(shotDir, name);
    await page.screenshot({ path: file, fullPage: true });
    return { file, decoded: decodePng(file) };
  }

  for (const route of ["access", "private"]) {
    const handoff = createHandoff({ clock: () => now });
    const { plan, selection, origin } = buildPlan(route, now);
    handoff.update({ plan, selection, mode: "camera", now });
    assert.equal(handoff.read().address, origin);
    const local = await serveHandoff(handoff.read, 15864);

    try {
      for (const [width, height] of sizes) {
        for (const colorScheme of schemes) {
          const { context, page, errors } = await open(local.url, width, height, colorScheme);
          await page.locator("#qr-svg rect").first().waitFor();
          const shown = (await page.locator("#address").textContent()).trim();
          assert.equal(shown, origin);

          // The full-page capture is decoded independently and must equal the card's visible address.
          const name = `task-14-r2-${route}-${width}-${colorScheme}.png`;
          const { decoded } = await capture(page, name);
          assert.equal(decoded, shown, name);
          receipts.push({ file: name, route, state: "qr", decoded, shown });

          // One instruction: the title asks for the camera; the supporting line does not repeat it.
          assert.equal(await page.locator("#guide-row").count(), 0);
          assert.equal(await page.locator("#phone-glyph").isVisible(), true);
          const hint = (await page.locator("#hint").textContent()).trim();
          assert.doesNotMatch(hint, /scan|camera/i);
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);

          // Copy button: 44px target, fixed geometry after click, copy never means connected.
          const btn = page.locator("#copy-btn");
          const beforeBox = await btn.boundingBox();
          assert.ok(beforeBox.height >= 44);
          assert.equal(await page.evaluate(() => document.getAnimations().length), 0);
          await btn.click();
          await page.getByText("Copied", { exact: true }).waitFor();
          const afterBox = await btn.boundingBox();
          for (const key of ["x", "y", "width", "height"]) {
            assert.equal(Math.round(afterBox[key]), Math.round(beforeBox[key]), key);
          }
          assert.equal(handoff.read().connected, false);

          // 320px at 200% text size has zero horizontal overflow.
          await page.setViewportSize({ width: 320, height: 844 });
          await page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > 320), false);
          assert.deepEqual(errors, []);
          await context.close();
        }
      }

      // Host-verified confirmation retires the QR and copy control; the address stays as plain text.
      const card = handoff.read();
      assert.equal(handoff.confirm({ generation: card.generation, selection, origin, verifiedByHost: true, now }), true);
      for (const [width, height] of sizes) {
        for (const colorScheme of schemes) {
          const { context, page, errors } = await open(local.url, width, height, colorScheme);
          await page.getByText("Your phone is connected to this PC", { exact: true }).waitFor();
          assert.equal(await page.locator("#qr-block").isHidden(), true);
          assert.equal(await page.locator("#copy-row").isHidden(), true);
          assert.equal(await page.locator("#copy-btn").isVisible(), false);
          assert.equal(await page.locator("#phone-glyph").isVisible(), false);
          assert.equal(await page.locator("#address").isVisible(), true);
          assert.equal((await page.locator("#address").textContent()).trim(), origin);
          assert.equal(await page.locator("#address").getAttribute("data-plain"), "");
          assert.equal((await page.locator("#action").textContent()).trim(), "Check the home screen on your phone.");
          const name = `task-14-r2-${route}-${width}-${colorScheme}-connected.png`;
          const { decoded } = await capture(page, name);
          assert.equal(decoded, null, name);
          receipts.push({ file: name, route, state: "connected", decoded, shown: origin });
          assert.deepEqual(errors, []);
          await context.close();
        }
      }

      // Adverse states hide QR, address and copy, and leave one cause and one next action.
      const adverse = route === "access"
        ? [
          ["cancelled", buildPlan(route, now, { approval: "cancelled" }), "Phone connection cancelled"],
          ["dns", buildPlan(route, now, {}, { dns: null }), "DNS target not verified"],
        ]
        : [["app-unready", buildPlan(route, now, {}, { phoneApp: "offline" }), "Check Tailscale on both devices"]];
      for (const [label, bad, title] of adverse) {
        handoff.update({ plan: bad.plan, selection: bad.selection, mode: "camera", now });
        const { context, page, errors } = await open(local.url, 390, 844, "dark");
        await page.getByText(title, { exact: true }).waitFor();
        assert.equal(await page.locator("#qr-block").isHidden(), true);
        assert.equal(await page.locator("#address-block").isHidden(), true);
        const name = `task-14-r2-${route}-390-dark-${label}.png`;
        const { decoded } = await capture(page, name);
        assert.equal(decoded, null, name);
        receipts.push({ file: name, route, state: label, decoded, shown: null });
        assert.deepEqual(errors, []);
        await context.close();
      }
    } finally {
      await local.close();
    }
  }

  if (keep) fs.writeFileSync(path.join(shotDir, "receipts.json"), JSON.stringify(receipts, null, 2) + "\n");
});
