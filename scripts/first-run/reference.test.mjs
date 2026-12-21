import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { run } from "./cases/reference.mjs";
import { changedSelection, checkPosts, compareRoutes, matchesAsset, validFrames } from "./reference.mjs";

// Follow the baseline suite when the repository's existing collector runs this file.
const { test } = await (process.env.VITEST ? import("vitest") : import("node:test"));

const view = path => ({ path, doc: { path }, status: 200 });
const map = ["/", "/guide/", "/ko/"];

test("arrival order does not change route coverage", () => {
  const result = compareRoutes(map, map.toReversed().map(view));
  assert.deepEqual(result, { missing: [], extra: [], blocked: [] });
});

for (const replacement of [[], ["/"], ["/new/"], ["/guide"]]) {
  test(`a deleted guide is missing even with replacement ${JSON.stringify(replacement)}`, () => {
    const records = ["/ko/", "/", ...replacement].map(view);
    const result = compareRoutes(map, records);
    assert.deepEqual(result, { missing: ["/guide/"], extra: replacement, blocked: [] });
  });
}

test("a successful redirect and an error page both block the requested views", () => {
  const records = map.map(view);
  records[1].doc.path = "/";
  records[2].status = 404;
  assert.deepEqual(compareRoutes(map, records).blocked, ["/guide/", "/ko/"]);
});

function frameSet() {
  return { w: 390, frames: [0, 0.5, 1].map(f => ({ f, bytes: 821, box: [390, 844, Math.round(901 * f), 1745] })) };
}

test("rounded half scroll is a valid middle view", () => {
  assert.equal(validFrames(frameSet()), true);
});

for (const [label, change] of [
  ["wrong viewport", frames => { frames[1].box[0] = 1440; }],
  ["empty photo", frames => { frames[0].bytes = 0; }],
  ["repeated top", frames => { frames[1].box[2] = 0; }],
  ["missing end", frames => { frames.pop(); }],
  ["unreported position", frames => { frames[0].box[2] = null; }],
]) {
  test(`${label} cannot stand in for complete coverage`, () => {
    const input = frameSet();
    change(input.frames);
    assert.equal(validFrames(input), false);
  });
}

test("an already selected lower tab is not a switch in the top selector", () => {
  const selected = ["CURL", "PS1"];
  assert.equal(changedSelection({ before: { selected }, after: { selected } }, "CURL", "PS1"), false);
});

test("a switch can leave a different tab group unchanged", () => {
  const input = { before: { selected: ["CURL", "CURL"] }, after: { selected: ["PS1", "CURL"] } };
  assert.equal(changedSelection(input, "CURL", "PS1"), true);
});

test("switching only the lower copy does not prove a top tab change", () => {
  const input = { before: { selected: ["CURL", "CURL"] }, after: { selected: ["CURL", "PS1"] } };
  assert.equal(changedSelection(input, "CURL", "PS1"), false);
});

function posts() {
  const intro = [], threads = [], redirects = [];
  for (let id = 1; id <= 6; id++) {
    const url = `https://www.threads.com/share/example${id}`;
    const post = `@example/post${id}`;
    intro.push(`|${url}|${post}|goal|`);
    threads.push(`|${id}|${url}|\`${post}\`|hook|still|apply|omit|limited|12|`);
    redirects.unshift({ url, observed: "unverified", responses: [302], relatedSiteScreens: [id],
      requests: [["GET", "Document", true, url], ["GET", "Document", false, `https://www.threads.com/@example/post/post${id}`]] });
  }
  return { intro: intro.join("\n"), threads: threads.join("\n"), redirects };
}

test("six matched posts in different orders prove coverage but not playback", () => {
  const result = checkPosts(posts());
  assert.equal(result.status, "pass");
  assert.deepEqual(result.screens.T1, [1]);
  assert.equal(result.fullVideo, "unverified");
});

for (const id of [1, 2, 3, 4, 5, 6]) {
  test(`a blank field in observation ${id} identifies the unverified scope`, () => {
    const input = posts();
    const lines = input.threads.split("\n");
    const cells = lines[id - 1].split("|");
    cells[id + 3] = "   ";
    lines[id - 1] = cells.join("|");
    const result = checkPosts({ ...input, threads: lines.join("\n") });
    assert.equal(result.status, "unverified");
    assert.deepEqual(result.missing, [`T${id}`]);
  });
}

test("six rows cannot hide a duplicated post replacing another", () => {
  const input = posts();
  const lines = input.threads.split("\n");
  lines[3] = lines[2];
  assert.deepEqual(checkPosts({ ...input, threads: lines.join("\n") }).missing, ["T4"]);
});

test("a share pointing to another original does not count as a body observation", () => {
  const input = posts();
  input.redirects[0].requests[1][3] = input.redirects[1].requests[1][3];
  assert.deepEqual(checkPosts(input).missing, ["T6"]);
});

test("a substituted photo of identical size fails the manifest check", () => {
  const original = Buffer.from([1, 7, 3]);
  const manifest = [original.length, createHash("sha256").update(original).digest("hex")];
  assert.equal(matchesAsset(Buffer.from([1, 7, 4]), manifest), false);
});

test("a checkout without the private bundle cannot pass the runner", () => {
  const root = join(process.cwd(), ".omo", "absent-reference-test");
  const result = run({ root, evidenceDir: root, mode: "fixture" });
  assert.equal(result.status, "unverified");
  assert.deepEqual(result.issues, ["missing-or-invalid-input"]);
});

test("the fixture entry point refuses live verification", () => {
  assert.equal(run({ mode: "live" }).status, "unverified");
});
