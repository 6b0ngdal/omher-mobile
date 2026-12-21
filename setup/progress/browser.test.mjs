import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { createFixture } from "../../scripts/first-run/fixtures/matrix.mjs";
import { openJourney } from "../journey.mjs";
import { createProgress } from "./index.mjs";
import { serveProgress } from "./local.mjs";

test("the history control stays put and the action mark scales with text", async t => {
  const progress = createProgress();
  const local = await serveProgress(progress.read);
  t.after(local.close);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const event = { version: 1, attempt: 1, sequence: 3, stage: "account", status: "user", next: "connect-account" };
  progress.update({ event });
  const pages = [];
  for (const width of [390, 1440]) {
    const page = await browser.newPage({
      viewport: { width, height: 844 }, reducedMotion: "reduce",
      colorScheme: width === 390 ? "dark" : "light",
    });
    page.setDefaultTimeout(5000);
    await page.goto(local.url);
    await page.getByText(progress.read().action, { exact: true }).waitFor();
    await page.evaluate(() => document.fonts.ready);
    const control = page.locator("summary");
    const box = await control.boundingBox();
    assert.ok(box.height >= 44);
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await page.locator("details[open]").waitFor();
    assert.equal(await page.evaluate(() => document.getAnimations().length), 0);
    assert.deepEqual(await control.boundingBox(), box);
    await page.keyboard.press("Escape");
    await page.locator("details:not([open])").waitFor();
    assert.equal(await control.evaluate(el => el === document.activeElement), true);
    pages.push({ page, control, box });
  }
  progress.update({ event: { ...event, sequence: 4, status: "waiting", next: "wait" } });
  for (const { page, control, box } of pages) {
    await page.getByText(progress.read().action, { exact: true }).waitFor();
    assert.deepEqual(await control.boundingBox(), box);
    await page.setViewportSize({ width: 320, height: 844 });
    await page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
    const metrics = await page.locator("#action").evaluate(el => ({
      mark: parseFloat(getComputedStyle(el, "::before").width),
      size: parseFloat(getComputedStyle(el).fontSize),
      width: document.documentElement.scrollWidth,
    }));
    assert.ok(metrics.mark >= metrics.size);
    assert.equal(metrics.width, 320);
  }
});

