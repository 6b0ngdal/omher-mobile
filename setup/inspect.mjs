import { createHash } from "node:crypto";
import fs from "node:fs";
import { release } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const text = value => typeof value === "string" && value.trim().length > 0;
const version = value => typeof value === "string" && /^\d+\.\d+\.\d+$/.test(value);

// Host adapters supply observations that cannot be inferred from files (in
// particular, no guessing a login from config.yaml or a running app from a PID).
export function localSystem() {
  const uid = process.geteuid?.();
  const system = { platform: process.platform, arch: process.arch, release: release(), uid };
  if (system.platform !== "linux") return system;
  const fields = fs.readFileSync("/etc/os-release", "utf8").split("\n");
  const field = key => fields.find(line => line.startsWith(`${key}=`))?.split("=")[1]?.replaceAll('"', "");
  return { ...system, distribution: field("ID"), version: field("VERSION_ID") };
}

export function classifySystem(system, target) {
  const { platform, arch, distribution, version: osVersion, supported } = system;
  if (supported !== true || !["x64", "arm64"].includes(arch)) return "guide";
  switch (platform) {
    case "win32":
      return arch === "x64" && /^10\.0\.\d+$/.test(system.release) &&
        Number(system.release.split(".")[2]) >= 22000 && system.edition === "11" ? "windows-11-x64" : "guide";
    case "darwin":
      return `macos-${arch}`;
    case "linux":
      if (distribution !== "ubuntu" || osVersion !== "24.04") return "guide";
      return target === "server" && arch === "x64" ? "linux-server-x64" : `ubuntu-24.04-${arch}`;
    default:
      return "guide";
  }
}

// Read metadata one component at a time. Never follow a profile or tool into
// another account. Include file identity so replacing a selection invalidates it.
function metadata(home, uid) {
  const entries = [];
  function stat(relative, kind = "file") {
    let path = home;
    let info;
    for (const component of relative.split("/")) {
      path = join(path, component);
      info = fs.lstatSync(path, { throwIfNoEntry: false, bigint: true });
      if (!info) return null;
      if (Number(info.uid) !== uid || info.isSymbolicLink()) throw new TypeError("unsafe owner or link");
    }
    if (kind === "dir" ? !info.isDirectory() : !info.isFile() || info.nlink !== 1n) {
      throw new TypeError("unexpected entry");
    }
    // A draft appearing in the profile directory isn't a replacement.
    const identity = [info.dev, info.ino];
    if (kind === "file") identity.push(info.mode, info.size, info.ctimeNs, info.mtimeNs);
    const id = digest(identity.map(String));
    entries.push([relative, id, String(info.mode), String(info.ctimeNs)]);
    return { id, size: info.size, mode: Number(info.mode) };
  }
  function statTool(relative) {
    const homePrefix = home.endsWith("/") ? home : `${home}/`;
    const walk = (target, hops) => {
      if (hops > 8) throw new TypeError("unsafe owner or link");
      let current = home;
      const parts = target.split("/").filter(Boolean);
      for (let i = 0; i < parts.length; i++) {
        current = join(current, parts[i]);
        if (current !== home && !current.startsWith(homePrefix)) throw new TypeError("unsafe owner or link");
        const info = fs.lstatSync(current, { throwIfNoEntry: false, bigint: true });
        if (!info) return null;
        if (Number(info.uid) !== uid) throw new TypeError("unsafe owner or link");
        if (info.isSymbolicLink()) {
          const linkTarget = fs.readlinkSync(current);
          // Walk '..' only after checking any intervening symlinks.
          const nextAbs = isAbsolute(linkTarget) ? linkTarget : `${join(current, "..")}/${linkTarget}`;
          if (!nextAbs.startsWith(homePrefix)) throw new TypeError("unsafe owner or link");
          const rest = parts.slice(i + 1).join("/");
          const nextRel = rest ? `${nextAbs.slice(homePrefix.length)}/${rest}` : nextAbs.slice(homePrefix.length);
          const linkId = digest([info.dev, info.ino, info.ctimeNs, info.mtimeNs, linkTarget].map(String));
          entries.push([`${relative}:link:${hops}`, linkId, String(info.mode), String(info.ctimeNs)]);
          return walk(nextRel, hops + 1);
        }
        if (i === parts.length - 1) {
          if (!info.isFile() || info.nlink < 1n) throw new TypeError("unexpected entry");
          const identity = [info.dev, info.ino, info.mode, info.size, info.ctimeNs, info.mtimeNs];
          const id = digest(identity.map(String));
          entries.push([relative, id, String(info.mode), String(info.ctimeNs)]);
          return { id, size: info.size, mode: Number(info.mode), resolved: current };
        }
        if (!info.isDirectory()) throw new TypeError("unexpected entry");
      }
      return null;
    };
    return walk(relative, 0);
  }
  function tool(paths) {
    let result = "missing";
    for (const path of paths) {
      const file = statTool(path);
      if (!file) continue;
      result = "denied";
      if (!file.size || !(file.mode & 0o100)) continue;
      fs.accessSync(file.resolved, fs.constants.X_OK);
      return "executable";
    }
    return result;
  }
  function config(path, minimum) {
    const file = stat(path);
    if (!file) return { state: "missing", id: null };
    // Even "a: b" needs four bytes and "{}" needs two. Do not read
    // potentially sensitive values. Only the profile check can prove validity.
    const present = file.size >= minimum && (file.mode & 0o400);
    return { state: present ? "present" : "invalid", id: file.id };
  }
  const hermes = tool([".hermes/bin/hermes", "venv/bin/python", ".venv/bin/python"]
    .map(path => `.hermes/hermes-agent/${path}`));
  const omh = tool([".local/bin/omh", ".bun/bin/omh"]);
  const plugin = Boolean(stat(".hermes/plugins/omh", "dir"));
  const primary = config(".hermes/config.yaml", 4n);
  const profile = ".hermes/profiles/omh-tui";
  const directory = stat(profile, "dir");
  let dedicated = "missing";
  let dedicatedId = null;
  if (directory) {
    const settings = config(`${profile}/config.yaml`, 4n);
    const marker = config(`${profile}/omh-tui-home.json`, 2n);
    dedicated = settings.state === "present" && marker.state === "present" ? "present" : "invalid";
    dedicatedId = digest([directory.id, settings.id, marker.id]);
  }
  const profileIds = Object.freeze({ primary: primary.id, dedicated: dedicatedId });
  return { hermes, omh, plugin, primary: primary.state, dedicated, files: digest(entries),
    profileIds, profileValidity: "unverified" };
}

