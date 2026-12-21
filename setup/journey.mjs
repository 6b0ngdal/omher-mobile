import { createHmac, randomBytes, randomInt, randomUUID } from "node:crypto";
import fs from "node:fs";
import { join, resolve } from "node:path";
import { inspectHost } from "./inspect.mjs";

export const stages = Object.freeze(["inspect", "prepare", "account", "phone", "reply"]);
const actions = ["check-host", "prepare-tools", "connect-account", "connect-phone", "send-first-message", "open-app"];
const positive = n => Number.isSafeInteger(n) && n > 0;
const reference = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const ownerName = /^\d+-[a-f0-9-]{36}$/;
// Request synchronous writes at open time. The isolated runner prohibits a
// separate fsync call even on a descriptor created inside its scratch space.
const { O_WRONLY, O_CREAT, O_EXCL, O_SYNC } = fs.constants;
const file = { flag: O_WRONLY | O_CREAT | O_EXCL | O_SYNC, mode: 0o600 };

function directory(path) {
  const info = fs.lstatSync(path);
  if (!info.isDirectory() || info.uid !== process.geteuid?.() || info.mode & 0o077 ||
      fs.realpathSync(path) !== path) throw new TypeError("private setup directory required");
}

function read(path) {
  const info = fs.lstatSync(path, { throwIfNoEntry: false });
  if (!info) return null;
  if (!info.isFile() || info.nlink !== 1 || info.uid !== process.geteuid?.() || info.mode & 0o077 ||
      info.size > 4096) throw new TypeError("unsafe setup file");
  return fs.readFileSync(path);
}

function claim(dir) {
  const lock = join(dir, "active");
  if (fs.existsSync(lock)) {
    directory(lock);
    const names = fs.readdirSync(lock);
    if (names.length !== 1 || !ownerName.test(names[0])) return null;
    try {
      process.kill(Number(names[0].split("-")[0]), 0);
      return null;
    } catch (error) {
      if (error.code !== "ESRCH") return null;
    }
    // Only the contender removing this exact dead owner's unique ticket may
    // remove the empty directory. Time alone never transfers ownership.
    try {
      fs.unlinkSync(join(lock, names[0]));
      fs.rmdirSync(lock);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return null;
    }
  }
  const ticket = `${process.pid}-${randomUUID()}`;
  const pending = fs.mkdtempSync(join(dir, "claim-"));
  try {
    fs.writeFileSync(join(pending, ticket), "", file);
    fs.renameSync(pending, lock);
  } catch (error) {
    fs.rmSync(pending, { recursive: true, force: true });
    if (["EEXIST", "ENOTEMPTY"].includes(error.code)) return null;
    throw error;
  }
  const owns = () => fs.existsSync(join(lock, ticket));
  return {
    ticket, owns,
    release() {
      if (!owns()) return;
      fs.unlinkSync(join(lock, ticket));
      fs.rmdirSync(lock);
    },
  };
}

