// Decide which experiment may run, never which installer to publish. Unknown
// ownership, policy and coexistence must stop before a launcher is called.
const isolationCandidates = new Set(["windows-11-x64", "macos-arm64", "macos-x64"]);
const linux = new Set(["ubuntu-24.04-x64", "ubuntu-24.04-arm64", "linux-server-x64"]);
const stop = reason => ({ supported: false, route: null, reason });
const trial = route => ({ supported: false, route, reason: "live-unverified" });

export function hostPlan(input) {
  const h = input ?? {};
  if (!linux.has(h.target) && !isolationCandidates.has(h.target)) return stop("unsupported");
  if (h.policy !== "allowed") return stop("policy");
  if (h.local !== true) return stop("not-local");
  if (h.account !== "standard") return stop("standard-user-required");
  if (h.owner !== "current") return stop("other-account");
  if (h.desktop === "remote") return stop("remote-only");
  if (!["none", "local"].includes(h.desktop) || !["empty", "reuse"].includes(h.existing) ||
      (h.desktop === "local" && h.existing !== "reuse")) return stop("coexistence");
  if (h.sharedChange !== false) return stop("shared-approval");
  if (h.native === "available") return trial("native");
  if (h.native !== "unavailable") return stop("native-unverified");
  if (!isolationCandidates.has(h.target)) return stop("native-unavailable");
  if (h.virtualization !== "available") return stop("virtualization");
  if (h.consent === "declined") return stop("declined");
  if (h.consent !== "granted") return stop("consent-required");
  if (h.compatibility !== "ready") return stop("compatibility-required");
  if (h.reboot !== "not-needed") return stop("reboot-required");
  return trial("isolated-linux");
}
