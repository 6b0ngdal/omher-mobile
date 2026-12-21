import fs from "node:fs";
import { join } from "node:path";
import { sha256, snapshot } from "../fixtures/matrix.mjs";
import { verify } from "../fixtures/prerequisites.mjs";

const device = `${process.platform}-${process.arch}`;
const local = `.omo/evidence/first-run/1050/${device}/local`;
const script = "scripts/first-run";
const intro = ".omo/evidence/first-run-190417/threads-intro.ko.md";
const landing = ["README.md", "docs/start/", "docs/images/start/", intro];
const phone = ["src/", "remote/", "e2e/", "index.html", "vite.config.ts", "playwright.config.ts"];
const setup = ["setup/inspect.mjs", "setup/journey.mjs"];
const install = ["setup/", `${script}/catalog.mjs`, `${script}/cases/release.mjs`, `${script}/cases/profiles.mjs`];

// Q's task numbers are positional. Only these paths (never paths supplied by a receipt) are read.
export function auditInputs() {
  const sources = {
    baseline: [...phone, `${script}/collect.mjs`, `${local}/baseline-inputs.json`, `${local}/prerequisites/`,
      ...["installer-parent.md", "welcome.md", "installer-parent-full.log", "welcome.log"].map(file => `${local}/${file}`)],
    inspect: setup,
    release: ["setup/release.mjs", `${script}/catalog.mjs`, "scripts/build-release-bundle.sh"],
    profiles: [...setup, "setup/profiles.mjs", "remote/install-profiles.test.mjs"],
    "host-probe": ["setup/hosts/contract.mjs", "setup/hosts/probes/", "remote/", "docs/host-support.md"],
    linux: ["setup/hosts/linux.mjs", "setup/hosts/contract.mjs", "setup/inspect.mjs", "setup/package/linux.mjs",
      "setup/release.mjs", `${script}/catalog.mjs`, `${script}/cases/release.mjs`, "remote/install-service.sh",
      "remote/install-service.test.mjs", "remote/installerFixture.mjs"],
    windows: ["setup/hosts/windows.mjs", "setup/package/windows/", "setup/hosts/contract.mjs"],
    macos: ["setup/hosts/macos.mjs", "setup/package/macos/", "setup/hosts/contract.mjs"],
    lifecycle: install,
    connect: [...setup, "setup/connect/", "remote/access.mjs", "remote/server.mjs"],
    progress: [...setup, "setup/progress/"],
    landing: [...landing, `${script}/landing.mjs`, `${script}/landing-client.mjs`, `${script}/landing-server.mjs`],
    agent: [...install, ...landing, "INSTALL-AGENT.md", `${script}/cases/lifecycle.mjs`],
    handoff: [...setup, "setup/connect/", "setup/handoff/", "setup/progress/"],
    icons: [...phone, "setup/handoff/"],
    reply: phone,
    reference: [`${script}/reference.mjs`, ".omo/evidence/first-run-190417/", `${local}/reference/`,
      `${local}/before/`, "docs/design/phone-journey.md", intro],
    visual: [...phone, `${local}/visual/`],
    timing: [...phone, ...landing, `${script}/timing.mjs`, `${local}/timing-raw.json`, `${local}/timing-stall.json`,
      ".omo/before/dist/", ".omo/timing-private/dist/"],
    resume: phone,
    package: [...phone, ...landing, ...install, "INSTALL-AGENT.md",
      `${script}/package.mjs`, "scripts/build-release-bundle.sh", "scripts/build-release-bundle.test.mjs"],
    novice: [...phone, ...landing, "docs/qa/first-use.md", `${script}/package.mjs`],
  };
  return Object.entries(sources).map(([name, paths], i) => ({
    task: i + 1, name, paths: [`${script}/cases/${name}.mjs`, `${script}/qa.mjs`, `${script}/fixtures/`,
      `${script}/fixtures/worker.mjs`, `${script}/fixtures/matrix.mjs`,
      "package.json", "pnpm-lock.yaml", ...paths],
  }));
}

