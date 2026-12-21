import { createHash } from "node:crypto";
import { readdirSync, readFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

export const modes = ["no-preference", "reduce"];
export const builds = ["before", "candidate"];
export const copies = ["still", "clip", "failed", "pending"];
export const interactions = [
  "enter", "drawer", "sheet", "bot", "keyboard", "compose", "settings", "back",
  "scroll", "rapid", "interrupt",
];
export const network = { offline: false, latency: 80, downloadThroughput: 2500000, uploadThroughput: 2500000 };
export const original = "c4fb0ee60875b7df77950b28d1337c2516f8b3ec668726f35f14a213ab82b083";
const hash = data => createHash("sha256").update(data).digest("hex");

export function fingerprint(dir) {
  const files = [];
  for (const path of readdirSync(dir, { recursive: true }).sort()) {
    const file = join(dir, path);
    const stat = lstatSync(file);
    if (stat.isDirectory()) continue;
    if (!stat.isFile()) throw new TypeError("Unexpected build entry");
    files.push([path, stat.size, hash(readFileSync(file))]);
  }
  return { files: files.length, bytes: files.reduce((n, [, size]) => n + size, 0), digest: hash(JSON.stringify(files)) };
}

const duration = n => Number.isFinite(n) && n >= 0;
export function describe(samples) {
  if (!samples.length || !samples.every(duration)) throw new RangeError("Invalid timing series");
  const values = [...samples].sort((a, b) => a - b);
  const n = values.length;
  return {
    n, median: (values[Math.floor((n - 1) / 2)] + values[Math.floor(n / 2)]) / 2,
    p95: values[Math.ceil(n * 0.95) - 1], worst: values[n - 1],
  };
}

export function frames(gaps) {
  const stats = describe(gaps);
  // Remove sub-nanosecond timestamp subtraction noise only for comparisons.
  const compared = gaps.map(ms => Math.round(ms * 1_000_000) / 1_000_000);
  const slow = compared.filter(ms => ms > 33.4).length;
  const stalls = compared.filter(ms => ms >= 100).length;
  return { ...stats, slow, stalls, slowRate: slow / gaps.length };
}

// The observer is independent of the limits. A bad fixture is never a slow phone.
function invalid(scene, value) {
  if (!value || !duration(value.ready) || value.ready === 0 || !duration(value.hidden)) return true;
  if (scene === "new" || scene === "return") {
    return !duration(value.ttfb) || !duration(value.server) || !duration(value.assets) ||
      value.ttfb === 0 || value.server === 0 || value.assets === 0 ||
      value.ai !== null || !duration(value.cached) || (scene === "return" ? !value.cached : value.cached !== 0);
  }
  if (!duration(value.first) || !duration(value.stable) || value.first > value.stable ||
      value.ready > value.stable || !Array.isArray(value.gaps) || !value.gaps.length ||
      !value.gaps.every(n => duration(n) && n > 0) || !Array.isArray(value.motion) ||
      !value.motion.every(duration)) return true;
  if (copies.includes(scene)) return value.copied !== true || value.media !== scene || !duration(value.available) ||
    value.requested !== (scene !== "still") || value.pending !== (scene === "pending");
  if (scene === "interrupt") return value.lines !== 20000 || value.sameTarget !== true ||
    value.writes !== 1 || !(value.during > 0 && value.during < 20000) || !duration(value.receipt);
  if (scene === "scroll") return value.messages !== 5000 || !(value.distance > 0);
  if (scene === "compose") return value.composed !== true;
  if (scene === "enter") return value.absentAtStart !== true || value.destination !== '[data-testid="home-bot-row"]';
  if (scene === "rapid") return value.switches !== 3 || value.observations?.length !== 3 ||
    value.observations.some((observation, index) => invalid("bot", observation) ||
      observation.absentAtStart !== true || observation.current !==
        `[data-testid="bot-${index === 1 ? "default" : "omh-tui"}"][aria-current="true"]`);
  return false;
}

export function summarize(scene, samples, mode) {
  if (!samples.length || samples.some(s => invalid(scene, s))) throw new TypeError(`Invalid ${scene} fixture`);
  const metrics = {};
  const failures = [];
  for (const key of ["ready", "first", "stable", "hidden", "ttfb", "server", "available", "receipt"]) {
    if (key in samples[0]) metrics[key] = describe(samples.map(s => s[key]));
  }
  if (metrics.first?.p95 > 100) failures.push("response");
  if (["drawer", "sheet", "bot", "settings", "back", "rapid"].includes(scene) && metrics.ready.worst > 250) failures.push("actionable");
  if (scene === "new" && metrics.ready.p95 > 3000 || scene === "return" && metrics.ready.p95 > 1500) failures.push("startup");
  if (metrics.receipt?.p95 > 100) failures.push("interrupt");
  if (metrics.first) {
    metrics.frames = frames(samples.flatMap(s => s.gaps));
    if (metrics.frames.slowRate > 0.05) failures.push("slow-frames");
    if (metrics.frames.stalls) failures.push("stall");
    const motion = samples.flatMap(s => s.motion);
    if (motion.length) {
      metrics.motion = describe(motion);
      if (mode === "reduce" && motion.some(ms => ms > 0)) failures.push("decorative-motion");
      const max = ["drawer", "sheet", "settings", "back", "bot", "rapid"].includes(scene) ? 240 : 200;
      if (mode === "no-preference" && motion.some(ms => ms < 140 || ms > max)) failures.push("motion");
    }
  }
  return { metrics, failures };
}

export function compare(current, baseline, keys) {
  return keys.filter(k => current[k].p95 > baseline[k].p95 * 1.05);
}

// Keep superseded observations intact. Only these two destinations had an
// ambiguous witness. Refuse missing pairs and unrelated replacement samples.
export function replay(record, correction, cadence = []) {
  if (record?.runs?.[0]?.samples?.enter?.absentAtStart) return audit(record);
  const bad = { fixture: "invalid", budget: "unverified", reason: "focused evidence" };
  if (!correction || !Array.isArray(record?.runs) || !Array.isArray(correction.runs) ||
      correction.runs.length !== record.runs.length ||
      !["browser", "device", "before", "candidate", "network"].every(key => isDeepStrictEqual(record[key], correction[key]))) {
    return bad;
  }
  const runs = [];
  let calibrated = 0;
  const duplicate = new Set(record.runs.filter(r => r.periods?.includes(0)).map(r => `${r.mode}/${r.round}`));
  for (const [index, row] of record.runs.entries()) {
    const fix = correction.runs[index];
    if (!fix || fix.mode !== row.mode || fix.build !== row.build || fix.round !== row.round ||
        fix.errors !== 0 || fix.guards !== (row.round === 0) ||
        !isDeepStrictEqual(Object.keys(fix.samples ?? {}).sort(), ["enter", "rapid"])) return bad;
    const measured = { ...row, samples: { ...row.samples, ...fix.samples } };
    if (duplicate.has(`${row.mode}/${row.round}`)) {
      const replacement = cadence[calibrated++];
      if (!replacement || replacement.mode !== row.mode || replacement.build !== row.build ||
          replacement.round !== row.round) return bad;
      measured.periods = replacement.periods;
      measured.hz = replacement.hz;
    }
    runs.push(measured);
  }
  if (calibrated !== cadence.length) return bad;
  return audit({ ...record, runs });
}

// Cold visits count from the first navigation. The three exercise rounds are
// retained separately, never pooled with the thirty interaction observations.
export function audit(record) {
  const invalid = reason => ({ fixture: "invalid", budget: "unverified", reason });
  if (record?.before?.digest !== original || record.before.files !== 388 ||
      !record.candidate?.digest || !record.browser || !record.device ||
      !Object.entries(network).every(([k, v]) => record.network?.[k] === v) ||
      !Array.isArray(record.runs) || record.runs.length !== 132) return invalid("environment");
  const groups = {};
  const warmup = {};
  const failures = [];
  const regressions = [];
  let at = 0;
  for (const mode of modes) {
    for (let round = 0; round < 33; round++) {
      for (const build of round % 2 ? [...builds].reverse() : builds) {
        const row = record.runs[at++];
        if (row?.mode !== mode || row.build !== build || row.round !== round ||
            !duration(row.hz) || !row.hz || row.errors !== 0 || !Array.isArray(row.periods) ||
            row.periods.length !== 12 || !row.periods.every(t => duration(t) && t > 0) ||
            row.hz !== 1000 / [...row.periods].sort((a, b) => a - b)[5]) return invalid(`pair ${at}`);
        const names = ["new", "return", ...interactions, ...(build === "candidate" ? copies : [])];
        for (const name of names) {
          const bucket = round < 3 && name !== "new" ? warmup : groups;
          (bucket[`${mode}/${build}/${name}`] ??= []).push(row.samples?.[name]);
        }
      }
    }
  }
  for (const table of [warmup, groups]) {
    for (const [label, rows] of Object.entries(table)) {
      const [mode, , scene] = label.split("/");
      try {
        table[label] = summarize(scene, rows, mode);
      } catch (error) {
        if (!(error instanceof TypeError || error instanceof RangeError)) throw error;
        return invalid(label);
      }
    }
  }
  // Round 3 starts with the candidate. Finish *both* summaries before
  // comparing; insertion order is deliberately different after warm-up.
  for (const [label, { metrics, failures: issues }] of Object.entries(groups)) {
    const [mode, build, scene] = label.split("/");
    if (build === "before") continue;
    if (issues.length) failures.push({ label, issues });
    const copy = copies.includes(scene);
    const ref = groups[copy ? `${mode}/candidate/still` : `${mode}/before/${scene}`];
    const keys = copy ? ["available", "first", "ready"] :
      ["first", "ready", "stable", "server", "receipt"].filter(k => k in metrics);
    const slower = compare(metrics, ref.metrics, keys);
    if (slower.length) regressions.push({ label, slower });
  }
  const rates = {};
  for (const mode of modes) {
    for (const build of builds) {
      const runs = record.runs.filter(r => r.build === build && r.mode === mode);
      rates[`${mode}/${build}`] = describe(runs.map(r => 1000 / describe(r.periods).median));
    }
  }
  return { fixture: "valid", budget: failures.length || regressions.length ? "fail" : "pass",
    hz: rates, groups, warmup, failures, regressions };
}
