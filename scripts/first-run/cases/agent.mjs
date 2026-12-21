import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { GUIDE, startSetup, steps } from "../../../setup/entry.mjs";
import { createProgress } from "../../../setup/progress/index.mjs";
import { differences, failureStages, snapshot, targetsB } from "../fixtures/matrix.mjs";
import { bundle, scenario } from "./lifecycle.mjs";

// Names only. No tool is launched; each one is the same entry call with a
// different label, so any difference in the traces is a defect in the entry.
export const tools = Object.freeze(["claude-code", "codex-cli", "antigravity-cli", "pi", "omp", "omo", "oh-my-hermes"]);
const latest = "1.10.0";
const older = "1.9.9";

function agent(ctx, id, index, pc = scenario(ctx, targetsB[index % targetsB.length])) {
  const tool = { id, onTarget: true, canRun: true, insideMobile: false };
  const trace = [];
  async function ask(version, extra = {}) {
    const result = await startSetup({
      guide: GUIDE, tool, mode: "fixture", request: { ...pc.request, targetVersion: version },
      probe: pc.probe, host: pc.host, now: ctx.now, ...bundle(pc.host.target, version), ...extra,
    });
    assert.ok(steps.includes(result.step), `${id}: unknown step ${result.step}`);
    assert.equal(result.supported, false);
    assert.equal(result.live, "unverified");
    assert.equal(result.setup?.handoff ?? null, null);
    trace.push([result.step, result.status, result.reason, result.next]);
    return result;
  }
  return { pc, tool, ask, trace };
}

function expect(result, step, status, reason, next) {
  assert.deepEqual([result.step, result.status, result.reason, result.next], [step, status, reason, next]);
}

// A finished run ends on the summary; its next step is the phone route that
// runSetup reported, never a connected phone.
function ready(result, action) {
  expect(result, "summary", "fixture", action, result.setup?.connection?.next);
  assert.deepEqual([result.summary.action, result.summary.phone, result.summary.firstReply],
    [action, "not-connected", "unconfirmed"]);
}

// Wrong guide, a tool that can't run on this PC, a live request, a secret or
// an unknown option all stop before runSetup can write anything.
async function controls(ctx, id, index) {
  const a = agent(ctx, id, index);
  const before = snapshot(a.pc.dir);
  expect(await a.ask(latest, { guide: undefined }), "guide", "user", "guide-unread", "read-guide");
  expect(await a.ask(latest, { tool: { ...a.tool, onTarget: false } }), "pc", "user", "read-only-tool", "use-agent-on-pc");
  expect(await a.ask(latest, { tool: { ...a.tool, canRun: false } }), "pc", "user", "read-only-tool", "use-agent-on-pc");
  expect(await a.ask(latest, { mode: undefined }), "guide", "unverified", "official-unverified", "stop");
  expect(await a.ask(latest, { answers: { token: "x" } }), "runner", "blocked", "secret-refused", "remove-secret");
  expect(await a.ask(latest, { url: "https://example.invalid/setup.sh" }), "runner", "blocked", "unknown-option", "recheck");
  expect(await a.ask(latest, { operation: "remove" }), "runner", "blocked", "scope", "recheck");
  assert.deepEqual(differences(before, snapshot(a.pc.dir)), []);
  return a.trace;
}

async function fresh(ctx, id, index) {
  const a = agent(ctx, id, index);
  const done = await a.ask(latest);
  ready(done, "installed");
  assert.equal(done.summary.version, latest);
  a.pc.check(latest);
  return a.trace;
}

async function existing(ctx, id, index) {
  const a = agent(ctx, id, index);
  ready(await a.ask(older), "installed");
  ready(await a.ask(older), "current");
  a.pc.check(older);
  const question = await a.ask(latest);
  expect(question, "ask", "user", "restart-deferred", "answer-restart");
  assert.deepEqual([question.ask.id, question.ask.choices], ["restart", ["now", "later"]]);
  a.pc.check(older);
  expect(await a.ask(latest, { answers: { restart: "later" } }), "ask", "user", "update-later", "stop");
  a.pc.check(older);
  ready(await a.ask(latest, { answers: { restart: "now" } }), "updated");
  a.pc.check(latest);
  return a.trace;
}

