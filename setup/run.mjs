import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { inspectHost } from "./inspect.mjs";
import { openJourney } from "./journey.mjs";
import { planProfiles } from "./profiles.mjs";
import { fixtureRepository, ReleaseError, selectFixtureRelease } from "./release.mjs";
import { hostPlan } from "./hosts/contract.mjs";
import { linuxPreflight } from "./hosts/linux.mjs";
import { preflightWindows } from "./hosts/windows.mjs";
import { preflightMacos } from "./hosts/macos.mjs";
import { planConnection } from "./connect/index.mjs";

const assets = new Map([
  ["windows-11-x64", "windows-x64"], ["macos-arm64", "macos-arm64"], ["macos-x64", "macos-x64"],
  ["ubuntu-24.04-x64", "linux-x64"], ["linux-server-x64", "linux-x64"], ["ubuntu-24.04-arm64", "linux-arm64"],
]);
const hash = data => createHash("sha256").update(data).digest("hex");
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const workspace = fileURLToPath(new URL("../.omo", import.meta.url));
const disabled = { supported: false, live: "unverified", handoff: null };
const result = (status, reason, next, details) => Object.freeze({ ...disabled, status, reason, next, ...details });
const blocked = reason => result("blocked", reason, "recheck");
class Stop extends Error {}
function requireState(ok, reason = "unsafe-state") {
  if (!ok) throw new Stop(reason);
}

// No generic destination or path from a journal. Only disposable matrix homes
// below this checkout's private QA/scratch trees can acquire a writer.
function directory(path) {
  const stat = fs.lstatSync(path);
  requireState(stat.isDirectory() && stat.uid === process.geteuid?.() &&
    !(stat.mode & 0o022) && fs.realpathSync(path) === path);
}

function fixtureStore(request) {
  const { home, workdir } = request;
  const local = relative(workspace, home);
  requireState(/^(qa-(lifecycle|agent)-[\w-]+|scratch\/[\w/-]+)\/fixture-[\w-]+\/users\/u1$/.test(local) &&
    workdir === join(home, "../../work") && request.fixture === true, "fixture-required");
  directory(home);
  directory(workdir);
  const root = join(home, ".mobile-lifecycle-fixture");
  if (fs.existsSync(root)) directory(root);
  return root;
}

function read(path) {
  const stat = fs.lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  requireState(stat.isFile() && stat.nlink === 1 && stat.uid === process.geteuid?.() && !(stat.mode & 0o077));
  return fs.readFileSync(path);
}

function record(root, name) {
  const bytes = read(join(root, name));
  if (!bytes) return null;
  const value = JSON.parse(bytes);
  requireState(value && typeof value === "object");
  return value;
}

function writeNew(path, value) {
  const { O_WRONLY, O_CREAT, O_EXCL, O_SYNC } = fs.constants;
  fs.writeFileSync(path, Buffer.isBuffer(value) ? value : JSON.stringify(value),
    { flag: O_WRONLY | O_CREAT | O_EXCL | O_SYNC, mode: 0o600 });
}