const criteria = {
  "IS-1": [12, 13, 17, 22], "IS-2": [2, 5, 6, 7, 8, 21], "IS-3": [1, 4, 9, 20],
  "IS-4": [3, 9, 21], "IS-5": [2, 6, 11, 13, 16], "IS-6": [10, 14], "IS-7": [12, 14, 15, 18],
  "IS-8": [16, 20, 21], "IS-9": [17, 18, 19, 20], "IS-10": [1, 12, 17, 19, 21, 22],
};
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const outcomes = ["pass", "fail", "unverified"];

function read(path) {
  const stat = fs.lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || fs.realpathSync(path) !== path) throw new TypeError("unsafe file");
  return fs.readFileSync(path);
}

function fingerprint(path) {
  const stat = fs.lstatSync(path);
  if (path.endsWith("/")) {
    if (!stat.isDirectory()) throw new TypeError("missing directory");
    const entries = snapshot(path.slice(0, -1));
    if (!entries.size) throw new TypeError("empty directory");
    return sha256(JSON.stringify([...entries]));
  }
  const bytes = read(path);
  if (!bytes.length) throw new TypeError("empty file");
  return sha256(JSON.stringify([stat.mode & 0o777, sha256(bytes)]));
}

function receipt({ root, dir, files }, { task, name }) {
  const raw = read(join(dir, `task-${task}-bongdal-pocket-first-run.json`));
  const r = JSON.parse(raw);
  const { runId, status, mode, startedAt, endedAt, cleanup } = r;
  const fields = ["version", "task", "name", "candidate", "device", "node", "kernel", "live", "demonstration",
    "runId", "status", "mode", "startedAt", "endedAt", "cleanup", "checks", "reason"];
  if (task === 1) fields.push("baseline");
  const validTime = time => typeof time === "string" && Date.parse(time) <= Date.now() &&
    new Date(time).toISOString() === time;
  if (r.version !== 1 || r.task !== task || r.name !== name || r.candidate !== "1050" ||
      r.device !== device || r.node !== process.version || typeof r.kernel !== "string" || !r.kernel ||
      r.live !== "unverified" || Object.keys(r).some(key => !fields.includes(key)) ||
      r.demonstration !== "not-tested" || !outcomes.includes(status) || !["fixture", "live"].includes(mode) ||
      !validTime(startedAt) || !validTime(endedAt) || startedAt > endedAt ||
      typeof runId !== "string" || !uuid.test(runId) || !raw.equals(read(join(dir, `${name}-${runId}.json`)))) {
    throw new TypeError("invalid receipt");
  }
  if (mode === "live" && (status !== "unverified" || r.reason !== "live-not-authorized" ||
      r.checks !== undefined || cleanup.ports.length || cleanup.workerExited !== null ||
      cleanup.scratchRemoved !== null || cleanup.portsReleased !== null)) {
    throw new TypeError("unauthorized live claim");
  }
  const ports = cleanup.ports;
  if (status === "pass" && (r.reason !== undefined || !Number.isSafeInteger(r.checks) || r.checks < 1 ||
      cleanup.workerExited !== true || cleanup.scratchRemoved !== true || cleanup.portsReleased !== true ||
      !Array.isArray(ports) || ports.length !== 2 || new Set(ports).size !== 2 ||
      !ports.every(port => Number.isInteger(port) && port > 0 && port <= 65535))) {
    throw new TypeError("incomplete pass");
  }
  const result = { runId, status, mode, receipt: sha256(raw) };
  // E(1) already has an execution-time input binding. A later review cannot replace it.
  if (task === 1 && status === "pass") {
    const prior = verify({ root, evidenceDir: dir });
    if (!prior || JSON.stringify(r.baseline?.prior) !== JSON.stringify(prior)) {
      return { ...result, stale: "stale-baseline" };
    }
  }
  // Do not accept an alias rolled back to an older, otherwise authentic pair.
  for (const file of files) {
    if (!file.startsWith(`${name}-`) || !file.endsWith(".json")) continue;
    const id = file.slice(name.length + 1, -5);
    if (!uuid.test(id) || id === runId) continue;
    const other = JSON.parse(read(join(dir, file)));
    if (other.runId !== id || other.task !== task || other.name !== name ||
        !validTime(other.startedAt) || other.startedAt >= startedAt ||
        !validTime(other.endedAt) || other.endedAt > startedAt) {
      return { ...result, stale: "stale-alias" };
    }
  }
  return result;
}

