import { inspectHost } from "./inspect.mjs";

const text = value => typeof value === "string" && value.trim().length > 0;
const stop = (reason, next, status = "blocked") => ({ status, reason, next, tools: [], steps: [] });
const recheck = () => stop("observation-changed", "recheck");
const separate = reason => stop(reason, "choose-environment", "user");
const connect = () => stop("account-setup", "connect-account", "user");
const review = () => stop("profile-unverified", "review-profile", "user");
const cancelled = () => stop("cancelled", "resume", "cancelled");

// Desktop precedes deletion/conflict in inspectHost. Resolving its mode must
// never bypass those checks, or an upgrade/recovery decision behind it.
function gate({ decision, facts }) {
  if (decision.status !== "verified" && decision.reason !== "desktop") {
    return stop(decision.reason, decision.next, decision.status);
  }
  if (facts.profileDeleted !== false) return stop("profile-selection", "choose-profile", "user");
  if (facts.conflict !== false) return stop("settings-conflict", "review-settings");
  if (facts.dedicated === "invalid") return review();
  if (facts.primary === "invalid" || (facts.hermes === "executable" && facts.primary !== "present")) {
    return connect();
  }
  if (!["absent", "current"].includes(facts.mobile)) return separate("existing-service");
  return null;
}

function sameOwner(request, observed) {
  return observed?.account === request.account && observed.machine === request.destination &&
    text(request.providerId) && observed.providerId === request.providerId;
}

function matchesProfile(request, profile, id) {
  return text(id) && profile?.valid === true && profile.id === id &&
    text(profile.botId) && sameOwner(request, profile);
}

function checkProfiles(request, facts, proof) {
  const { primary, dedicated } = proof;
  const ids = facts.profileIds;
  for (const profile of [primary, dedicated]) {
    if (profile && profile.account !== request.account) return stop("other-owner", "choose-account");
    if (profile && profile.machine !== request.destination) return stop("wrong-host", "choose-host");
  }
  if (facts.primary === "present") {
    if (proof.account !== "connected" || !matchesProfile(request, primary, ids.primary) ||
        (request.profile === "default" && primary.botId !== request.botId)) return connect();
  } else if (primary !== null || proof.account !== "absent") {
    return separate("unlocated-profile");
  }
  if (facts.dedicated === "present") {
    if (!primary || !matchesProfile(request, dedicated, ids.dedicated) ||
        primary.botId === dedicated.botId ||
        (request.profile === "omh-tui" && dedicated.botId !== request.botId)) return review();
  } else if (dedicated !== null || request.profile === "omh-tui") {
    return review();
  }
  return null;
}

function matchesDesktop(request, facts, desktop) {
  const selected = request.profile === "default" ? facts.profileIds.primary : facts.profileIds.dedicated;
  return desktop?.running === true && desktop.mode === facts.desktop &&
    desktop.access === "read-only" && sameOwner(request, desktop) && text(selected) &&
    desktop.profileId === selected && text(request.botId) && desktop.botId === request.botId;
}

function decide(request, facts, proof) {
  if (proof.account === "cancelled") return cancelled();
  if (proof.locked !== false) return stop("profile-lock", "review-work", "user");
  if (proof.location !== "standard") return separate("custom-location");
  if (proof.runtime !== "own") return separate("runtime-unverified");
  if (proof.messaging !== false) return stop("messaging", "review-settings");
  if (facts.desktop === "none" ? proof.desktop !== null : !matchesDesktop(request, facts, proof.desktop)) {
    return separate("desktop-unverified");
  }

  // A missing file at the standard path isn't evidence that Hermes is
  // absent. An OMH installation can point at a different runtime.
  const needHermes = facts.hermes === "missing";
  const needOmh = facts.omh === "missing";
  if (!needOmh && (proof.link !== (needHermes ? "absent" : "matched") ||
      (needHermes && proof.hermes !== "absent"))) {
    return stop("hermes-link", "locate-hermes");
  }
  if (proof.hermes !== (needHermes ? "absent" : "verified") ||
      proof.omh !== (needOmh ? "absent" : "verified")) return stop("tool-location", "review-location");

  const issue = checkProfiles(request, facts, proof);
  if (issue) return issue;
  if (proof.plugin !== facts.plugin || (needOmh && facts.plugin)) return review();
  if (!needHermes && !needOmh && facts.plugin && facts.dedicated === "present") {
    const next = facts.mobile === "current" ? "verify-services" : "verify-runtime";
    return { status: "verified", reason: "reuse", next, tools: [], steps: [next] };
  }

  // Never fix up a live or previously managed environment as a first install.
  if (facts.desktop === "local" || facts.mobile !== "absent") return separate("existing-install");
  if (facts.jobs > 0) return stop("busy", "review-work", "user");
  if (facts.dedicated !== "missing" || (!needHermes && !needOmh)) return review();
  if (proof.prerequisites !== "verified") return stop("prerequisites", "check-tools");

  const tools = [];
  const steps = [];
  if (needHermes) {
    tools.push("hermes");
    steps.push("install-hermes", "connect-account");
  }
  if (needOmh) {
    tools.push("omh");
    steps.push("install-omh");
  }
  // This is a forecast, not an executable batch. Re-observe after each
  // step. Even an empty target requires a user decision before creation.
  steps.push("review-profile");
  return { status: "user", reason: "missing-tools", next: steps[0], tools, steps };
}

/**
 * Read-only. request extends inspectHost's request with the user's selected
 * botId and providerId for reuse. probe(inspection) is a trusted synchronous
 * host diagnostic, never browser input. It must bind semantic checks to the
 * observed selection, file set and individual profile IDs. No config, login
 * material or stable identifiers are returned to the progress view.
 */
export function planProfiles(request, probe) {
  if (request.cancelled === true) return cancelled();
  const before = inspectHost(request);
  const hold = gate(before);
  if (hold) return hold;
  if (!["default", "omh-tui"].includes(request.profile)) return stop("profile-selection", "choose-profile", "user");
  if (typeof probe !== "function") return stop("unverified", "verify-profiles");
  const { botId, providerId } = request;
  try {
    const proof = probe(before);
    if (!proof || proof.selection !== before.selection || proof.files !== before.facts.files) return recheck();
    const result = decide(request, before.facts, proof);
    if (request.cancelled === true) return cancelled();
    if (request.botId !== botId || request.providerId !== providerId ||
        JSON.stringify(inspectHost(request)) !== JSON.stringify(before)) return recheck();
    return result;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return stop("probe-failed", "recheck");
  }
}
