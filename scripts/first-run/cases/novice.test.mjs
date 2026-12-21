import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256 } from "../fixtures/matrix.mjs";
import { assessObservations, run, syntheticStudy } from "./novice.mjs";

const { test } = await (process.env.VITEST ? import("vitest") : import("node:test"));
// Independent task-21 test vector. Unit tests need neither the private bundle nor the evidence tree.
const candidate = "351c472b4d7b1be4fc7d4c93000875e60706f880ecdc630a54a8adb45a5a00d5";
const sample = () => syntheticStudy(candidate);
const unverified = { impression: "unverified", installation: "unverified" };

test("the 5 s and 30 s boundaries qualify separately; follow-up friction is not coaching", () => {
  const b = sample();
  Object.assign(b.impression[0], { purpose: "direct-pc-work-from-phone", start: "address-to-pc-ai",
    foundPower: false, foundConnectionApp: false, foundWithoutTool: false });
  Object.assign(b.installation[0], { paymentWorry: true, wrongTaps: 2, stuck: "login", otherQuestions: 1 });
  const result = assessObservations(b);
  assert.deepEqual(result, { source: "synthetic", live: unverified,
    impression: { result: "meets-rules", issues: [] }, installation: { result: "meets-rules", issues: [] } });
});

test("even relabelling the entire drill cannot verify people", () => {
  const b = sample();
  for (const item of [b, ...b.impression, ...b.installation]) item.source = "observation";
  assert.deepEqual(assessObservations(b).live, unverified);
});

test("a disputed interpretation holds only the first look, without exposing responses", () => {
  const b = sample();
  Object.assign(b.impression[1], { disputed: true, purpose: "miss" });
  const result = assessObservations(b);
  assert.deepEqual(result.impression, { result: "unverified", issues: ["disputed"] });
  assert.equal(result.installation.result, "meets-rules");
});

for (const group of ["impression", "installation"]) {
  const other = group === "impression" ? "installation" : "impression";
  test(`${group}: absence is unverified, never rescued by the other sample`, () => {
    const b = sample();
    b[group] = [];
    const result = assessObservations(b);
    assert.deepEqual(result[group], { result: "unverified", issues: ["empty"] });
    assert.equal(result[other].result, "meets-rules");
  });
  test(`${group}: one missing field in any record invalidates that sample`, () => {
    const b = sample();
    const last = b[group].at(-1);
    for (const field of Object.keys(last)) {
      const { [field]: omitted, ...partial } = last;
      b[group][11] = partial;
      assert.equal(assessObservations(b)[group].result, "fail", field);
    }
  });
  test(`${group}: a duplicate within the group is not dropped or counted`, () => {
    const b = sample();
    b[group].push({ ...b[group][0] });
    assert.deepEqual(assessObservations(b)[group], { result: "fail", issues: ["duplicate"] });
  });
  for (const [label, change, issue] of [
    ["small sample", list => list.pop(), "size"],
    ["one language has only one visitor", list => { list[0].language = list[4].language = "en"; }, "language"],
    ["sparse sample", list => { delete list[2]; }, "invalid-batch"],
    ["pilot", list => { list[2].pilot = true; }, "ineligible"],
    ["prior exposure", list => { list[2].preexposed = true; }, "ineligible"],
    ["no consent", list => { list[2].consent = false; }, "ineligible"],
    ["leading prompt", list => { list[2].leading = true; }, "assisted"],
    ["single hint", list => { list[2].help = 1; }, "assisted"],
    ["store search", list => { list[2].storeSearch = true; }, "store"],
    ["mixed sources", list => { list[2].source = "observation"; }, "invalid-record"],
    ["other build", list => { list[2].candidate = sha256("other"); }, "invalid-record"],
    ["truthy consent", list => { list[2].consent = 1; }, "invalid-record"],
    ["ambiguous token", list => { list[2].token = list[0].token.toUpperCase(); }, "invalid-token"],
    ["identity field", list => { list[2].name = "forbidden"; }, "invalid-record"],
  ]) {
    test(`${group}: rejects ${label}`, () => {
      const b = sample();
      change(b[group]);
      const result = assessObservations(b)[group];
      assert.equal(result.result, "fail");
      assert.ok(result.issues.includes(issue));
    });
  }
}

test("a shared token invalidates both cohorts without returning it", () => {
  const b = sample();
  b.installation[11].token = b.impression[9].token;
  const result = assessObservations(b);
  for (const group of [result.impression, result.installation]) {
    assert.deepEqual(group, { result: "fail", issues: ["duplicate"] });
  }
  assert.equal(JSON.stringify(result).includes(b.impression[9].token), false);
});

