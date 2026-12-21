import { classifySystem } from "../inspect.mjs";
import { hostPlan } from "./contract.mjs";

const positive = value => Number.isSafeInteger(value) && value > 0;
const blocked = reason => ({ supported: false, observed: false, reason });

// Read observations only. A matching fixture is not a host capability grant.
export function linuxPreflight(input) {
  if (input?.mode !== "fixture") return blocked("live-unverified");
  const { system, target, manager, uid, port, installed, restartConsent } = input;
  if (!system || system.platform !== "linux" ||
      classifySystem(system, target === "linux-server-x64" ? "server" : "desktop") !== target) {
    return blocked("target");
  }
  if (target === "ubuntu-24.04-arm64") return blocked("separate-arm64-build-and-device-required");
  const plan = hostPlan(input);
  if (plan.route !== "native") return blocked(plan.reason);
  if (!positive(uid) || uid !== system.uid) return blocked("service-owner");
  if (!positive(port) || port > 65535) return blocked("port");
  if (installed !== null) {
    if (installed?.webUid !== uid || installed.appUid !== uid) return blocked("previous-owner");
    if (restartConsent !== true) return blocked("restart-consent");
  }
  if (manager?.name !== "systemd" ||
      !((manager.state === "running" && manager.status === 0) ||
        (manager.state === "degraded" && manager.status === 1))) return blocked("service-manager");
  return { supported: false, observed: true, reason: "live-unverified" };
}

// Each sample covers BOTH units in one observation window. Do not combine
// a web reading before logout with an app reading from a different boot.
export function observeLinuxPair(input, samples) {
  const preflight = linuxPreflight(input);
  if (!preflight.observed) return preflight;
  if (!Array.isArray(samples) || samples.length < 2) return blocked("observation-window");
  let last;
  for (const sample of samples) {
    if (!Number.isSafeInteger(sample?.at) || sample.at < 0 || (last && sample.at <= last.at) ||
        typeof sample.boot !== "string" || !sample.boot || (last && last.boot !== sample.boot)) {
      return blocked("observation-window");
    }
    for (const key of ["web", "app"]) {
      const unit = sample[key];
      if (unit?.enabled !== true || unit.active !== true || unit.state !== "running" ||
          unit.result !== "success" || unit.restarts !== 0 || !positive(unit.pid) ||
          (last && last[key].pid !== unit.pid)) return blocked(`${key}-unstable`);
      if (unit.uid !== input.uid) return blocked(`${key}-owner`);
    }
    if (sample.web.pid === sample.app.pid) return blocked("shared-process");
    last = sample;
  }
  const { listener, web } = last;
  if (listener?.address !== "127.0.0.1" || listener.port !== input.port ||
      listener.pid !== web.pid) return blocked("web-listener");
  return preflight;
}