function store(dir, lease) {
  const checkpoint = join(dir, "checkpoint");
  const keyFile = join(dir, "key");
  const signature = (key, data) => createHmac("sha256", key).update(JSON.stringify(data)).digest("hex");
  function load() {
    const bytes = read(checkpoint);
    if (!bytes) return null;
    const key = read(keyFile);
    if (key?.length !== 32) return null;
    try {
      const { data, mac } = JSON.parse(bytes);
      if (!data || signature(key, data) !== mac || data.event?.version !== 1) return null;
      return data;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return null;
    }
  }
  function save(data) {
    directory(dir);
    if (!lease.owns()) throw new TypeError("lost ownership");
    let key = read(keyFile);
    if (!key) {
      key = randomBytes(32);
      fs.writeFileSync(keyFile, key, file);
    }
    if (key.length !== 32) throw new TypeError("invalid setup key");
    const tmp = join(dir, randomUUID());
    fs.writeFileSync(tmp, JSON.stringify({ data, mac: signature(key, data) }), file);
    try {
      fs.renameSync(tmp, checkpoint);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }
  return { load, save };
}

function view(data, now) {
  if (!data) return { event: null, lastCheckedAt: null, stalled: false, canCancel: false };
  const { event, checkedAt } = data;
  return {
    event: Object.freeze(event), lastCheckedAt: checkedAt,
    stalled: ["running", "recovering", "waiting"].includes(event.status) && now() - checkedAt >= 30_000,
    canCancel: event.status !== "cancelled" && !(event.stage === "reply" && event.status === "verified"),
  };
}

// A caller must return the exact attempt and sequence it started work on.
// Only evidence-backed steps can advance; the reply can never be skipped.
function transition(event, operation, evidence) {
  const { stage, status } = event;
  const index = stages.indexOf(stage);
  const done = status === "verified" || status === "skipped";
  if (status === "cancelled" || (done && stage === "reply")) return null;
  if (operation === "cancel") return { stage, status: "cancelled", reason: "cancelled", next: "resume" };
  if (event.reason === "selection-changed" || status === "blocked") return null;
  if (operation === "start" && done) {
    return { stage: stages[index + 1], status: "running", reason: "started", next: "wait" };
  }
  if (done || stage === "inspect") return null;
  switch (operation) {
    case "wait":
      return { stage, status: "waiting", reason: "pending", next: "wait" };
    case "prompt":
      return { stage, status: "user", reason: "input-needed", next: actions[index] };
    case "handover":
      return stage === "prepare" && evidence === undefined
        ? { stage, status: "user", reason: "agent-inside-mobile", next: "continue-outside-mobile" }
        : null;
    case "start":
      return { stage, status: "running", reason: "started", next: "wait" };
    case "block":
      return { stage, status: "blocked", reason: "check-failed", next: "recheck" };
    case "recover":
      return { stage, status: "recovering", reason: "restoring", next: "wait" };
    case "verify":
    case "skip":
      if (!reference(evidence) || status !== "running" || (stage === "reply" && operation === "skip")) return null;
      return operation === "verify"
        ? { stage, status: "verified", reason: "confirmed", next: actions[index + 1], evidence }
        : { stage, status: "skipped", reason: "already-ready", next: actions[index + 1], evidence };
    default:
      return null;
  }
}

function sameSelection(prior, observed) {
  if (prior.selection === observed.selection) return true;
  const { stage, status, reason } = prior.event;
  const creating = (["prepare", "account"].includes(stage) && ["running", "waiting", "user"].includes(status)) ||
    (stage === "inspect" && reason === "account-setup");
  const { facts } = observed;
  if (!creating || prior.intent !== observed.intent || !prior.profileIds || !facts.profileIds) return false;
  // Only fill previously vacant slots. Creating one profile cannot excuse
  // replacing another, changing the destination or finishing a late reply.
  return ["primary", "dedicated"].every(key =>
    prior.profileIds[key] === facts.profileIds[key] ||
    (prior.profileIds[key] === null && facts[key] === "present"));
}

export function openJourney(request, now = Date.now) {
  const { home } = request;
  if (!(request.execution === "local" || (request.execution === "remote" && request.target === "server")) ||
      resolve(home) !== home || fs.realpathSync(home) !== home) throw new TypeError("local execution required");
  const info = fs.lstatSync(home);
  if (!info.isDirectory() || info.uid !== process.geteuid?.() || info.mode & 0o022) throw new TypeError("unsafe home");
  if (!inspectHost(request).facts.accountVerified) throw new TypeError("account not verified");
  const dir = join(home, request.fixture === true ? ".bongdal-pocket-setup-fixture" : ".bongdal-pocket-setup");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  directory(dir);
  const lease = claim(dir);
  const storage = store(dir, lease);
  if (!lease) {
    return Object.freeze({ owner: false, view() {
      const record = storage.load();
      const current = record && ownerName.test(record.ticket) && fs.existsSync(join(dir, "active", record.ticket));
      return view(current ? record : null, now);
    } });
  }
  try {
    const previous = storage.load();
    const attempt = previous ? previous.event.attempt + 1 : randomInt(1, 2 ** 46);
    let current;
    function publish(change, observation) {
      const sequence = (current?.event.sequence ?? 0) + 1;
      const checkedAt = now();
      if (!positive(attempt) || !positive(sequence) || !Number.isSafeInteger(checkedAt)) throw new RangeError("bad clock");
      const event = Object.freeze({ version: 1, attempt, sequence, ...change, evidence: change.evidence ?? null });
      const { selection, intent, facts } = observation;
      const profileIds = facts ? facts.profileIds : observation.profileIds;
      const needsSelection = change.reason === "selection-changed" ||
        (change.status === "cancelled" && current.needsSelection);
      const record = { ticket: lease.ticket, selection, intent, profileIds, needsSelection, checkedAt, event };
      storage.save(record);
      current = record;
      return event;
    }
    function recheck(prior, confirm = false, observation = inspectHost(request)) {
      const { decision, facts } = observation;
      const changed = prior && (!sameSelection(prior, observation) || (!confirm && prior.needsSelection));
      if (changed) return publish({ stage: "inspect", status: "user", reason: "selection-changed",
        next: "choose-target" }, observation);
      return publish({ stage: "inspect", ...decision, evidence: facts.files }, observation);
    }
    // A previous result is never itself proof. Re-observe files and runtime
    // even after a clean exit, a corrupt checkpoint or a completed attempt.
    recheck(previous);
    return Object.freeze({
      owner: true,
      view: () => view(current, now),
      close: lease.release,
      advance(expected, operation, evidence) {
        if (!lease.owns() || expected?.attempt !== attempt || expected.sequence !== current.event.sequence ||
            current.event.status === "cancelled") return null;
        if (operation === "recheck" || operation === "confirm-selection") {
          return recheck(current, operation === "confirm-selection");
        }
        const change = transition(current.event, operation, evidence);
        if (!change) return null;
        if (operation === "cancel") return publish(change, current);
        const observed = inspectHost(request);
        if (!sameSelection(current, observed) || observed.decision.status !== "verified") {
          return recheck(current, false, observed);
        }
        return publish(change, observed);
      },
    });
  } catch (error) {
    lease.release();
    throw error;
  }
}