function replace(root, name, value) {
  directory(root);
  const path = join(root, name);
  const prior = read(path);
  if (value === null) {
    if (prior) fs.unlinkSync(path);
    return;
  }
  const tmp = join(root, `.write-${randomUUID()}`);
  try {
    writeNew(tmp, value);
    fs.renameSync(tmp, path);
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
}

// Native launches remain disabled. Even the ARM64 unsupported case can
// rehearse the disk transaction, but it never earns a host verification.
function platformGate(host, request, pkg, restart, installed) {
  const target = host.target;
  const plan = hostPlan(host);
  requireState(plan.route === "native", plan.reason);
  if (target === "windows-11-x64") {
    const check = preflightWindows({ host, user: request.account, mode: "fixture" });
    requireState(check.ok, check.reason);
  } else if (target.startsWith("macos-")) {
    const check = preflightMacos({ ...host, home: request.home, accountName: request.account, pkg });
    requireState(check.preflightOk, check.reason);
  } else {
    const check = linuxPreflight({ ...host, mode: "fixture", restartConsent: restart,
      installed: installed ? { webUid: host.uid, appUid: host.uid } : null });
    if (check.reason === "separate-arm64-build-and-device-required") return check.reason;
    requireState(check.observed, check.reason);
  }
  return "fixture-only";
}

function identity(request, inspection, target) {
  const { account, botId, providerId, destination, profile, home, workdir, execution } = request;
  requireState(inspection.facts.platform === target && inspection.facts.accountVerified &&
    inspection.facts.mode === "fixture" && inspection.facts.serviceOwner === "none" &&
    ["none", "self"].includes(inspection.facts.workOwner), "identity-mismatch");
  return hash(JSON.stringify([target, account, botId, providerId, destination, profile, home, workdir,
    execution, inspection.facts.profileIds, inspection.facts.files]));
}

function services(slot) {
  if (!slot) return null;
  return ["web", "app"].map(role => ({ role, ...slot, running: true }));
}

function observeManaged(request, slot) {
  return { ...request, observe() {
    const observation = request.observe();
    if (!slot || observation.service?.state !== "absent") return observation;
    return { ...observation, service: { owner: request.account, version: slot.version, state: "running" } };
  } };
}

function finish(journey, request, slot, action, gate, connection) {
  const inspected = inspectHost(observeManaged(request, slot));
  requireState(inspected.decision.status === "verified" && inspected.facts.mobile === "current", "host-changed");
  const event = journey.view().event;
  const started = journey.advance(event, "start");
  requireState(started?.stage === "prepare" && started.status === "running", "progress-changed");
  const verified = journey.advance(started, action === "current" ? "skip" : "verify", slot.sha256);
  requireState(["verified", "skipped"].includes(verified?.status), "progress-changed");
  const route = planConnection({ address: null, ...connection, inspection: inspected });
  return result("fixture", action, route.decision.next, {
    version: slot.version, event: verified, gate, connection: route.decision,
  });
}

const stages = ["prepare", "copy", "switch", "start", "verify"];
function slotPath(root, slot) {
  requireState(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(slot.version) &&
    /^[a-f0-9]{64}$/.test(slot.sha256));
  return join(root, `version-${slot.version}`);
}

function payload(root, slot) {
  const dir = slotPath(root, slot);
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })) return null;
  directory(dir);
  const bytes = read(join(dir, "bundle"));
  if (bytes) requireState(hash(bytes) === slot.sha256, "package-mismatch");
  return bytes;
}

// A deactivated version can be a backup (with its bundle) or a directory
// left for the user's files. A matching name or even matching bytes alone
// never authorize adopting a directory. Keep this proof outside that folder.
const savedName = slot => `saved-${slot.version}.json`;
function inventory(root, slot, packaged) {
  const dir = slotPath(root, slot);
  directory(dir);
  const { dev, ino, birthtimeNs } = fs.lstatSync(dir, { bigint: true });
  return { slot, packaged, folder: `${dev}:${ino}:${birthtimeNs}` };
}

function checkSaved(root, slot, saved) {
  requireState(saved && same(record(root, savedName(slot)), saved) &&
    same(saved, inventory(root, slot, saved.packaged)), "unexpected-folder");
}