function mobileState(service, targetVersion, account) {
  if (!service || !version(targetVersion)) return "unknown";
  if (service.state === "absent") return service.owner == null && service.version == null ? "absent" : "unknown";
  if (!text(service.owner)) return "unknown";
  if (service.owner !== account) return "other-owner";
  if (service.state === "interrupted") return "interrupted";
  if (!version(service.version) || !["running", "stopped"].includes(service.state)) return "unknown";
  const installed = service.version.split(".").map(BigInt);
  for (const [i, part] of targetVersion.split(".").map(BigInt).entries()) {
    if (installed[i] !== part) return installed[i] > part ? "newer" : "older";
  }
  return service.state === "running" ? "current" : "stopped";
}

const blocked = (reason, next = "recheck") => ({ status: "blocked", reason, next });
const user = (reason, next) => ({ status: "user", reason, next });
const checked = (reason, next) => ({ status: "verified", reason, next });

function decide(facts) {
  const { hermes, omh, primary, dedicated, mobile, desktop, jobs, power, network } = facts;
  if (mobile === "other-owner" || facts.workOwner === "other") return blocked("other-owner", "choose-account");
  if (jobs && facts.workOwner === "unknown") return blocked("work-owner-unknown");
  if (mobile === "unknown" || jobs === null || desktop === "unknown") return blocked("host-unknown");
  if (hermes === "denied" || omh === "denied") return blocked("permission", "check-permission");
  if (power !== "awake") return user("power", "check-power");
  if (network !== "online") return user("network", "check-network");
  if (mobile === "newer") return blocked("newer-installed", "keep-version");
  if (mobile === "interrupted") return { status: "recovering", reason: "interrupted", next: "inspect-recovery" };
  if (desktop === "remote") return user("remote-desktop", "choose-host");
  if (desktop === "local") return user("desktop", "check-coexistence");
  if (facts.profileDeleted !== false) return user("profile-selection", "choose-profile");
  if (facts.conflict !== false) return blocked("settings-conflict", "review-settings");
  if (dedicated === "invalid") return blocked("incomplete-profile", "review-profile");
  if (primary === "invalid" || (hermes === "executable" && primary !== "present")) {
    return user("account-setup", "connect-account");
  }
  if (mobile !== "absent") {
    if (mobile === "current") return checked("same-version", "verify-services");
    if (jobs) return user("busy", "review-work");
    return user(mobile, mobile === "older" ? "review-update" : "review-restart");
  }
  if (hermes === "missing") return omh === "missing" ? checked("empty", "check-tools") :
    checked("omh-only", "locate-hermes");
  if (omh === "missing") return checked("hermes-only", "check-account");
  if (!facts.plugin || dedicated !== "present") return checked("profile-incomplete", "review-profile");
  return checked("tools-present", "verify-profiles");
}

