import fs from "node:fs";
import { join } from "node:path";
import { sha256 } from "./matrix.mjs";

export const commands = {
  installer: ["./node_modules/.bin/vitest", "run", "remote/install-service.test.mjs", "--reporter=verbose"],
  welcome: ["./node_modules/.bin/playwright", "test", "e2e/phone-welcome.spec.ts", "--workers=1",
    "--config=scripts/first-run/fixtures/welcome.config.mjs"],
};
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const historical = [
  ".omo/plans/bongdal-pocket-first-run.md", ".omo/drafts/bongdal-pocket-first-run.md",
  "remote/install-service.sh", "remote/install-service.test.mjs", "remote/installerFixture.mjs",
  "e2e/mock-bridge.mjs", "e2e/phone-welcome.spec.ts",
];
const previous = ["installer-parent.md", "welcome.md", "installer-parent-full.log", "welcome.log"];

function readInput(path) {
  const stat = fs.lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || fs.realpathSync(path) !== path) throw new TypeError("invalid input");
  return fs.readFileSync(path);
}

function tree(path) {
  if (fs.realpathSync(path) !== path) throw new TypeError("invalid tree");
  return sha256(JSON.stringify(fs.readdirSync(path).sort().map(file => {
    const child = join(path, file);
    return [file, fs.lstatSync(child).isDirectory() ? tree(child) : sha256(readInput(child))];
  })));
}

export function inputs({ root, evidenceDir }) {
  const raw = readInput(join(evidenceDir, "baseline-inputs.json"));
  const folder = join(evidenceDir, "prerequisites");
  const first = fs.readdirSync(folder).sort()[0];
  if (!raw.equals(readInput(join(folder, first, "handoff.json")))) throw new TypeError("replaced history");
  const proof = JSON.parse(raw);
  if (proof.candidate !== "1050" || !/^[a-f0-9]{7,40}$/.test(proof.head) ||
      !/^[a-f0-9]{64}$/.test(proof.independentCheck) || proof.identicalFiles !== 1845 ||
      proof.originalDirty !== 56 || proof.publicDirty !== 7 ||
      !Array.isArray(proof.differentFiles) || proof.differentFiles.length) throw new TypeError("invalid history");
  for (const file of previous) {
    if (sha256(readInput(join(evidenceDir, file))) !== proof.inputs[file]) throw new TypeError("changed history");
  }
  const sources = { src: tree(join(root, "src")) };
  for (const file of [...historical, "package.json", "pnpm-lock.yaml", "index.html", "vite.config.ts",
    "playwright.config.ts", "e2e/global-setup.ts", "e2e/mock-call.ts", "e2e/motion.ts", "e2e/term-find-helpers.ts",
    "scripts/first-run/fixtures/welcome.config.mjs"]) {
    sources[file] = sha256(readInput(join(root, file)));
  }
  // Never update the handoff's source hashes when a later task reruns both suites.
  const changed = historical.filter(file => {
    if (!/^[a-f0-9]{64}$/.test(proof.inputs[file])) throw new TypeError("missing historical digest");
    return sources[file] !== proof.inputs[file];
  });
  if (changed.some(file => file.startsWith(".omo/"))) throw new TypeError("changed plan");
  return {
    inputs: sha256(raw), head: proof.head, independentCheck: proof.independentCheck,
    originalDirty: proof.originalDirty, publicDirty: proof.publicDirty, identicalFiles: proof.identicalFiles,
    differentFiles: [], changedSinceHandoff: changed, sources,
  };
}

export function latest(folder) {
  if (fs.realpathSync(folder) !== folder) throw new TypeError("invalid collection directory");
  const names = fs.readdirSync(folder).sort();
  for (const [i, name] of names.entries()) {
    if (!name.startsWith(`${String(i + 1).padStart(8, "0")}-`) || !uuid.test(name.slice(9))) {
      throw new TypeError("ambiguous sequence");
    }
  }
  return names.at(-1);
}

// Compare the ranges that could have rounded to the displayed times, not exact milliseconds.
function durationRange(token) {
  const [, value, unit] = /^(\d+(?:\.\d+)?)(ms|s|m)$/.exec(token);
  const scale = { ms: 1, s: 1000, m: 60000 }[unit];
  const half = scale / (2 * 10 ** (value.split(".")[1]?.length ?? 0));
  const ms = Number(value) * scale;
  return { min: Math.max(0, ms - half), max: ms + half };
}

// The collector runs in UTC. "Start at" omits the date and fractions of a second.
function firstPossibleStart(clock, startedAt) {
  const [h, m, s] = clock.split(":").map(Number);
  const day = 86_400_000;
  const at = startedAt - startedAt % day + ((h * 60 + m) * 60 + s) * 1000;
  return at + 1000 <= startedAt ? at + day : Math.max(at, startedAt);
}

