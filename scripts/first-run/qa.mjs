import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:net";
import { release } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url)).slice(0, -1);
const cases = [
  "baseline", "inspect", "release", "profiles", "host-probe", "linux", "windows", "macos",
  "lifecycle", "connect", "progress", "landing", "agent", "handoff", "icons", "reply",
  "reference", "visual", "timing", "resume", "package", "novice", "audit",
];
const device = `${process.platform}-${process.arch}`;
const runId = randomUUID();
const [name, ...args] = process.argv.slice(2);
const live = args.includes("--live");
const task = cases.indexOf(name) + 1;
const failure = reason => ({ status: "fail", reason });
const unverified = reason => ({ status: "unverified", reason });

function directory(parts) {
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    if (!fs.existsSync(current)) fs.mkdirSync(current, { mode: 0o700 });
    if (!fs.lstatSync(current).isDirectory()) throw new TypeError("unsafe directory");
  }
  return current;
}

function publish(file, record) {
  const tmp = `${file}.${runId}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(record, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  try {
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function environment(scratch) {
  const env = {
    PATH: "/usr/bin:/bin", LANG: "C.UTF-8", TZ: "UTC", USER: "fixture", LOGNAME: "fixture",
    COREPACK_ENABLE_NETWORK: "0", npm_config_offline: "true", pnpm_config_offline: "true",
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
  };
  if (process.env.PLAYWRIGHT_BROWSERS_PATH === "/root/.cache/ms-playwright") {
    env.PLAYWRIGHT_BROWSERS_PATH = process.env.PLAYWRIGHT_BROWSERS_PATH;
  }
  for (const key of ["HOME", "TMPDIR", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME",
    "XDG_STATE_HOME", "OMHER_VITE_CACHE_DIR", "COREPACK_HOME", "npm_config_cache", "PNPM_HOME"]) {
    env[key] = join(scratch, key);
    fs.mkdirSync(env[key], { mode: 0o700 });
  }
  return { ...env, TMP: env.TMPDIR, TEMP: env.TMPDIR };
}

async function checkPorts(ports) {
  for (const port of ports) {
    const server = createServer(socket => socket.destroy());
    try {
      server.listen(port, "127.0.0.1");
      await once(server, "listening");
    } finally {
      if (server.listening) await new Promise(resolveClose => server.close(resolveClose));
    }
  }
}

async function execute(request, scratch, cleanup) {
  const worker = fork(new URL("fixtures/worker.mjs", import.meta.url), [JSON.stringify(request)], {
    cwd: root, env: environment(scratch), stdio: ["ignore", "ignore", "ignore", "ipc"],
    execArgv: ["--permission", `--allow-fs-read=${root}`, `--allow-fs-write=${scratch}`],
  });
  let result;
  let stopped;
  const stop = reason => {
    stopped ??= reason;
    if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
  };
  const interrupt = () => stop("interrupted");
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  const timer = setTimeout(() => stop("timeout"), 120_000);
  worker.on("message", message => {
    if (message?.event === "ready" && Array.isArray(message.ports) && message.ports.length === 2 &&
      message.ports.every(p => Number.isInteger(p) && p > 0 && p <= 65535) &&
      new Set(message.ports).size === 2 && !cleanup.ports.length) {
      cleanup.ports = message.ports;
      process.send?.({ event: "ready", ports: cleanup.ports });
    } else if (message?.event === "result" && !result) {
      result = message.result;
    } else {
      stop("invalid-response");
    }
  });
  try {
    const [code] = await once(worker, "close");
    cleanup.workerExited = true;
    await checkPorts(cleanup.ports);
    cleanup.portsReleased = true;
    if (stopped) return failure(stopped);
    if (code !== 0 || !result || cleanup.ports.length !== 2) return failure("worker-failed");
    return result;
  } finally {
    clearTimeout(timer);
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
}

async function run(evidenceDir, cleanup) {
  if (live) return unverified("live-not-authorized");
  if (args.length > 1 || (args.length && !/^--now=\d{13}$/.test(args[0]))) return failure("invalid-arguments");
  const epoch = args.length ? Number(args[0].slice(6)) : Date.UTC(2026, 11, 18);
  const file = join(root, "scripts/first-run/cases", `${name}.mjs`);
  if (!fs.existsSync(file)) return unverified("case-missing");
  if (fs.realpathSync(file) !== file || !fs.lstatSync(file).isFile()) return failure("unsafe-case");
  const scratch = fs.mkdtempSync(join(root, ".omo", `qa-${name}-`));
  cleanup.scratchRemoved = false;
  cleanup.workerExited = false;
  cleanup.portsReleased = false;
  try {
    return await execute({ name, epoch, scratch, evidenceDir, root }, scratch, cleanup);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
    cleanup.scratchRemoved = !fs.existsSync(scratch);
  }
}

async function main() {
  if (!task || process.cwd() !== resolve(root)) return live ? unverified("invalid-request") : failure("invalid-request");
  const dir = directory([".omo", "evidence", "first-run", "1050", device, "local"]);
  const stem = task === 23 ? "audit" : `task-${task}`;
  const file = join(dir, `${stem}-bongdal-pocket-first-run.json`);
  const start = {
    version: 1, candidate: "1050", task: task === 23 ? "F1" : task, name, runId,
    startedAt: new Date().toISOString(), device, kernel: release(), node: process.version,
    mode: live ? "live" : "fixture", live: "unverified", demonstration: "not-tested",
  };
  // A killed run must never leave a previous pass as its current receipt.
  publish(file, { ...start, ...unverified("in-progress") });
  const cleanup = { ports: [], portsReleased: null, workerExited: null, scratchRemoved: null };
  let outcome;
  try {
    outcome = await run(dir, cleanup);
  } catch {
    outcome = failure("execution-or-cleanup-failed");
  }
  if (Object.values(cleanup).includes(false) && outcome.status === "pass") outcome = failure("cleanup-failed");
  const record = { ...start, ...outcome, cleanup, endedAt: new Date().toISOString() };
  publish(join(dir, `${name}-${runId}.json`), record);
  if (fs.lstatSync(file).isFile() && JSON.parse(fs.readFileSync(file, "utf8")).runId === runId) {
    publish(file, record);
  } else {
    return failure("superseded");
  }
  return record;
}

try {
  const record = await main();
  console.log(JSON.stringify({ runId, status: record.status, reason: record.reason }));
  process.exitCode = record.status === "pass" ? 0 : 1;
} catch {
  console.log(JSON.stringify({ runId, status: live ? "unverified" : "fail", reason: "receipt-unavailable" }));
  process.exitCode = 1;
}