async function cancel(ctx, id, index) {
  const a = agent(ctx, id, index);
  expect(await a.ask(latest, { operation: "cancel" }), "change", "cancelled", "cancelled", "resume");
  a.pc.check(null);
  const checkpoint = stage => stage === "switch" ? "cancel" : undefined;
  expect(await a.ask(latest, { checkpoint }), "change", "cancelled", "cancelled", "resume");
  a.pc.check(null);
  ready(await a.ask(latest), "installed");
  a.pc.check(latest);
  return a.trace;
}

// Two agents on one PC at once: one runner, one waiting, one pair of services.
async function concurrent(ctx) {
  const a = agent(ctx, tools[0], 0);
  const b = agent(ctx, tools[1], 0, a.pc);
  const results = await Promise.all([a.ask(latest), b.ask(latest)]);
  const reasons = results.map(result => result.reason).sort();
  assert.deepEqual(reasons, ["another-runner", "installed"]);
  expect(results.find(result => result.status === "waiting"), "runner", "waiting", "another-runner", "wait");
  a.pc.check(latest);
  return 2;
}

// An agent inside Mobile must not restart Mobile under itself. The card
// waits on the person until the same request from an agent outside Mobile
// finishes the update.
async function handover(ctx) {
  const a = agent(ctx, "oh-my-hermes", 0);
  await a.ask(older);
  const card = createProgress();
  const inside = await a.ask(latest, {
    tool: { ...a.tool, insideMobile: true }, answers: { restart: "now" }, progress: card,
  });
  expect(inside, "ask", "handover", "agent-inside-mobile", "continue-outside-mobile");
  assert.deepEqual([inside.handover.from, inside.handover.resume, inside.progress], ["oh-my-hermes", "same-request", "shown"]);
  assert.deepEqual([card.read().state, card.read().title, card.read().action, card.read().hint],
    ["user", "Prepare tools · Your turn", "Repeat setup with an AI outside Mobile", ""]);
  const reopened = createProgress();
  reopened.update({ event: inside.setup.event });
  assert.deepEqual(reopened.read().lines, card.read().lines);
  a.pc.check(older);
  const outside = agent(ctx, "codex-cli", 0, a.pc);
  const done = await outside.ask(latest, { answers: inside.handover.answers, progress: card });
  ready(done, "updated");
  assert.deepEqual([done.progress, card.read().state, card.read().action], ["shown", "verified", "No action needed"]);
  a.pc.check(latest);
  return 6;
}

// A run stopped at any stage is picked up by asking again, from any tool.
async function resume(ctx) {
  let checks = 0;
  for (const [index, stage] of failureStages.entries()) {
    const a = agent(ctx, tools[index], index);
    const stopped = await a.ask(latest, { checkpoint: name => name === stage ? "interrupt" : undefined });
    expect(stopped, "change", "recovering", "interrupted", "ask-again");
    const next = agent(ctx, tools[(index + 1) % tools.length], index, a.pc);
    ready(await next.ask(latest), "installed");
    a.pc.check(latest);
    checks += 2;
  }
  return checks;
}

// A fixture outside the stores runSetup accepts is refused. The entry passes
// that refusal through unchanged and writes nothing.
async function refused(ctx, id, index) {
  const scratch = join(ctx.scratch, "not.a-store");
  fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
  const outside = { ...ctx, scratch };
  for (const extra of [{}, { operation: "cancel" }, { answers: { restart: "now" } }]) {
    const a = agent(outside, id, index);
    const before = snapshot(a.pc.dir);
    expect(await a.ask(latest, extra), "inspect", "blocked", "fixture-required", "recheck");
    assert.deepEqual(differences(before, snapshot(a.pc.dir)), []);
  }
  return 3;
}

export async function run(ctx) {
  if (ctx?.mode !== "fixture") return { status: "unverified", checks: 1 };
  await ctx.releasePorts();
  let checks = 0;
  const traces = new Map();
  for (const [index, id] of tools.entries()) {
    traces.set(id, await controls(ctx, id, index));
    checks += 7;
  }
  // Every tool must reach a real setup transaction. A refused store fails
  // the case instead of passing on the controls alone.
  for (const [index, id] of tools.entries()) {
    const trace = [...await fresh(ctx, id, index), ...await existing(ctx, id, index), ...await cancel(ctx, id, index)];
    traces.set(id, [...traces.get(id), ...trace]);
    checks += trace.length;
  }
  checks += await concurrent(ctx) + await handover(ctx) + await resume(ctx);
  for (const [index, id] of tools.entries()) checks += await refused(ctx, id, index);
  const [first, ...rest] = [...traces.values()];
  for (const trace of rest) assert.deepEqual(trace, first);
  return { status: "pass", checks, setup: "full" };
}