// The parent reviews this snapshot, not an automatic assertion that fixtures met the plan.
export function reviewCandidate(root = process.cwd()) {
  const dir = join(root, local);
  if (fs.realpathSync(dir) !== dir) throw new TypeError("unsafe evidence");
  const files = fs.readdirSync(dir);
  const cache = new Map();
  const tasks = auditInputs().map(spec => {
    const { task, name, paths } = spec;
    const issues = [];
    let result;
    try {
      result = receipt({ root, dir, files }, spec);
      if (result.stale) issues.push(result.stale);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      issues.push(error.code === "ENOENT" ? "missing-receipt" : "invalid-receipt");
    }
    if (name === "timing") {
      for (const file of ["timing-focused.json", "timing-cadence.json"]) {
        if (files.includes(file)) paths.push(`${local}/${file}`);
      }
    }
    const inputs = {};
    for (const path of paths) {
      try {
        if (!cache.has(path)) cache.set(path, fingerprint(join(root, path)));
        inputs[path] = cache.get(path);
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        issues.push(`invalid-input:${path}`);
      }
    }
    return { task, name, ...result, inputs, issues, review: "unverified" };
  });
  return { version: 1, candidate: "1050", device, live: "unverified", criteria: structuredClone(criteria), tasks };
}

function matches(reviewed, current) {
  const ids = new Set();
  for (const row of current.tasks) {
    const review = reviewed?.tasks?.[row.task - 1]?.review;
    if (row.issues.length || ids.has(row.runId) || !outcomes.includes(review) ||
        (review === "pass" && row.status !== "pass")) return false;
    ids.add(row.runId);
  }
  const tasks = current.tasks.map((row, i) => ({ ...row, review: reviewed.tasks[i].review }));
  return JSON.stringify(reviewed) === JSON.stringify({ ...current, tasks });
}

// Outside the worker only. Pin once in a fresh candidate, never refresh a changed review in place.
export function freezeAudit(reviewed, root = process.cwd()) {
  if (!matches(reviewed, reviewCandidate(root))) throw new TypeError("incomplete or changed review");
  const raw = JSON.stringify(reviewed, null, 2) + "\n";
  const path = join(root, local, "audit-inputs.json");
  const options = { flag: "wx", mode: 0o400 };
  fs.writeFileSync(path, raw, options);
  fs.writeFileSync(`${path}.sha256`, sha256(raw) + "\n", options);
  return sha256(raw);
}

function aggregate(states) {
  if (states.includes("fail")) return "fail";
  return states.every(status => status === "pass") ? "pass" : "unverified";
}

// A pass concerns the reviewed fixtures only. Q strips the diagnostic rows and keeps live unverified.
export function run({ root, evidenceDir, mode }) {
  if (mode !== "fixture") return { status: "unverified", checks: 1 };
  if (evidenceDir !== join(root, local)) return { status: "fail", checks: 1 };
  const current = reviewCandidate(root);
  const path = join(evidenceDir, "audit-inputs.json");
  let manifest = "fail";
  let reviewed;
  try {
    const raw = read(path);
    if (read(`${path}.sha256`).toString() === sha256(raw) + "\n") {
      const saved = JSON.parse(raw);
      if (matches(saved, current)) {
        reviewed = saved;
        manifest = "pass";
      }
    }
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    if (error.code === "ENOENT") manifest = "unverified";
  }
  const states = current.tasks.map((row, i) => row.issues.length ? "fail" :
    aggregate([row.status, reviewed?.tasks[i].review]));
  const rows = Object.entries(criteria).map(([id, tasks]) => ({
    id, tasks: [...tasks], status: aggregate(tasks.map(task => states[task - 1])),
  }));
  return { status: aggregate([manifest, ...states, ...rows.map(row => row.status)]),
    checks: 1 + states.length + rows.length, live: "unverified", manifest, rows };
}
