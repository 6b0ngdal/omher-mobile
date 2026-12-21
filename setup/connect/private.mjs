export const privateGuide = Object.freeze({
  provider: "Tailscale",
  pc: "Without a dedicated address, a private network could link your PC and phone. This requires Tailscale on the PC.",
  phone: "Your iPhone or Android phone would also need Tailscale. OMHER runs separately in your browser.",
  requirements: "Check the current personal plan limits and work plan fees. For work devices, get administrator approval first.",
  approval: "Both devices require the same account. Check the PC and network names before approval: issuing a certificate can make both names public.",
  alternative: "Stop if registration, costs or company policy rule this out. You can check an existing protected dedicated address instead.",
  limit: "This option is unavailable pending security review. Do not install anything or sign up yet.",
});

const port = value => Number.isInteger(value) && value >= 1 && value <= 65535;

// A simulated Serve host has the reserved .example suffix. No listener,
// provider client, request identity header or activation switch lives here.
export function checkPrivate(target, observation) {
  if (!/^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.ts\.net\.example$/.test(target.privateOrigin) ||
      observation.sharing !== "tailnet-only" || observation.policy !== "owner-device-only" ||
      observation.nameDisclosureAccepted !== true) return "private-scope";
  if (observation.pcApp !== "connected" || observation.phoneApp !== "connected" ||
      observation.pcOwner !== target.owner || observation.phoneOwner !== target.owner ||
      observation.deviceApproved !== true) return "device-unconfirmed";
  if (!port(target.port) || !port(observation.privatePort) || observation.privatePort === target.port ||
      observation.upstream !== `http://127.0.0.1:${observation.privatePort}` ||
      observation.directLocal !== "denied") return "entrance-unconfirmed";
  if (observation.identitySource !== "server-verified-user" ||
      observation.sharedUser !== "denied" || observation.taggedDevice !== "denied" ||
      observation.clientIdentity !== "ignored") return "identity-unconfirmed";
  if (observation.refusalParity !== true || observation.independentReview !== "approved") {
    return "review-required";
  }
  return null;
}
