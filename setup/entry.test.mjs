import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { GUIDE, startSetup, steps } from "./entry.mjs";
import { createProgress } from "./progress/index.mjs";
import { differences, snapshot } from "../scripts/first-run/fixtures/matrix.mjs";
import { bundle, scenario } from "../scripts/first-run/cases/lifecycle.mjs";

const latest = "1.10.0";
const older = "1.9.9";
const tool = { id: "codex-cli", onTarget: true, canRun: true, insideMobile: false };

const omo = resolve(import.meta.dirname, "../.omo");

// runSetup accepts fixture stores only under this checkout's .omo/scratch
// tree (and the QA runner's own folders). Each test gets a private folder
// there, whatever TMPDIR is.
function pc(t, target = "ubuntu-24.04-x64", parent = join(omo, "scratch")) {
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const scratch = fs.mkdtempSync(join(parent, "entry-"));
  t.after(() => fs.rmSync(scratch, { recursive: true }));
  const ctx = { scratch, now: () => Date.UTC(2026, 11, 18), mode: "fixture" };
  const fixture = scenario(ctx, target);
  fixture.ask = (version, extra = {}) => startSetup({
    guide: GUIDE, tool, mode: "fixture", request: { ...fixture.request, targetVersion: version },
    probe: fixture.probe, host: fixture.host, now: ctx.now, ...bundle(target, version), ...extra,
  });
  return fixture;
}

const shape = result => [result.step, result.status, result.reason, result.next];

test("outside fixture mode the entry and its command stop before reading anything", async () => {
  const result = await startSetup({ guide: GUIDE, tool, request: { get home() { throw new Error("read"); } } });
  assert.deepEqual(shape(result), ["guide", "unverified", "official-unverified", "stop"]);
  assert.deepEqual([result.setup.reason, result.live, result.supported], ["official-unverified", "unverified", false]);
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("entry.mjs", import.meta.url))], {
    encoding: "utf8", timeout: 8000, env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: tmpdir() },
  });
  assert.equal(child.status, 1);
  assert.equal(JSON.parse(child.stderr).reason, "official-unverified");
});

test("gates report in guide order and change nothing", async t => {
  const fixture = pc(t);
  const before = snapshot(fixture.dir);
  // Several problems at once: the earliest step in the guide wins.
  const both = await fixture.ask(latest, { guide: "bongdal-pocket-install-agent/0", tool: { ...tool, onTarget: false } });
  assert.deepEqual(shape(both), ["guide", "user", "guide-unread", "read-guide"]);
  const cases = [
    [{ tool: { ...tool, onTarget: false }, answers: { token: "x" } }, "pc", "read-only-tool"],
    [{ tool: { ...tool, id: "Not A Name" } }, "pc", "tool-unnamed"],
    [{ tool: { ...tool, password: "x" } }, "runner", "secret-refused"],
    [{ request: { ...fixture.request, apiKey: "x" } }, "runner", "secret-refused"],
    [{ tool: { ...tool, command: "sh" } }, "runner", "unknown-option"],
    [{ answers: { restart: "now", force: true } }, "runner", "unknown-option"],
    [{ progress: {} }, "runner", "unknown-option"],
    [{ operation: "remove" }, "runner", "scope"],
    [{ answers: { restart: "yes" } }, "ask", "invalid-answer"],
  ];
  for (const [extra, step, reason] of cases) {
    const result = await fixture.ask(latest, extra);
    assert.deepEqual([result.step, result.reason, result.setup], [step, reason, null], reason);
  }
  assert.deepEqual(differences(before, snapshot(fixture.dir)), []);
  assert.ok(steps.indexOf("guide") < steps.indexOf("pc") && steps.indexOf("pc") < steps.indexOf("runner"));
});

test("the progress card gets only checkpoints runSetup published", async t => {
  const fixture = pc(t);
  const progress = createProgress();
  const installed = await fixture.ask(latest, { progress });
  assert.equal(installed.reason, "installed");
  assert.equal(progress.read().state, "verified");
  const first = progress.read();
  const current = await fixture.ask(latest, { progress });
  assert.equal(current.reason, "current");
  assert.equal(progress.read().state, "skipped");
  assert.notEqual(progress.read(), first);
  // A card opened after the old one disappeared picks up the next request.
  const reopened = createProgress();
  assert.equal(reopened.read(), undefined);
  await fixture.ask(latest, { progress: reopened });
  assert.equal(reopened.read().state, "skipped");
  const refused = createProgress();
  await fixture.ask(latest, { progress: refused, guide: undefined });
  assert.equal(refused.read(), undefined);
});

