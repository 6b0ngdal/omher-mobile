export const accessGuide = Object.freeze({
  provider: "Cloudflare Access",
  pc: "Check that your dedicated address points to Bongdal Pocket on this PC. Leave existing connections and shared tunnels unchanged.",
  phone: "Only you should be able to sign in from your phone browser. You do not need a separate OMHER app.",
  requirements: "A new address requires a domain and a Cloudflare account. For work devices, check costs and get administrator approval first.",
  approval: "Before publishing a new address, restrict access to yourself. Approve sign-in in your browser. Never share login details.",
  alternative: "Stop if costs or policies rule this out. You can check an existing, approved dedicated address instead.",
  limit: "This guide does not sign you in, publish an address, change DNS or restart shared tunnels. No live connection has been verified.",
});

// Require the browser's exact origin, not a URL that normalizes to one.
const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const tunnelUuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const redirectStatuses = new Set([301, 302, 303, 307, 308]);

const isObject = value => Boolean(value) && typeof value === "object" && !Array.isArray(value);

export function isDedicatedOrigin(value) {
  if (typeof value !== "string" || value.length > 267 || !URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.protocol !== "https:" || url.origin !== value || url.port === "0") return false;
  const host = url.hostname;
  const parts = host.split(".");
  return host.length <= 253 && parts.length >= 2 && parts.every(part => label.test(part)) &&
    /^[a-z]{2,63}$/.test(parts.at(-1)) &&
    !/(?:^|\.)(?:localhost|local|internal|trycloudflare\.com|ngrok-free\.app|ngrok\.io|ts\.net)$/.test(host);
}

function isAccessLoginUrl(value, team) {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === "https:" &&
    (url.hostname === team || url.hostname.endsWith(".cloudflareaccess.com"));
}

function isTunnel1033(tunnel) {
  return tunnel.errorCode === 1033 || tunnel.status === "error-1033" ||
    tunnel.status === "disconnected" || tunnel.connectors === 0;
}

function isProbe1033(probe) {
  return isObject(probe) &&
    (probe.cfError === 1033 || probe.errorCode === 1033 ||
      probe.authenticatedStatus === 530 || probe.httpStatus === 530);
}

function matchesWildcard(pattern, hostname) {
  if (typeof pattern !== "string" || !pattern.startsWith("*.")) return false;
  const suffix = pattern.slice(1);
  return hostname.endsWith(suffix) && hostname.length > suffix.length;
}

function checkIngress(tunnel, hostname, expectedUpstream) {
  if (!Array.isArray(tunnel.ingress)) return "wrong-tunnel";
  for (const rule of tunnel.ingress) {
    if (!isObject(rule)) return "wrong-tunnel";
    if (rule.hostname === undefined || rule.hostname === "" || rule.hostname === "*") {
      return "wrong-tunnel";
    }
    if (matchesWildcard(rule.hostname, hostname)) return "wrong-tunnel";
    if (rule.hostname === hostname) {
      if (rule.path !== undefined && rule.path !== "") return "wrong-upstream";
      if (rule.service !== expectedUpstream) return "wrong-upstream";
      return null;
    }
  }
  return "wrong-tunnel";
}

// Compare the local verifier's configuration with the independently observed
// application, DNS target, tunnel routing, and authenticated endpoint probe.
// These are fixture observations, not a JWT verifier or live DNS/tunnel mutator.
export function checkAccess(target, observation, expectedOrigin) {
  if (!isObject(target) || !isObject(observation)) return "wrong-application";
  const { team, audience, port } = target;
  if (typeof team !== "string" || !team.endsWith(".cloudflareaccess.com") ||
      !label.test(team.split(".")[0]) || team.split(".").length !== 3 ||
      typeof audience !== "string" || !/^[a-f0-9]{64}$/.test(audience) ||
      observation.issuer !== `https://${team}` || observation.audience !== audience) {
    return "wrong-application";
  }
  const expectedUpstream = `http://127.0.0.1:${port}`;
  if (!Number.isInteger(port) || port < 1 || port > 65535 ||
      observation.upstream !== expectedUpstream) return "wrong-upstream";
  if (observation.identitySource !== "access-verified-user" ||
      observation.policy !== "single-user-all-paths" || observation.bypass !== false ||
      observation.protectedBeforePublish !== true) return "access-unconfirmed";
  if (observation.dnsChanged === true || observation.tunnelRestarted === true ||
      observation.sharedTunnelRestarted === true) return "service-conflict";

  const origin = expectedOrigin ?? observation.origin ?? target.origin;
  if (!isDedicatedOrigin(origin) ||
      (target.origin !== undefined && target.origin !== origin) ||
      (observation.origin !== undefined && observation.origin !== origin)) {
    return "wrong-target";
  }
  const hostname = new URL(origin).hostname;

  const { dns, tunnel, tunnels, probe } = observation;
  if (!isObject(dns)) return "dns-mismatch";
  if (!isObject(tunnel) || typeof tunnel.id !== "string" || !tunnelUuid.test(tunnel.id)) {
    return "tunnel-unconfirmed";
  }
  if (target.tunnelId !== undefined &&
      (typeof target.tunnelId !== "string" || !tunnelUuid.test(target.tunnelId) || tunnel.id !== target.tunnelId)) {
    return "wrong-tunnel";
  }
  if (dns.hostname !== hostname || dns.recordType !== "CNAME" || dns.proxied !== true ||
      dns.target !== `${tunnel.id}.cfargotunnel.com`) {
    return "dns-mismatch";
  }

  let listedTunnel = null;
  if (tunnels !== undefined) {
    if (!Array.isArray(tunnels)) return "wrong-tunnel";
    const matches = tunnels.filter(entry => isObject(entry) && entry.id === tunnel.id);
    if (matches.length !== 1) return "wrong-tunnel";
    listedTunnel = matches[0];
  }

  if (isTunnel1033(tunnel) || (listedTunnel && isTunnel1033(listedTunnel)) || isProbe1033(probe)) {
    return "tunnel-error-1033";
  }
  if (tunnel.status !== "healthy" || !Number.isInteger(tunnel.connectors) || tunnel.connectors < 1) {
    return "tunnel-unconfirmed";
  }
  if (listedTunnel &&
      (listedTunnel.status !== "healthy" || !Number.isInteger(listedTunnel.connectors) || listedTunnel.connectors < 1)) {
    return "tunnel-unconfirmed";
  }

  const ingressIssue = checkIngress(tunnel, hostname, expectedUpstream) ||
    (listedTunnel ? checkIngress(listedTunnel, hostname, expectedUpstream) : null);
  if (ingressIssue) return ingressIssue;

  if (!isObject(probe)) return "endpoint-unconfirmed";
  if (probe.unauthenticatedStatus !== undefined &&
      ![302, 303, 307, 401, 403].includes(probe.unauthenticatedStatus)) {
    return "access-unconfirmed";
  }
  if (probe.loginOnly === true || redirectStatuses.has(probe.authenticatedStatus) ||
      probe.redirected === true || isAccessLoginUrl(probe.location, team) ||
      isAccessLoginUrl(probe.finalOrigin, team)) {
    return "login-redirect-only";
  }
  if (probe.authenticatedStatus !== 200 || probe.redirected !== false ||
      probe.finalOrigin !== origin || probe.appVerified !== true ||
      (probe.cfError !== null && probe.cfError !== undefined) ||
      (probe.errorCode !== null && probe.errorCode !== undefined)) {
    return "endpoint-unconfirmed";
  }

  return null;
}
