import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256 } from "./fixtures/matrix.mjs";
import { commands, countCases, inputs, latest, verify } from "./fixtures/prerequisites.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url)).slice(0, -1);
const device = `${process.platform}-${process.arch}`;
const evidenceDir = join(root, ".omo/evidence/first-run/1050", device, "local");
const folder = join(evidenceDir, "prerequisites");
const runId = randomUUID();

function environment(scratch) {
  const env = {
    PATH: `${root}/node_modules/.bin:/usr/bin:/bin`, LANG: "C.UTF-8", TZ: "UTC",
    COREPACK_ENABLE_NETWORK: "0", COREPACK_HOME: join(scratch, "COREPACK_HOME"),
    npm_config_offline: "true", pnpm_config_offline: "true", PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
    PLAYWRIGHT_BROWSERS_PATH: "/root/.cache/ms-playwright", OMHER_PORT: "15781", OMHER_MOCK_PORT: "15782",
  };
  for (const key of ["HOME", "TMPDIR", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME",
    "XDG_STATE_HOME", "OMHER_VITE_CACHE_DIR", "npm_config_cache", "PNPM_HOME"]) {
    env[key] = join(scratch, key);
    fs.mkdirSync(env[key], { mode: 0o700 });
  }
  return { ...env, TMP: env.TMPDIR, TEMP: env.TMPDIR };
}

function capture(name, stage, scratch) {
  const argv = commands[name];
  const invocationId = randomUUID();
  const log = `${name}-${invocationId}.log`;
  const path = join(stage, log);
  const env = environment(fs.mkdtempSync(join(scratch, `${name}-`)));
  if (name === "installer") env.NO_COLOR = "1";
  const start = { runId, invocationId, name, argv, startedAt: Date.now() };
  const fd = fs.openSync(path, "wx", 0o600);
  let end;
  try {
    fs.writeFileSync(fd, JSON.stringify(start) + "\n");
    // Both streams share one open file description. No shell, pipe exit or output truncation.
    const child = spawnSync(argv[0], argv.slice(1), {
      cwd: root, env, stdio: ["ignore", fd, fd], timeout: 600_000,
    });
    end = {
      invocationId, pid: child.pid, exit: child.status, signal: child.signal,
      error: child.error?.code ?? null, endedAt: Date.now(),
    };
    fs.writeFileSync(fd, `\n${JSON.stringify(end)}\n`);
  } finally {
    fs.closeSync(fd);
  }
  const bytes = fs.readFileSync(path);
  const output = bytes.toString().split("\n").slice(1, -2);
  const counts = countCases(name, output, evidenceDir, start.startedAt, end.endedAt);
  console.log(JSON.stringify({ name, ...end, ...counts }));
  return { start, end, log, bytes: bytes.length, sha256: sha256(bytes), counts };
}

function collect() {
  if (process.cwd() !== root || process.argv.length !== 2 || fs.realpathSync(evidenceDir) !== evidenceDir) {
    throw new TypeError("invalid workspace");
  }
  if (!fs.existsSync(folder)) fs.mkdirSync(folder, { mode: 0o700 });
  // Reserving the next number retires the previous pass even if collection is interrupted.
  const sequence = Number(latest(folder)?.slice(0, 8) ?? 0) + 1;
  const attempt = `${String(sequence).padStart(8, "0")}-${runId}`;
  const dir = join(folder, attempt);
  fs.mkdirSync(dir, { mode: 0o700 });
  console.log(JSON.stringify({ attempt }));
  if (sequence === 1) {
    const manifest = join(evidenceDir, "baseline-inputs.json");
    if (!fs.lstatSync(manifest).isFile()) throw new TypeError("invalid handoff");
    fs.copyFileSync(manifest, join(dir, "handoff.json"), fs.constants.COPYFILE_EXCL);
  }
  const scratch = fs.mkdtempSync(join(root, ".omo", "collect-"));
  const stage = join(dir, ".pending");
  const record = { version: 1, candidate: "1050", device, node: process.version, attempt, runId };
  try {
    fs.mkdirSync(stage, { mode: 0o700 });
    record.inputs = inputs({ root, evidenceDir });
    record.installer = capture("installer", stage, scratch);
    record.welcome = capture("welcome", stage, scratch);
    record.stable = JSON.stringify(inputs({ root, evidenceDir })) === JSON.stringify(record.inputs);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
    record.scratchRemoved = !fs.existsSync(scratch);
  }
  const receipt = JSON.stringify(record, null, 2) + "\n";
  fs.writeFileSync(join(stage, "receipt.json"), receipt, { flag: "wx", mode: 0o600 });
  // Pin the exact bytes once, outside the replaceable result, before publishing it.
  fs.writeFileSync(join(dir, "collection.sha256"), sha256(receipt) + "\n", { flag: "wx", mode: 0o400 });
  fs.renameSync(stage, join(dir, "result"));
  return verify({ root, evidenceDir })?.attempt === attempt;
}

try {
  process.exitCode = collect() ? 0 : 1;
} catch (error) {
  if (!(error instanceof Error)) throw error;
  console.error("prerequisites unavailable");
  process.exitCode = 1;
}