test("a second agent waits and leaves its card and the PC alone", async t => {
  const fixture = pc(t);
  const cards = [createProgress(), createProgress()];
  const results = await Promise.all(cards.map((progress, i) =>
    fixture.ask(latest, { progress, tool: { ...tool, id: i ? "omp" : "pi" } })));
  const waiting = results.find(result => result.status === "waiting");
  assert.deepEqual(shape(waiting), ["runner", "waiting", "another-runner", "wait"]);
  assert.equal(cards[results.indexOf(waiting)].read(), undefined);
  assert.equal(results.filter(result => result.reason === "installed").length, 1);
  fixture.check(latest);
});

test("a restart question, a later answer and a handover keep the old version", async t => {
  const fixture = pc(t, "windows-11-x64");
  assert.equal((await fixture.ask(older)).reason, "installed");
  const question = await fixture.ask(latest);
  assert.deepEqual(shape(question), ["ask", "user", "restart-deferred", "answer-restart"]);
  assert.deepEqual([question.ask.jobs, question.ask.impact], [1, "mobile-restart"]);
  assert.equal((await fixture.ask(latest, { answers: { restart: "later" } })).reason, "update-later");
  fixture.check(older);
  const inside = { ...tool, id: "oh-my-hermes", insideMobile: true };
  const handover = await fixture.ask(latest, { tool: inside, answers: { restart: "now" } });
  assert.deepEqual(shape(handover), ["ask", "handover", "agent-inside-mobile", "continue-outside-mobile"]);
  assert.deepEqual(handover.handover, { from: "oh-my-hermes", resume: "same-request", answers: { restart: "now" } });
  fixture.check(older);
  const updated = await fixture.ask(latest, { answers: handover.handover.answers });
  assert.deepEqual([updated.reason, updated.summary.version], ["updated", latest]);
  fixture.check(latest);
});

test("a handover leaves the card waiting on the person, and the next agent resumes it", async t => {
  const fixture = pc(t, "ubuntu-24.04-x64");
  await fixture.ask(older);
  const card = createProgress();
  const inside = { ...tool, id: "oh-my-hermes", insideMobile: true };
  const handover = await fixture.ask(latest, { tool: inside, answers: { restart: "now" }, progress: card });
  assert.deepEqual([handover.status, handover.progress], ["handover", "shown"]);
  const pending = card.read();
  assert.deepEqual([pending.state, pending.title, pending.action, pending.hint, pending.count],
    ["user", "Prepare tools · Your turn", "Repeat setup with an AI outside Mobile", "", "0/5 checked"]);
  fixture.check(older);
  // A card opened after the handover reconstructs the same pause from the saved event alone, without re-sending a request.
  const saved = JSON.parse(fs.readFileSync(join(fixture.request.home, ".bongdal-pocket-setup-fixture/checkpoint"), "utf8")).data.event;
  assert.deepEqual(saved, handover.setup.event);
  const reopened = createProgress();
  reopened.update({ event: saved });
  assert.deepEqual(reopened.read().lines, pending.lines);
  // Repeating the same handover request keeps the old version and shows the same lines on both existing and newly attached cards.
  const repeated = createProgress();
  const again = await fixture.ask(latest, { tool: inside, answers: { restart: "now" }, progress: repeated });
  assert.deepEqual([again.status, again.progress], ["handover", "shown"]);
  assert.deepEqual(repeated.read().lines, pending.lines);
  const sameCard = await fixture.ask(latest, { tool: inside, answers: { restart: "now" }, progress: card });
  assert.deepEqual([sameCard.status, sameCard.progress], ["handover", "shown"]);
  assert.deepEqual(card.read().lines, pending.lines);
  fixture.check(older);
  const resumed = await fixture.ask(latest, { answers: handover.handover.answers, progress: card });
  assert.deepEqual([resumed.reason, resumed.progress], ["updated", "shown"]);
  assert.deepEqual([card.read().state, card.read().title, card.read().action, card.read().hint],
    ["verified", "Prepare tools · Verified", "No action needed", "Next: Link account"]);
  reopened.update({ event: resumed.setup.event });
  assert.deepEqual([reopened.read().state, reopened.read().action, reopened.read().hint],
    ["verified", "No action needed", "Next: Link account"]);
  fixture.check(latest);
});

test("a card that fails to show keeps the verified result", async t => {
  const fixture = pc(t);
  const broken = { update() { throw new Error("display gone"); } };
  const installed = await fixture.ask(latest, { progress: broken });
  assert.deepEqual([...shape(installed), installed.progress], ["summary", "fixture", "installed", installed.next, "failed"]);
  assert.equal(installed.summary.version, latest);
  fixture.check(latest);
  const current = await fixture.ask(latest, { progress: broken });
  assert.deepEqual([current.reason, current.progress], ["current", "failed"]);
});