for (const [label, patch, issue] of [
  ["wrong balance", { device: "phone", handoff: "to-pc" }, "device-media"],
  ["wrong surface balance", { surface: "start" }, "surface"],
  ["both versions", { versionsSeen: 2 }, "prior-exposure"],
  ["repeat visitor", { firstVisit: false }, "prior-exposure"],
  ["installation first", { priorInstallTrial: true }, "prior-exposure"],
  ["underexposure", { exposureMs: 4999 }, "exposure"],
  ["overexposure", { exposureMs: 5001 }, "exposure"],
  ["extra prompt", { sequence: "hide-purpose-hint-start-redisplay" }, "invalid-record"],
  ["guided answer", { spontaneous: false }, "prompted"],
  ["no purpose", { purpose: "miss" }, "meaning"],
  ["no first step", { start: "miss" }, "meaning"],
  ["uncoded response", { purpose: "free text" }, "invalid-record"],
]) {
  test(`first look: rejects ${label}`, () => {
    const b = sample();
    Object.assign(b.impression[0], patch);
    assert.deepEqual(assessObservations(b).impression, { result: "fail", issues: [issue] });
  });
}

test("motion only on phones cannot stand in for motion on PCs", () => {
  const b = sample();
  for (const row of b.impression) if (row.device === "pc") row.medium = "still";
  assert.deepEqual(assessObservations(b).impression, { result: "fail", issues: ["device-media"] });
});

test("a phone-first visitor must voluntarily describe handing off to the PC", () => {
  const b = sample();
  b.impression[1].handoff = "miss";
  assert.deepEqual(assessObservations(b).impression, { result: "fail", issues: ["meaning"] });
});

for (const [patch, issue] of [
  [{ system: "mac" }, "system"], [{ phone: "android" }, "phone"], [{ existing: false }, "existing"],
  [{ difficulty: "none" }, "difficulty"], [{ qr: "scanned" }, "qr-recovery"],
  [{ pcNovice: false }, "task-protocol"], [{ prompts: 2 }, "task-protocol"],
  [{ firstActionMs: 30_001 }, "first-action"], [{ firstActionMs: 0 }, "first-action"],
  [{ firstActionMs: 1.5 }, "invalid-record"], [{ authenticationMs: -1 }, "invalid-record"],
  [{ installWaitMs: Infinity }, "invalid-record"], [{ wrongTaps: "0" }, "invalid-record"],
  [{ stuck: "unlisted" }, "invalid-record"], [{ whichApp: 1 }, "redesign"],
  [{ whereToPaste: 1 }, "redesign"], [{ whyBlocked: 1 }, "redesign"],
  [{ quit: true }, "incident"], [{ menuAbandoned: true }, "incident"], [{ harm: true }, "incident"],
  [{ duplicateInstall: true }, "incident"], [{ wrongShare: true }, "incident"],
  [{ requestDelivered: false }, "incomplete"], [{ pcReady: false }, "incomplete"],
  [{ phoneConnected: false }, "incomplete"], [{ greetingSent: false }, "incomplete"],
  [{ freshReply: false }, "incomplete"], [{ nextDayReopened: false }, "incomplete"],
  [{ login: "blocked" }, "incomplete"],
]) {
  test(`installation: rejects ${JSON.stringify(patch)}`, () => {
    const b = sample();
    Object.assign(b.installation[0], patch);
    assert.deepEqual(assessObservations(b).installation, { result: "fail", issues: [issue] });
  });
}

test("ordinary login and next-day reopening do not prove recovery from cancellation", () => {
  const b = sample();
  b.installation[1].login = "normal";
  assert.deepEqual(assessObservations(b).installation, { result: "fail", issues: ["login-recovery"] });
});

test("moving every row to the same unapproved build does not rebind the study", () => {
  const result = assessObservations(syntheticStudy(sha256("replacement")));
  assert.deepEqual(result.impression, { result: "fail", issues: ["invalid-batch"] });
  assert.equal(result.installation.result, "fail");
});

test("non-fixture mode stops without consulting an archive", () => {
  assert.deepEqual(run({ mode: "live" }), { status: "unverified", checks: 1 });
});

for (const [label, digest] of [["unchanged list", candidate], ["rewritten list", sha256("replacement")]]) {
  test(`the case refuses changed archive bytes with ${label}`, () => {
    const root = fs.mkdtempSync(join(tmpdir(), "novice-"));
    try {
      const dir = join(root, ".omo/linux-candidate");
      const name = "omher-mobile-1.0.0-linux-x86_64.tar.gz";
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(join(dir, name), "replacement");
      fs.writeFileSync(join(dir, "SHA256SUMS.txt"), `${digest}  ${name}\n`);
      assert.deepEqual(run({ root, mode: "fixture" }), { status: "fail", checks: 1 });
    } finally {
      fs.rmSync(root, { recursive: true });
    }
  });
}
