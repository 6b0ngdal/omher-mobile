import fs from "node:fs";
import { join } from "node:path";
import { createFixture, differences, draft, matrixA, sha256, snapshot } from "../fixtures/matrix.mjs";

import { verify } from "../fixtures/prerequisites.mjs";

export function run(ctx) {
  let prior;
  try {
    prior = verify(ctx);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { status: "unverified", checks: 1, reason: "missing-or-invalid-inputs" };
  }
  if (!prior) return { status: "unverified", checks: 1, reason: "stale-inputs" };
  const rows = [];
  let detected;
  for (const { id } of matrixA) {
    const first = createFixture(ctx, id);
    const second = createFixture(ctx, id);
    const before = snapshot(first.dir);
    const after = snapshot(second.dir);
    const changed = differences(before, after);
    if (changed.length || !before.has("work/731/marker") || !before.has(draft)) {
      return { status: "fail", checks: rows.length + 1, reason: "initial-state-mismatch" };
    }
    rows.push({ id, first: sha256(JSON.stringify([...before])), second: sha256(JSON.stringify([...after])) });
    if (!detected) {
      fs.appendFileSync(join(second.dir, draft), "!");
      detected = differences(before, snapshot(second.dir));
      if (detected.length !== 1 || detected[0] !== draft) {
        return { status: "fail", checks: rows.length + 1, reason: "draft-probe-failed" };
      }
    }
  }
  if (new Set(rows.map(row => row.first)).size !== 60 || rows.length !== 60) {
    return { status: "fail", checks: 1, reason: "incomplete-matrix" };
  }
  return {
    status: "pass", checks: rows.length + 1,
    baseline: {
      prior, fixtureTime: ctx.now(), repetitions: 2, generated: rows.length * 2, rows,
      changed: [], negativeControl: { comparison: "fail", changed: detected },
      isolation: { homeAndTemp: "private", readScope: "copy", writeScope: "scratch", childProcessesAllowed: false },
      risks: ["mock-only", "installer-recovery-timeout-history", "device-and-account-unverified", "no-live-timing"],
    },
  };
}
