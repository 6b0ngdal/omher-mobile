import assert from "node:assert/strict";
import { audit, compare, copies, describe, frames, interactions, modes, network, original, replay, summarize } from "./timing.mjs";

const { test } = await (process.env.VITEST ? import("vitest") : import("node:test"));
const normal = "no-preference";
const draw = { ready: 120, first: 40, stable: 200, gaps: [16, 17], motion: [200], hidden: 0 };

test("the 29th of 30 is p95, not the maximum; median averages both middle observations", () => {
  const rows = Array.from({ length: 30 }, (_, i) => 30 - i);
  assert.deepEqual(describe(rows), { n: 30, median: 15.5, p95: 29, worst: 30 });
  assert.equal(describe([1, 21, 3]).median, 3);
  for (const bad of [[], [NaN], [-1], [Infinity], [null]]) assert.throws(() => describe(bad), RangeError);
});

test("frame comparisons ignore subtraction noise but count a full nanosecond over budget", () => {
  const boundary = frames([33.40000009536743]);
  assert.equal(boundary.worst, 33.40000009536743);
  assert.equal(boundary.slow, 0);
  assert.equal(frames([33.400001, 33.41]).slow, 2);
  assert.equal(frames([99.999999, 99.99999990463257]).stalls, 1);
});

test("one 100ms stall fails even with exactly five percent slow intervals", () => {
  const gaps = [...Array(19).fill(33.4), 100];
  assert.equal(frames(gaps).slowRate, 0.05);
  assert.deepEqual(summarize("drawer", [{ ...draw, gaps }], normal).failures, ["stall"]);
  assert.deepEqual(summarize("drawer", [{ ...draw, gaps: [33.41, 150] }], normal).failures, ["slow-frames", "stall"]);
});

test("response is percentile-based, but a single inaccessible cached control is over budget", () => {
  const rows = Array(30).fill(draw);
  rows[0] = { ...draw, first: 110, ready: 251, stable: 270 };
  assert.deepEqual(summarize("bot", rows, normal).failures, ["actionable"]);
  rows[1] = { ...draw, first: 101 };
  assert.deepEqual(summarize("bot", rows, normal).failures, ["response", "actionable"]);
});

test("reduced motion rejects movement, and equality at five percent is allowed", () => {
  assert.deepEqual(summarize("drawer", [draw], "reduce").failures, ["decorative-motion"]);
  const baseline = { ready: describe([100]) };
  assert.deepEqual(compare({ ready: describe([105]) }, baseline, ["ready"]), []);
  assert.deepEqual(compare({ ready: describe([105.01]) }, baseline, ["ready"]), ["ready"]);
});

test("missing output and fictitious copy success never qualify as slow observations", () => {
  for (const [scene, extra] of [
    ["interrupt", { lines: 20000, during: 20000, sameTarget: true, writes: 1, receipt: 50 }],
    ["scroll", { messages: 4999, distance: 400 }],
    ["pending", { copied: true, media: "failed", available: 20 }],
    ["compose", { composed: false }],
  ]) assert.throws(() => summarize(scene, [{ ...draw, ...extra }], normal), TypeError);
});

test("startup budgets distinguish warm assets and server time from the first usable control", () => {
  const first = { ready: 2750, server: 3080, ttfb: 90, ai: null, assets: 7, cached: 0, hidden: 0 };
  assert.deepEqual(summarize("new", [first], normal).failures, []);
  assert.throws(() => summarize("return", [first], normal), TypeError);
  assert.deepEqual(summarize("return", [{ ...first, cached: 6 }], normal).failures, ["startup"]);
  assert.throws(() => summarize("new", [{ ...first, ai: 100 }], normal), TypeError);
});

test("only an outstanding request proves that a held video does not block copying", () => {
  const copy = { ...draw, copied: true, available: 200, media: "pending", requested: true, pending: true };
  assert.deepEqual(summarize("pending", [copy], normal).failures, []);
  assert.throws(() => summarize("pending", [{ ...copy, pending: false }], normal), TypeError);
});

test("a previous summary does not count as a measurement", () => {
  const result = audit({ fixture: "valid", budget: "pass", runs: [] });
  assert.equal(result.fixture, "invalid");
  assert.equal(result.budget, "unverified");
});

test("the ever-present menu and an unchanged chat cannot qualify as a new destination", () => {
  const home = { ...draw, absentAtStart: true, destination: '[data-testid="home-bot-row"]' };
  assert.throws(() => summarize("enter", [{ ...home, destination: '[data-testid="menu"]' }], normal), TypeError);
  assert.throws(() => summarize("enter", [{ ...home, absentAtStart: false }], normal), TypeError);
  const wrong = { ...draw, switches: 3, observations: Array(3).fill({
    ...draw, absentAtStart: true, current: '[data-testid="bot-default"][aria-current="true"]',
  }) };
  assert.throws(() => summarize("rapid", [wrong], normal), TypeError);
});

test("a correction cannot swap builds or replace a terminal observation", () => {
  const row = { mode: normal, round: 0, build: "candidate", samples: { interrupt: draw } };
  const record = { runs: [row] };
  const fix = { ...row, errors: 0, guards: true, samples: { enter: draw, rapid: draw } };
  for (const extra of [{ build: "before" }, { samples: { ...fix.samples, interrupt: draw } }]) {
    assert.equal(replay(record, { runs: [{ ...fix, ...extra }] }).reason, "focused evidence");
  }
});

test("the first post-warmup BA pair still compares against the before build", () => {
  const runs = [];
  const visit = { ready: 500, ttfb: 80, server: 200, assets: 1, cached: 0, hidden: 0, ai: null };
  const sample = { ...draw, absentAtStart: true, motion: [], ready: 80 };
  for (const mode of modes) {
    for (let round = 0; round < 33; round++) {
      for (const build of round % 2 ? ["candidate", "before"] : ["before", "candidate"]) {
        const samples = Object.fromEntries(interactions.map(k => [k, sample]));
        samples.new = visit;
        samples.return = { ...visit, cached: 1 };
        samples.enter = { ...sample, destination: '[data-testid="home-bot-row"]' };
        samples.drawer = { ...sample, first: round < 3 ? 150 : build === "candidate" ? 43 : 40 };
        samples.interrupt = { ...sample, lines: 20000, during: 1200, writes: 1, sameTarget: true, receipt: 50 };
        samples.compose = { ...sample, composed: true };
        samples.scroll = { ...sample, distance: 420, messages: 5000 };
        samples.rapid = { ...sample, switches: 3, observations: ["omh-tui", "default", "omh-tui"].map(name =>
          ({ ...sample, current: `[data-testid="bot-${name}"][aria-current="true"]` })) };
        for (const media of copies) samples[media] = { ...sample, media, available: 10, copied: true,
          requested: media !== "still", pending: media === "pending" };
        runs.push({ mode, build, round, errors: 0, periods: Array(12).fill(16), hz: 62.5, samples });
      }
    }
  }
  const report = audit({ runs, browser: "test", device: "test", before: { digest: original, files: 388 },
    candidate: { digest: "test" }, network });
  assert.equal(report.fixture, "valid");
  assert.equal(report.budget, "fail");
  assert.deepEqual(report.failures, []);
  assert.deepEqual(report.regressions, modes.map(mode => ({ label: `${mode}/candidate/drawer`, slower: ["first"] })));
  assert.equal(report.groups["reduce/before/new"].metrics.ready.n, 33);
  assert.equal(report.groups["reduce/before/drawer"].metrics.ready.n, 30);
  assert.equal(report.warmup["reduce/before/drawer"].metrics.first.p95, 150);
});
