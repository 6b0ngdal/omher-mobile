import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { request } from "node:http";
import test from "node:test";
import { createProgress } from "./index.mjs";
import { serveProgress } from "./local.mjs";
import { showTerminal } from "./terminal.mjs";

function view(sequence, stage, status) {
  return {
    event: { version: 1, attempt: 9, sequence, stage, status, evidence: "a".repeat(64),
      reason: "private-reason", next: "private-next" },
    lastCheckedAt: 123000, canCancel: true, stalled: false,
  };
}

test("late attachment and missing checkpoints cannot manufacture earlier successes", () => {
  const p = createProgress();
  p.update(view(8, "phone", "running"));
  assert.equal(p.read().count, "0/5 checked");
  p.update(view(9, "phone", "verified"));
  assert.equal(p.read().count, "1/5 checked");
  p.update(view(11, "account", "running"));
  assert.equal(p.read().count, "0/5 checked");
  p.update(view(12, "account", "verified"));
  p.update(view(13, "inspect", "blocked"));
  assert.equal(p.read().count, "0/5 checked");
  assert.doesNotMatch(JSON.stringify(p.read()), /private|a{64}/);
});

test("a handover pause derives from the journey event alone, and the next checkpoint clears it", () => {
  const p = createProgress();
  const paused = {
    ...view(2, "prepare", "user"),
    event: {
      version: 1, attempt: 9, sequence: 2, stage: "prepare", status: "user",
      reason: "agent-inside-mobile", next: "continue-outside-mobile", evidence: null,
    },
  };
  assert.equal(p.update(paused), true);
  assert.deepEqual([p.read().title, p.read().action, p.read().hint],
    ["Prepare tools · Your turn", "Repeat setup with an AI outside Mobile", ""]);
  // A separate card opened later from the event alone gets the exact same pause without a transient flag.
  const reopened = createProgress();
  reopened.update({ event: paused.event });
  assert.deepEqual(reopened.read().lines, p.read().lines);
  p.update(view(3, "prepare", "verified"));
  assert.deepEqual([p.read().action, p.read().hint], ["No action needed", "Next: Link account"]);
  // Generic prepare prompts, transient flags (boolean or arbitrary string) and other stages or statuses never trigger or replace the handover text.
  const other = createProgress();
  other.update({ ...view(2, "prepare", "user"), handover: "untrusted copy" });
  assert.deepEqual([other.read().action, other.read().hint], ["Action: Check the setup window", "Next: Link account"]);
  const generic = createProgress();
  generic.update({
    ...view(2, "prepare", "user"),
    handover: true,
    event: { ...view(2, "prepare", "user").event, reason: "input-needed", next: "prepare-tools", evidence: null },
  });
  assert.deepEqual([generic.read().action, generic.read().hint], ["Action: Check tools in the setup window", "Next: Link account"]);
  const stringFlag = createProgress();
  stringFlag.update({
    ...view(2, "prepare", "user"),
    handover: "custom handover prompt",
    event: { ...view(2, "prepare", "user").event, reason: "input-needed", next: "prepare-tools", evidence: null },
  });
  assert.deepEqual([stringFlag.read().action, stringFlag.read().hint], ["Action: Check tools in the setup window", "Next: Link account"]);
  const stringOnPaused = createProgress();
  stringOnPaused.update({
    ...paused,
    handover: "arbitrary override text",
  });
  assert.deepEqual([stringOnPaused.read().action, stringOnPaused.read().hint],
    ["Repeat setup with an AI outside Mobile", ""]);
  const wrongStage = createProgress();
  wrongStage.update({
    event: { ...paused.event, stage: "account" },
  });
  assert.deepEqual([wrongStage.read().action, wrongStage.read().hint], ["Action: Check the setup window", "Next: Connect phone"]);
  const running = createProgress();
  running.update({
    handover: true,
    event: { ...paused.event, status: "running" },
  });
  assert.deepEqual([running.read().action, running.read().hint], ["No action needed", "Next: Link account"]);
});

test("missing proof or skipped reply never replaces the last display", () => {
  const p = createProgress();
  p.update(view(1, "reply", "waiting"));
  const before = p.read();
  const v = view(2, "reply", "verified");
  v.event.evidence = null;
  assert.throws(() => p.update(v), TypeError);
  assert.throws(() => p.update(view(2, "reply", "skipped")), TypeError);
  assert.equal(p.read(), before);
});

test("plain mode prints once on a visible change, not on heartbeats or stale responses", () => {
  const p = createProgress();
  const blocks = [];
  const stop = showTerminal(p, { output: { write: s => blocks.push(s) } });
  p.update(view(1, "prepare", "running"));
  p.update(view(2, "prepare", "running"));
  const slow = { ...view(2, "prepare", "running"), stalled: true };
  p.update(slow);
  p.update(slow);
  p.update(view(2, "prepare", "running"));
  assert.equal(blocks.length, 2);
  assert.match(blocks[1], /Last checked.*\n.*cancel/);
  p.update({ event: null });
  assert.equal(p.read().state, "unknown");
  assert.equal(p.update(view(1, "prepare", "running")), false);
  p.update(view(2, "prepare", "running"));
  assert.equal(p.read().state, "running");
  stop();
  p.update(view(3, "prepare", "blocked"));
  assert.equal(blocks.length, 4);
});

test("history scrolls without changing the current action and closing restores terminal input", () => {
  const p = createProgress();
  const frames = [];
  const output = Object.assign(new EventEmitter(), { isTTY: true, rows: 9, write: s => frames.push(s) });
  const input = Object.assign(new EventEmitter(), {
    isTTY: true, isRaw: false, setRawMode(raw) { this.isRaw = raw; }, resume() {}, pause() {},
  });
  showTerminal(p, { input, output });
  p.update(view(1, "inspect", "verified"));
  p.update(view(2, "prepare", "running"));
  input.emit("data", "h");
  input.emit("data", "j");
  assert.match(frames.at(-1), /Prepare tools[^]*Check this PC/);
  input.emit("data", "k");
  assert.doesNotMatch(frames.at(-1), /Check this PC/);
  input.emit("data", "q");
  assert.equal(input.isRaw, false);
  assert.equal(output.listenerCount("resize"), 0);
  assert.equal(input.listenerCount("data"), 0);
});

test("loopback reader refuses writes, foreign origins, wrong hosts and unrelated paths", async t => {
  const p = createProgress();
  const local = await serveProgress(p.read);
  t.after(local.close);
  const url = local.url + "state";
  assert.equal(await (await fetch(url)).json(), null);
  assert.equal((await fetch(url, { method: "POST" })).status, 403);
  assert.equal((await fetch(url, { headers: { Origin: "null" } })).status, 403);
  assert.equal((await fetch(new URL("/state", url))).status, 404);
  const status = await new Promise((resolve, reject) => {
    request(url, { headers: { Host: "other.invalid" } }, res => {
      res.resume();
      resolve(res.statusCode);
    }).on("error", reject).end();
  });
  assert.equal(status, 403);
  p.update(view(2, "prepare", "blocked"));
  const response = await fetch(url);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), p.read());
});