export function countCases(name, lines, evidenceDir, startedAt, endedAt) {
  const installer = name === "installer";
  const row = installer
    ? /^✓\s+remote\/install-service\.test\.mjs > (.+) (\d+ms)$/
    : /^✓\s+(\d+) e2e\/phone-welcome\.spec\.ts:\d+:\d+ › (.+) \((\d+(?:\.\d+)?(?:ms|s|m))\)$/;
  const summary = installer ? /^Tests\s+(\d+) passed \((\d+)\)$/ : /^(\d+) passed \((\d+(?:\.\d+)?(?:ms|s|m))\)$/;
  // inputs() pins both handoff logs. Keep every original title, allowing new tests and shifted line numbers.
  const history = readInput(join(evidenceDir, installer ? "installer-parent-full.log" : "welcome.log"));
  const required = new Set();
  for (const line of history.toString().split("\n")) {
    const match = row.exec(line.trim());
    if (match) required.add(match.at(-2));
  }
  let valid = required.size >= (installer ? 77 : 6);
  const cases = new Set();
  let caseTime = 0;
  let clock;
  let duration;
  let passed = 0;
  let total = 0;
  let started = false;
  let filePassed = false;
  let complete = false;
  for (const line of lines.map(s => s.trim()).filter(Boolean)) {
    const match = row.exec(line);
    const result = summary.exec(line);
    if (match) {
      passed++;
      if (!started || filePassed || complete || (!installer && Number(match[1]) !== passed)) valid = false;
      cases.add(match.at(-2));
      required.delete(match.at(-2));
      caseTime += durationRange(match.at(-1)).min;
    } else if (result) {
      if (complete || (installer && !filePassed) || Number(result[1]) !== passed) valid = false;
      if (installer) total = Number(result[2]);
      else duration = durationRange(result[2]);
      complete = true;
    } else if (!installer && /^Running \d+ tests using 1 worker$/.test(line) && !started) {
      started = true;
      total = Number(line.split(" ")[1]);
    } else if (installer && /^RUN\s+v[\d.]+ .+$/.test(line) && !started) {
      started = true;
    } else if (installer && /^Test Files\s+1 passed \(1\)$/.test(line) && !filePassed) {
      filePassed = true;
    } else if (installer && complete && !clock && /^Start at\s+(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(line)) {
      clock = line.slice(-8);
    } else if (installer && clock && !duration && /^Duration\s+\d+(?:\.\d+)?(?:ms|s)(?: \(.+\))?$/.test(line)) {
      duration = durationRange(line.split(/\s+/)[1]);
    } else {
      valid = false;
    }
  }
  const elapsed = endedAt - (clock ? firstPossibleStart(clock, startedAt) : startedAt);
  // Both suites run sequentially. Even the shortest possible sum must fit both windows.
  const fits = duration !== undefined && duration.min <= elapsed && caseTime <= Math.min(duration.max, elapsed);
  return { passed, total, unique: cases.size,
    complete: valid && complete && fits && !required.size && cases.size === passed && passed === total };
}

function checkSuite(name, record, dir, evidenceDir) {
  const { start, end, log, bytes, counts, sha256: digest } = record[name];
  const { invocationId } = start;
  if (!uuid.test(invocationId) || start.runId !== record.runId || start.name !== name ||
      JSON.stringify(start.argv) !== JSON.stringify(commands[name]) || log !== `${name}-${invocationId}.log` ||
      end.invocationId !== invocationId || end.exit !== 0 || end.signal !== null || end.error !== null ||
      !Number.isSafeInteger(end.pid) || end.pid < 1 || !Number.isSafeInteger(start.startedAt) ||
      !Number.isSafeInteger(end.endedAt) || start.startedAt <= 0 || end.endedAt < start.startedAt ||
      end.endedAt > Date.now()) return null;
  const raw = readInput(join(dir, log));
  if (raw.length !== bytes || sha256(raw) !== digest) return null;
  const lines = raw.toString().split("\n");
  if (lines.shift() !== JSON.stringify(start) || lines.pop() !== "" || lines.pop() !== JSON.stringify(end)) return null;
  const actual = countCases(name, lines, evidenceDir, start.startedAt, end.endedAt);
  const minimum = name === "installer" ? 77 : 6;
  if (!actual.complete || actual.passed < minimum || JSON.stringify(counts) !== JSON.stringify(actual)) return null;
  return { ...actual, invocationId, exit: end.exit, log: `prerequisites/${record.attempt}/result/${log}`, sha256: digest };
}

export function verify(ctx) {
  const folder = join(ctx.evidenceDir, "prerequisites");
  const attempt = latest(folder);
  if (!attempt) return null;
  const dir = join(folder, attempt, "result");
  const raw = readInput(join(dir, "receipt.json"));
  const receiptSha256 = sha256(raw);
  if (readInput(join(folder, attempt, "collection.sha256")).toString() !== receiptSha256 + "\n") return null;
  const record = JSON.parse(raw);
  const current = inputs(ctx);
  if (record.version !== 1 || record.candidate !== "1050" || record.device !== `${process.platform}-${process.arch}` ||
      record.node !== process.version || record.attempt !== attempt || record.runId !== attempt.slice(9) ||
      record.stable !== true || record.scratchRemoved !== true ||
      JSON.stringify(record.inputs) !== JSON.stringify(current)) return null;
  const installer = checkSuite("installer", record, dir, ctx.evidenceDir);
  const welcome = checkSuite("welcome", record, dir, ctx.evidenceDir);
  if (!installer || !welcome || installer.invocationId === welcome.invocationId ||
      record.installer.end.endedAt > record.welcome.start.startedAt || latest(folder) !== attempt) return null;
  return { ...current, source: "local-mock-collection", attempt, receiptSha256, installer, welcome };
}
