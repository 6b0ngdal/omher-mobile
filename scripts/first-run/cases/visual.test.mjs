import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accepts, run } from "./visual.mjs";

const { test, afterEach } = await (process.env.VITEST ? import("vitest") : import("node:test"));
const evidenceDirs = [];
afterEach(() => {
  for (const dir of evidenceDirs.splice(0)) rmSync(dir, { recursive: true });
});

test("no captures and real devices cannot be certified by the fixture", () => {
  const evidenceDir = mkdtempSync(join(tmpdir(), "visual-"));
  evidenceDirs.push(evidenceDir);
  assert.equal(run({ mode: "live", evidenceDir }).status, "unverified");
  assert.equal(run({ mode: "fixture", evidenceDir }).status, "unverified");
  writeFileSync(join(evidenceDir, "visual"), "not a directory");
  assert.notEqual(run({ mode: "fixture", evidenceDir }).status, "pass");
});

test("reject covered input in portrait and landscape, including a one-pixel obstruction", () => {
  for (const [scene, width, height, bottom] of [["keyboard", 390, 844, 534], ["rotated", 640, 360, 220]]) {
    const target = { scene, width, height, lang: "ko", theme: "dark" };
    const row = { ...target, narrow: true, top: bottom - 44, bottom, left: 8, right: width - 8,
      overflow: 0, clips: [], overlap: 0 };
    assert.equal(accepts(row, target), true);
    assert.equal(accepts({ ...row, bottom: bottom + 1 }, target), false);
    assert.equal(accepts({ ...row, left: -1 }, target), false);
  }
});

test("large guide cannot pass with a small counter, clipped text or crowded controls", () => {
  const target = { scene: "guide", width: 320, height: 568, lang: "ko", theme: "light", scale: 200 };
  const row = { ...target, narrow: true, top: 48, bottom: 144, left: 12, right: 308, overflow: 0,
    clips: [], overlap: 0, touch: 44, marker: 36, font: 32, label: 10, headingContrast: 3, bodyContrast: 4.5 };
  assert.equal(accepts(row, target), true);
  for (const change of [{ touch: 43 }, { marker: 24 }, { font: 16 }, { bodyContrast: 4.49 },
    { headingContrast: 2.99 }, { overlap: 1 }, { overflow: 1 }, { clips: ["li"] }, { bottom: 332 }]) {
    assert.equal(accepts({ ...row, ...change }, target), false);
  }
});

test("700 must leave narrow mode with exactly the original masked pixels", () => {
  const target = { scene: "desktop", width: 700, height: 844, lang: "ja", theme: "dark", scale: 100 };
  const row = { ...target, narrow: false, top: 500, bottom: 610, left: 260, right: 660, clips: [],
    overlap: 0, overflow: 0, digest: "old", control: "old" };
  assert.equal(accepts(row, target, row), true);
  assert.equal(accepts({ ...row, digest: "different" }, target, row), false);
  assert.equal(accepts({ ...row, control: "different" }, target, row), false);
  assert.equal(accepts({ ...row, narrow: true }, target, row), false);
});
