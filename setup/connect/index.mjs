import { accessGuide, checkAccess, isDedicatedOrigin } from "./access.mjs";
import { checkPrivate, privateGuide } from "./private.mjs";

const platforms = new Set([
  "windows-11-x64", "macos-arm64", "macos-x64",
  "ubuntu-24.04-x64", "ubuntu-24.04-arm64", "linux-server-x64",
]);
const id = value => typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const accessNext = Object.freeze({
  "dns-mismatch": "check-dns",
  "wrong-tunnel": "check-tunnel",
  "tunnel-unconfirmed": "check-tunnel",
  "tunnel-error-1033": "check-tunnel",
  "login-redirect-only": "check-endpoint",
  "endpoint-unconfirmed": "check-endpoint",
});

// Only consume observations from the local setup process, never request headers.
// The inspected selection binds account, PC, profile, version and fixture mode.
function checkObservation({ inspection, target, observation, now }, origin) {
  if (!id(target?.owner) || !id(target.phone)) return "missing-owner-or-phone";
  if (typeof inspection.selection !== "string" || !/^[a-f0-9]{64}$/.test(inspection.selection) ||
      observation?.selection !== inspection.selection ||
      observation.origin !== origin || observation.phone !== target.phone) return "wrong-target";
  if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(observation.checkedAt) ||
      observation.checkedAt < 0 || observation.checkedAt > now ||
      !Number.isSafeInteger(observation.expiresAt) || observation.expiresAt <= now) return "expired";
  if (observation.tls !== "trusted" || observation.scope !== "dedicated" ||
      observation.accessEnforced !== true) return "unprotected";
  const { allowedOwners, subject } = observation;
  if (!Array.isArray(allowedOwners) || allowedOwners.length !== 1 ||
      allowedOwners[0] !== target.owner || subject !== target.owner) return "other-owner";
  if (observation.anonymous !== "denied" || observation.otherUser !== "denied" ||
      observation.expiredSession !== "denied") return "denial-unconfirmed";
  if (observation.otherServices !== "unchanged" || observation.dnsChanged === true ||
      observation.tunnelRestarted === true || observation.sharedTunnelRestarted === true) {
    return "service-conflict";
  }
  return null;
}

/**
 * Read-only phone setup advice. address: null explicitly means no domain.
 * The simulation is only for the isolated first-run runner. It is never a
 * journey verification, a login, or a production handoff capability.
 */
export function planConnection(request = {}) {
  const { address, inspection, approval, policy, observation, target } = request;
  const route = address === null ? "private" : "access";
  const guide = route === "private" ? privateGuide : accessGuide;
  const result = (status, reason, next) => Object.freeze({
    route, guide, enabled: false, handoff: null, simulation: null,
    decision: Object.freeze({ status, reason, next }),
  });
  const stop = (reason, next = "recheck") => result("blocked", reason, next);
  const prompt = (reason, next) => result("user", reason, next);
  if (approval === "cancelled") return result("cancelled", "cancelled", "stop");
  if (policy === "denied" || approval === "declined-cost" || approval === "declined-policy") {
    return stop(policy === "denied" ? "company-restriction" : approval, "review-alternative");
  }
  if (route === "access" && !isDedicatedOrigin(address)) return stop("invalid-address", "review-address");
  const facts = inspection?.facts;
  if (facts?.accountVerified !== true || facts.serviceOwner !== "self" ||
      !["none", "self"].includes(facts.workOwner)) return stop("other-owner", "choose-account");
  if (!platforms.has(facts.platform)) return stop("unsupported", "show-guide");
  if (inspection.decision?.status !== "verified" || facts.mobile !== "current" || facts.running !== true ||
      facts.power !== "awake" || facts.network !== "online") return stop("host-unconfirmed", "check-host");
  if (!["personal", "company-approved"].includes(policy)) return prompt("policy", "review-policy");

  const creating = route === "private" || request.intent === "new";
  if (!creating && request.intent !== "existing") return prompt("address-use", "review-address");
  if (creating && request.termsAccepted !== true) return prompt("terms", "review-requirements");
  if (creating && approval !== "browser-approved") return prompt("approval", "review-browser-approval");
  if (!creating && approval !== "reuse") return prompt("reuse", "confirm-reuse");

  // No provider adapter or independent security review has been approved.
  // Even a complete-looking observation cannot authorize a real connection.
  const disabled = stop(route === "private" ? "security-review" : "provider-unverified", "stop");
  if (facts.mode !== "fixture" || request.mode !== "fixture") return disabled;
  if (observation?.mode !== "fixture" || observation.route !== route) return stop("missing-observation");
  const origin = route === "private" ? target?.privateOrigin : address;
  if (!isDedicatedOrigin(origin) || !new URL(origin).hostname.endsWith(".example")) {
    return stop("invalid-address", "review-address");
  }
  const reason = checkObservation(request, origin);
  if (reason) return stop(reason);
  const issue = route === "private" ? checkPrivate(target, observation) : checkAccess(target, observation, origin);
  if (issue) return stop(issue, route === "access" ? (accessNext[issue] ?? "recheck") : "recheck");
  return Object.freeze({
    ...disabled,
    simulation: Object.freeze({ origin, expiresAt: observation.expiresAt, route }),
  });
}