function inspectFiles(request, host, system) {
  const { home, workdir } = request;
  for (const path of [home, workdir]) {
    if (!text(path) || !isAbsolute(path) || resolve(path) !== path || fs.realpathSync(path) !== path) {
      throw new TypeError("invalid location");
    }
    const info = fs.lstatSync(path);
    if (!info.isDirectory() || info.uid !== system.uid || !(info.mode & 0o100)) throw new TypeError("unsafe location");
    fs.accessSync(path, fs.constants.X_OK);
  }
  const jobs = Number.isSafeInteger(host.jobs) && host.jobs >= 0 ? host.jobs : null;
  const service = host.service;
  const owner = id => !text(id) ? "unknown" : id === host.account ? "self" : "other";
  return Object.freeze({
    ...metadata(home, system.uid), jobs,
    workOwner: jobs === 0 ? "none" : owner(host.workOwner),
    serviceOwner: service?.state === "absent" ? "none" : owner(service?.owner),
    desktop: ["none", "local", "remote"].includes(host.desktop) ? host.desktop : "unknown",
    power: ["awake", "sleeping", "may-sleep"].includes(host.power) ? host.power : "unknown",
    network: ["online", "offline", "restricted"].includes(host.network) ? host.network : "unknown",
    conflict: host.conflict === false ? false : host.conflict === true ? true : null,
    profileDeleted: host.profileDeleted === false ? false : host.profileDeleted === true ? true : null,
    mobile: mobileState(service, request.targetVersion, host.account),
    running: service?.state === "running",
    installedVersion: version(service?.version) ? service.version : null,
  });
}

// `observe()` is a fresh, trusted, metadata-only platform probe, not data from
// a web request. Keep private facts distinct from the public journey event.
export function inspectHost(request) {
  const { execution, target, destination, profile, targetVersion } = request;
  const selection = [execution, target, destination, profile, targetVersion, request.account, request.fixture === true];
  const result = (decision, facts = {}) => {
    const intent = digest(selection);
    return Object.freeze({ intent, selection: digest([intent, facts.profileIds]),
      facts: Object.freeze(facts), decision: Object.freeze(decision) });
  };
  if (execution === "web") return result(user("web-only", "open-local-tool"));
  if (!["pc", "server"].includes(target) || ![destination, profile].every(text) ||
      !(execution === "local" || (execution === "remote" && target === "server"))) {
    return result(user("target-unknown", "choose-host"));
  }
  if (!version(targetVersion)) return result(blocked("release-unknown", "verify-release"));
  try {
    const host = request.observe();
    const fixture = request.fixture === true;
    const system = fixture ? host.system : { ...host.system, ...localSystem() };
    const platform = classifySystem(system, target);
    selection.push(request.home, request.workdir, host.account, host.machine, system.uid);
    const accountVerified = text(host.account) && host.account === request.account && host.admin === false &&
      (fixture || (system.uid !== 0 && process.geteuid?.() === system.uid));
    const basis = { platform, targetVersion, mode: fixture ? "fixture" : "local", accountVerified };
    if (!accountVerified) return result(blocked("account", "choose-account"), basis);
    if (!text(host.machine) || host.machine !== destination) return result(user("wrong-host", "choose-host"), basis);
    if (platform === "guide") return result(blocked("unsupported", "show-guide"), basis);
    if (host.canExecute !== true || host.writable !== true) return result(blocked("permission", "check-permission"), basis);
    const facts = { ...basis, ...inspectFiles(request, host, system) };
    return result(decide(facts), facts);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return result(blocked("inspection-unavailable"));
  }
}
