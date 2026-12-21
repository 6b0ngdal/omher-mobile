import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fingerprint, replay, summarize } from "../timing.mjs";

// The QA worker has no subprocess permission. Replay the browser observations
// here, never a caller-provided summary or a developer-server benchmark.
export async function run({ root, mode, evidenceDir }) {
  const raw = join(evidenceDir, "timing-raw.json");
  const control = join(evidenceDir, "timing-stall.json");
  const dist = join(root, ".omo/timing-private/dist");
  if (mode !== "fixture" || !existsSync(raw) || !existsSync(dist) || !existsSync(control)) {
    return { status: "unverified", checks: 1 };
  }
  const { sample } = JSON.parse(readFileSync(control, "utf8"));
  const { failures } = summarize("still", [sample], "no-preference");
  if (sample.first < 150 || !failures.includes("stall") || !failures.includes("response")) return { status: "fail", checks: 1 };
  const record = JSON.parse(readFileSync(raw, "utf8"));
  const focused = join(evidenceDir, "timing-focused.json");
  const cadence = join(evidenceDir, "timing-cadence.json");
  const result = replay(record, existsSync(focused) ? JSON.parse(readFileSync(focused, "utf8")) : undefined,
    existsSync(cadence) ? JSON.parse(readFileSync(cadence, "utf8")) : []);
  if (result.fixture !== "valid" || fingerprint(dist).digest !== record.candidate.digest ||
      fingerprint(join(root, ".omo/before/dist")).digest !== record.before.digest) {
    return { status: "fail", checks: 1 };
  }
  return { status: result.budget, checks: Object.keys(result.groups).length };
}