test("fixture stores outside the allowed folders are refused before any change", async t => {
  const dirs = ["qa-handoff-", "qa-agentx-", "qa-agent-"].map(prefix => fs.mkdtempSync(join(omo, prefix)));
  const fixtures = dirs.map(dir => pc(t, "ubuntu-24.04-x64", dir.includes("qa-agent-") ? join(dir, "nested") : dir));
  // Registered after pc() so each fixture folder goes first.
  t.after(() => dirs.forEach(dir => fs.rmSync(dir, { recursive: true })));
  for (const fixture of fixtures) {
    const before = snapshot(fixture.dir);
    assert.deepEqual(shape(await fixture.ask(latest)), ["inspect", "blocked", "fixture-required", "recheck"], fixture.dir);
    assert.deepEqual(differences(before, snapshot(fixture.dir)), []);
  }
});

test("an agent inside Mobile can still do a first install, which replaces nothing", async t => {
  const fixture = pc(t, "macos-arm64");
  const result = await fixture.ask(latest, { tool: { ...tool, insideMobile: true }, answers: { restart: "now" } });
  assert.equal(result.reason, "installed");
  fixture.check(latest);
});

test("asking again resumes an interrupted run and a cancel keeps the PC as it was", async t => {
  const fixture = pc(t, "linux-server-x64");
  const stopped = await fixture.ask(latest, { checkpoint: stage => stage === "start" ? "interrupt" : undefined });
  assert.deepEqual(shape(stopped), ["change", "recovering", "interrupted", "ask-again"]);
  assert.ok(fs.existsSync(join(fixture.store, "pending.json")));
  const cancelled = await fixture.ask(latest, { operation: "cancel" });
  assert.deepEqual(shape(cancelled), ["change", "cancelled", "cancelled", "resume"]);
  fixture.check(null);
  await fixture.ask(latest, { checkpoint: stage => stage === "copy" ? "interrupt" : undefined });
  const resumed = await fixture.ask(latest, { tool: { ...tool, id: "antigravity-cli" } });
  assert.equal(resumed.reason, "installed");
  assert.ok(!fs.existsSync(join(fixture.store, "pending.json")));
  fixture.check(latest);
});

test("Bun OMH install path and interrupted rerun preserve existing profiles", async t => {
  const fixture = pc(t, "linux-server-x64");
  const home = fixture.request.home;
  fs.unlinkSync(join(home, ".local/bin/omh"));
  const pkgBin = join(home, ".bun/install/global/node_modules/oh-my-hermes/bin");
  const bunBin = join(home, ".bun/bin");
  fs.mkdirSync(pkgBin, { recursive: true });
  fs.mkdirSync(bunBin, { recursive: true });
  fs.writeFileSync(join(pkgBin, "omh.js"), "#!/usr/bin/env node\n", { mode: 0o755 });
  fs.symlinkSync("../install/global/node_modules/oh-my-hermes/bin/omh.js", join(bunBin, "omh"));

  const primaryPath = join(home, ".hermes/config.yaml");
  const dedicatedPath = join(home, ".hermes/profiles/omh-tui/config.yaml");
  const markerPath = join(home, ".hermes/profiles/omh-tui/omh-tui-home.json");
  const beforePrimary = fs.readFileSync(primaryPath);
  const beforeDedicated = fs.readFileSync(dedicatedPath);
  const beforeMarker = fs.readFileSync(markerPath);

  const stopped = await fixture.ask(latest, { checkpoint: stage => stage === "copy" ? "interrupt" : undefined });
  assert.deepEqual(shape(stopped), ["change", "recovering", "interrupted", "ask-again"]);
  const resumed = await fixture.ask(latest, { tool: { ...tool, id: "codex-cli" } });
  assert.equal(resumed.reason, "installed");
  assert.ok(!fs.existsSync(join(fixture.store, "pending.json")));
  const active = JSON.parse(fs.readFileSync(join(fixture.store, "active.json"), "utf8"));
  const services = JSON.parse(fs.readFileSync(join(fixture.store, "services.json"), "utf8"));
  assert.equal(active.version, latest);
  assert.deepEqual(services.map(row => [row.role, row.running, row.version]), [
    ["web", true, latest],
    ["app", true, latest],
  ]);
  assert.deepEqual(fs.readFileSync(primaryPath), beforePrimary);
  assert.deepEqual(fs.readFileSync(dedicatedPath), beforeDedicated);
  assert.deepEqual(fs.readFileSync(markerPath), beforeMarker);
});