// Inspect the whole directory before unlinking anything. Only "bundle" is
// ours. An empty directory is optional cleanup, never evidence of removal.
function planDiscard(root, slot, required, saved) {
  const bytes = payload(root, slot);
  const dir = slotPath(root, slot);
  requireState(!required || bytes, "missing-package");
  if (!fs.existsSync(dir)) return () => {};
  const keepDirectory = !!saved || fs.readdirSync(dir).some(name => name !== "bundle");
  const retained = required && keepDirectory && inventory(root, slot, false);
  return () => {
    directory(dir);
    if (saved) checkSaved(root, slot, saved);
    if (bytes) {
      requireState(payload(root, slot), "missing-package");
      if (retained) {
        requireState(same(retained, inventory(root, slot, false)), "unexpected-folder");
        writeNew(join(root, savedName(slot)), retained);
      }
      fs.unlinkSync(join(dir, "bundle"));
    }
    if (!keepDirectory && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  };
}

function verify(root, slot, options, restoring = false) {
  requireState(same(record(root, "active.json"), slot), "wrong-version");
  if (slot) requireState(payload(root, slot), "missing-package");
  const actual = record(root, "services.json");
  requireState(same(actual, services(slot)), "wrong-services");
  if (options.observeServices) {
    const observed = options.observeServices(actual, restoring);
    requireState(same(observed, services(slot)), "service-failed");
  }
}

function validateSlot(root, slot, binding) {
  if (slot === null) return;
  requireState(slot?.binding === binding, "identity-mismatch");
  slotPath(root, slot);
}

// A replayed checkpoint is not authority to delete a version. Record the
// immutable transaction separately, including the original ownership decision.
// Retiring the checkpoint over the receipt invalidates both in one rename.
function receipt({ id, binding, before, after, created, saved }) {
  return { id, binding, before, after, created, saved };
}

function checkPending(root, entry) {
  directory(root);
  requireState(typeof entry.id === "string" && same(record(root, "intent.json"), receipt(entry)) &&
    same(record(root, "pending.json"), entry), "recovery-mismatch");
}

function retire(root, entry) {
  checkPending(root, entry);
  fs.renameSync(join(root, "pending.json"), join(root, "intent.json"));
}

// Only the active pointer publishes a prepared version. The separate service
// registry lets a crash leave the old pair running until recovery, never two
// pairs. Restoration is itself replayable; keep the inventory until verified.
function restore(root, entry, options) {
  const { before, after, created } = entry;
  try {
    checkPending(root, entry);
    const active = record(root, "active.json");
    const running = record(root, "services.json");
    requireState([before, after].some(slot => same(active, slot)) &&
      [before, after].some(slot => same(running, services(slot))));
    if (before) requireState(payload(root, before));
    if (entry.saved) checkSaved(root, after, entry.saved);
    // At prepare, nothing has been published by this transaction. Even an
    // identical file that appeared in the meantime is not ours to unlink.
    const discard = created && after && entry.stage !== "prepare"
      ? planDiscard(root, after, false, entry.saved) : null;
    if (!same(active, before)) replace(root, "active.json", before);
    if (!same(running, services(before))) replace(root, "services.json", services(before));
    verify(root, before, options, true);
    checkPending(root, entry);
    discard?.();
    retire(root, entry);
    replace(root, "intent.json", null);
    return true;
  } catch {
    return false;
  }
}

const critical = () => result("critical", "rollback-failed", "inspect-recovery");
function failure(error) {
  if (error instanceof Stop) return blocked(error.message);
  if (error instanceof ReleaseError) return blocked(error.code === "downgrade" ? "downgrade" : "invalid-package");
  return blocked(error.code === "ENOSPC" ? "no-space" : "storage-or-observation-failed");
}

function transition(root, entry, bytes, options, journey, guard, complete) {
  const { before, after, created } = entry;
  let discard;
  let outcome;
  replace(root, "intent.json", receipt(entry));
  replace(root, "pending.json", entry);
  try {
    for (const stage of stages) {
      guard();
      checkPending(root, entry);
      switch (stage) {
        case "copy":
          if (entry.saved) checkSaved(root, after, entry.saved);
          if (created) {
            const dir = slotPath(root, after);
            if (!entry.saved) fs.mkdirSync(dir, { mode: 0o700 });
            directory(dir);
            writeNew(join(dir, "bundle"), bytes);
          }
          if (after) requireState(payload(root, after), "missing-package");
          break;
        case "switch":
          verify(root, before, options);
          replace(root, "active.json", after);
          break;
        case "start":
          replace(root, "services.json", services(after));
          break;
        case "verify":
          verify(root, after, options);
          break;
      }
      const progress = { ...entry, stage };
      replace(root, "pending.json", progress);
      entry.stage = stage;
      const instruction = options.checkpoint?.(stage);
      if (instruction === "interrupt") return result("recovering", "interrupted", "resume");
      if (instruction === "cancel" || options.signal?.aborted) throw new Stop("cancelled");
    }
    guard();
    verify(root, after, options);
    if (entry.saved) checkSaved(root, after, entry.saved);
    if (!after) discard = planDiscard(root, before, true);
    outcome = complete();
    retire(root, entry);
  } catch (error) {
    if (!restore(root, entry, options)) return critical();
    if (error instanceof Stop && error.message === "cancelled") {
      journey.advance(journey.view().event, "cancel");
      return result("cancelled", "cancelled", "resume");
    }
    return result("blocked", failure(error).reason, "recheck", { restored: true });
  }
  // The old package was needed for rollback up to this point. A cleanup
  // failure after commit must not turn a verified removal into a failed one.
  try {
    replace(root, "intent.json", null);
    if (before && after) writeNew(join(root, savedName(before)), inventory(root, before, true));
    if (entry.saved) replace(root, savedName(after), null);
    discard?.();
    return outcome;
  } catch {
    return result(outcome.status, outcome.reason, "review-cleanup", { cleanup: "incomplete" });
  }
}

async function execute(options, root, journey, inspection, binding) {
  const { request, host, probe, restart, source, pin, pkg, connection, operation = "apply" } = options;
  const target = host.target;
  const guard = () => {
    requireState(fixtureStore(request) === root && host.target === target);
    const current = inspectHost(request);
    requireState(identity(request, current, target) === binding && current.selection === inspection.selection &&
      same(current.facts, inspection.facts), "identity-mismatch");
  };
  const pending = record(root, "pending.json");
  if (pending) {
    requireState(pending.binding === binding && stages.includes(pending.stage) &&
      typeof pending.created === "boolean" && (pending.before || pending.after) &&
      (!pending.before || pending.before.version !== pending.after?.version), "recovery-mismatch");
    validateSlot(root, pending.before, binding);
    validateSlot(root, pending.after, binding);
    checkPending(root, pending);
    guard();
    if (!restore(root, pending, options)) return critical();
  }
  const before = record(root, "active.json");
  validateSlot(root, before, binding);
  verify(root, before, options);
  const cancel = operation === "cancel" || options.signal?.aborted;
  if (cancel) {
    journey.advance(journey.view().event, "cancel");
    return result("cancelled", "cancelled", "resume");
  }
  const removing = operation === "remove";
  if (removing && !before) return result("fixture", "absent", "stop");
  const profiles = planProfiles(request, probe);
  if (profiles.status !== "verified") return result(profiles.status, profiles.reason, profiles.next);
  const event = journey.view().event;
  if (event.reason === "selection-changed") {
    // A version change alone is expected. The binding independently covers
    // the owner, bot, provider, files, platform and profile identities.
    // Returning to the installed version after rejecting a downgrade also
    // changes the journey's target, not the owner of the verified slot.
    requireState(before && journey.advance(event, "confirm-selection")?.status === "verified", "selection-changed");
  }
  const release = removing ? null : await selectFixtureRelease({
    repository: fixtureRepository, target: assets.get(target), currentVersion: before?.version ?? null,
  }, source, pin);
  guard();
  if (release) {
    requireState(release.version === request.targetVersion, "wrong-version");
    if (target.startsWith("macos-")) {
      requireState(pkg?.target === target && pkg.version === release.version && pkg.sha256 === release.sha256,
        "invalid-package");
    }
  }
  const current = release?.action === "current";
  if (before && !current && restart !== true) {
    return result("user", "restart-deferred", "later", {
      jobs: inspection.facts.jobs, impact: removing ? "mobile-stop" : "mobile-restart",
    });
  }
  const gate = removing ? "fixture-only" : platformGate(host, request, pkg, restart, before && !current);
  const after = release && { version: release.version, sha256: release.sha256, binding };
  if (current) {
    requireState(same(before, after), "package-mismatch");
    verify(root, before, options);
    return finish(journey, request, before, "current", gate, connection);
  }
  const created = !!after && !payload(root, after);
  const saved = after && record(root, savedName(after));
  if (after && (saved || fs.existsSync(slotPath(root, after)))) {
    checkSaved(root, after, saved);
    requireState(saved.packaged === !created, "unexpected-folder");
  }
  if (created) {
    const space = options.availableBytes ?? Infinity;
    requireState(space >= release.bytes.length, "no-space");
  }
  if (!fs.existsSync(root)) fs.mkdirSync(root, { mode: 0o700 });
  const entry = { id: randomUUID(), binding, before, after, created, saved, stage: "prepare" };
  return transition(root, entry, release?.bytes, options, journey, guard, () => {
    if (removing) return result("fixture", "removed", "stop");
    return finish(journey, request, after, before ? "updated" : "installed", gate, connection);
  });
}

// Trusted local fixture API only; not an HTTP endpoint. No live platform,
// repository or signing key has been accepted. Do not resolve caller URLs.
export async function runSetup(options = {}) {
  if (options.mode !== "fixture") return result("unverified", "official-unverified", "stop");
  if (!["apply", "cancel", "remove"].includes(options.operation ?? "apply") ||
    (options.scope !== undefined && options.scope !== "mobile")) return blocked("scope");
  let journey;
  try {
    const { request, host } = options;
    const root = fixtureStore(request);
    const inspection = inspectHost(request);
    const binding = identity(request, inspection, host.target);
    if (inspection.decision.status !== "verified") {
      const { status, reason, next } = inspection.decision;
      return result(status, reason, next);
    }
    journey = openJourney(request, options.now);
    if (!journey.owner) return result("waiting", "in-progress", "wait");
    return await execute(options, root, journey, inspection, binding);
  } catch (error) {
    return failure(error);
  } finally {
    journey?.close?.();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const outcome = await runSetup();
  console.error(JSON.stringify(outcome));
  process.exitCode = 1;
}