test("a card reopened from the journey handover event shows the handover prompt and clears on resume", async t => {
  const parent = fileURLToPath(new URL("../../.omo/scratch", import.meta.url));
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const scratch = fs.mkdtempSync(join(parent, "progress-browser-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const shotDir = process.env.OMHER_PROGRESS_SHOT_DIR;
  if (shotDir) fs.mkdirSync(shotDir, { recursive: true, mode: 0o700 });

  const { dir, home, state } = createFixture({ scratch, now: () => 1_797_552_000_000 }, "both-standard");
  const host = {
    machine: "fixture-pc", account: "u1", admin: false, writable: true, canExecute: true,
    system: { uid: fs.statSync(home).uid, platform: "linux", distribution: "ubuntu", version: "24.04", arch: "x64", supported: true },
    jobs: 1, workOwner: state.owner, power: "awake", network: "online", desktop: "none",
    conflict: false, profileDeleted: false,
    service: { state: "absent" },
  };
  const request = {
    fixture: true, execution: "local", target: "pc", destination: host.machine,
    profile: "default", account: host.account, home, workdir: join(dir, "work"),
    targetVersion: "1.10.0", observe: () => host,
  };

  const first = openJourney(request, () => 1_797_552_000_000);
  let paused;
  try {
    const started = first.advance(first.view().event, "start");
    paused = first.advance(started, "handover");
  } finally {
    first.close();
  }
  assert.equal(paused.next, "continue-outside-mobile");

  // Reopen a separate progress card from the saved event alone, with no transient override.
  const progress = createProgress();
  progress.update({ event: paused });
  const local = await serveProgress(progress.read);
  t.after(local.close);
  const browser = await chromium.launch();
  t.after(() => browser.close());

  const expectedHandover = "Repeat setup with an AI outside Mobile";
  const expectedResumed = "No action needed";
  const cases = [
    { label: "390-dark", width: 390, height: 844, colorScheme: "dark", zoom: null },
    { label: "390-light", width: 390, height: 844, colorScheme: "light", zoom: null },
    { label: "1440-light", width: 1440, height: 900, colorScheme: "light", zoom: null },
    { label: "1440-dark", width: 1440, height: 900, colorScheme: "dark", zoom: null },
    { label: "320-200-dark", width: 320, height: 844, colorScheme: "dark", zoom: "200%" },
    { label: "320-200-light", width: 320, height: 844, colorScheme: "light", zoom: "200%" },
  ];

  const opened = [];
  for (const item of cases) {
    const context = await browser.newContext({
      viewport: { width: item.width, height: item.height },
      colorScheme: item.colorScheme,
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", err => errors.push(err.message));
    await page.goto(local.url);
    if (item.zoom) {
      await page.evaluate(size => { document.documentElement.style.fontSize = size; }, item.zoom);
    }
    await page.getByText(expectedHandover, { exact: true }).waitFor();
    await page.evaluate(() => document.fonts.ready);
    const state = await page.evaluate(() => ({
      state: document.querySelector("section").dataset.state,
      title: document.querySelector("h1").textContent,
      count: document.querySelector("#count").textContent,
      hint: document.querySelector("#hint").textContent,
      action: document.querySelector("#action").textContent,
      scrollWidth: document.documentElement.scrollWidth,
      summaryHeight: document.querySelector("summary").getBoundingClientRect().height,
      mark: parseFloat(getComputedStyle(document.querySelector("#action"), "::before").width),
      fontSize: parseFloat(getComputedStyle(document.querySelector("#action")).fontSize),
    }));
    assert.equal(state.state, "user", item.label);
    assert.equal(state.title, "Prepare tools · Your turn", item.label);
    assert.equal(state.count, "0/5 checked", item.label);
    assert.equal(state.hint, "", item.label);
    assert.equal(state.action, expectedHandover, item.label);
    assert.equal(state.scrollWidth, item.width, item.label);
    assert.ok(state.summaryHeight >= 44, item.label);
    assert.ok(state.mark >= state.fontSize, item.label);
    assert.deepEqual(errors, [], item.label);
    if (shotDir) {
      await page.screenshot({ path: join(shotDir, `task-13-r4-${item.label}-handover.png`), fullPage: true });
    }
    opened.push({ ...item, context, page, errors });
  }

  // Resume from outside Mobile: the journey advances prepare to verified and the handover prompt clears.
  host.service = { owner: state.owner, state: "running", version: "1.10.0" };
  const second = openJourney(request, () => 1_797_552_005_000);
  let verified;
  try {
    const running = second.advance(second.view().event, "start");
    verified = second.advance(running, "verify", "b".repeat(64));
  } finally {
    second.close();
  }
  progress.update({ event: verified });

  for (const item of opened) {
    await item.page.getByText(expectedResumed, { exact: true }).waitFor();
    await item.page.evaluate(() => document.fonts.ready);
    const state = await item.page.evaluate(() => ({
      state: document.querySelector("section").dataset.state,
      title: document.querySelector("h1").textContent,
      count: document.querySelector("#count").textContent,
      hint: document.querySelector("#hint").textContent,
      action: document.querySelector("#action").textContent,
      scrollWidth: document.documentElement.scrollWidth,
    }));
    assert.equal(state.state, "verified", item.label);
    assert.equal(state.title, "Prepare tools · Verified", item.label);
    assert.equal(state.count, "1/5 checked", item.label);
    assert.equal(state.hint, "Next: Link account", item.label);
    assert.equal(state.action, expectedResumed, item.label);
    assert.equal(state.scrollWidth, item.width, item.label);
    assert.deepEqual(item.errors, [], item.label);
    if (shotDir) {
      await item.page.screenshot({ path: join(shotDir, `task-13-r4-${item.label}-resumed.png`), fullPage: true });
    }
    await item.context.close();
  }
});
