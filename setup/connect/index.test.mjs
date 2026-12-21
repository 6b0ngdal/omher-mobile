import assert from "node:assert/strict";
import test from "node:test";
import { planConnection } from "./index.mjs";

const tunnelId = "11111111-1111-4111-8111-111111111111";
const otherTunnelId = "22222222-2222-4222-8222-222222222222";
const facts = {
  mode: "fixture", accountVerified: true, serviceOwner: "self", workOwner: "none",
  mobile: "current", running: true, network: "online", power: "awake", platform: "windows-11-x64",
};
const inspection = { selection: "1".repeat(64), decision: { status: "verified" }, facts };
const request = {
  inspection, mode: "fixture", policy: "personal", intent: "existing", approval: "reuse",
  address: "https://phone.example:8443", now: 1000,
  target: {
    owner: "user-1", phone: "device-1", team: "team.cloudflareaccess.com",
    audience: "c".repeat(64), port: 8797, tunnelId,
  },
  observation: {
    mode: "fixture", route: "access", origin: "https://phone.example:8443",
    selection: inspection.selection, phone: "device-1", checkedAt: 900, expiresAt: 1001,
    tls: "trusted", scope: "dedicated", accessEnforced: true,
    subject: "user-1", allowedOwners: ["user-1"], anonymous: "denied", otherUser: "denied",
    expiredSession: "denied", otherServices: "unchanged",
    issuer: "https://team.cloudflareaccess.com", audience: "c".repeat(64),
    upstream: "http://127.0.0.1:8797", identitySource: "access-verified-user",
    policy: "single-user-all-paths", bypass: false, protectedBeforePublish: true,
    dns: {
      hostname: "phone.example",
      recordType: "CNAME",
      target: `${tunnelId}.cfargotunnel.com`,
      proxied: true,
    },
    tunnel: {
      id: tunnelId,
      status: "healthy",
      connectors: 2,
      ingress: [{ hostname: "phone.example", service: "http://127.0.0.1:8797" }],
    },
    tunnels: [
      {
        id: otherTunnelId,
        status: "healthy",
        connectors: 2,
        ingress: [{ hostname: "other.example", service: "http://127.0.0.1:9000" }],
      },
      {
        id: tunnelId,
        status: "healthy",
        connectors: 2,
        ingress: [{ hostname: "phone.example", service: "http://127.0.0.1:8797" }],
      },
    ],
    probe: {
      unauthenticatedStatus: 302,
      authenticatedStatus: 200,
      redirected: false,
      finalOrigin: "https://phone.example:8443",
      appVerified: true,
      cfError: null,
    },
  },
};

test("simulation shares only a reserved origin, route and expiry, never a real handoff", () => {
  const result = planConnection(request);
  assert.deepEqual(result.simulation, { origin: request.address, route: "access", expiresAt: 1001 });
  assert.equal(result.handoff, null);
  assert.equal(result.enabled, false);
  assert.equal(result.decision.status, "blocked");
  for (const value of ["user-1", "device-1", inspection.selection, request.target.team, request.target.audience, tunnelId, otherTunnelId]) {
    assert.equal(JSON.stringify(result).includes(value), false);
  }
});

test("new addresses require terms and direct browser approval, not reuse consent", () => {
  const fresh = { ...request, intent: "new" };
  assert.equal(planConnection(fresh).decision.next, "review-requirements");
  assert.equal(planConnection({ ...fresh, termsAccepted: true }).decision.next, "review-browser-approval");
  assert.equal(planConnection({ ...fresh, termsAccepted: true, approval: "browser-approved" }).simulation.origin, request.address);
});

test("no domain selects the private guide but a malformed address never switches providers", () => {
  const result = planConnection({ ...request, address: null });
  assert.equal(result.route, "private");
  assert.equal(result.decision.next, "review-requirements");
  assert.equal(result.simulation, null);
  for (const address of ["", undefined, "http://private.example"]) {
    assert.equal(planConnection({ ...request, address }).decision.reason, "invalid-address");
  }
});

for (const [index, [patch, expected]] of [
  [{ mode: "local" }, "provider-unverified"],
  [{ inspection: { ...inspection, facts: { ...facts, mode: "local" } } }, "provider-unverified"],
  [{ inspection: { ...inspection, facts: { ...facts, accountVerified: false } } }, "other-owner"],
  [{ inspection: { ...inspection, facts: { ...facts, workOwner: "other" } } }, "other-owner"],
  [{ inspection: { ...inspection, facts: { ...facts, platform: "guide" } } }, "unsupported"],
  [{ inspection: { ...inspection, facts: { ...facts, running: false } } }, "host-unconfirmed"],
  [{ inspection: { ...inspection, decision: { status: "blocked" } } }, "host-unconfirmed"],
  [{ now: 1001 }, "expired"],
  [{ now: 899 }, "expired"],
  [{ now: NaN }, "expired"],
  [{ policy: undefined }, "policy"],
  [{ approval: undefined }, "reuse"],
  [{ observation: undefined }, "missing-observation"],
  [{ target: undefined }, "missing-owner-or-phone"],
  [{ address: "https://phone.example.org", observation: { ...request.observation, origin: "https://phone.example.org" } }, "invalid-address"],
].entries()) {
  test(`a missing or inconsistent prerequisite blocks simulation (${index}: ${expected})`, () => {
    const result = planConnection({ ...request, ...patch });
    assert.equal(result.decision.reason, expected);
    assert.equal(result.simulation, null);
  });
}

for (const [field, value, reason] of [
  ["selection", "2".repeat(64), "wrong-target"],
  ["phone", "device-2", "wrong-target"],
  ["origin", "https://phone.example", "wrong-target"],
  ["mode", "local", "missing-observation"],
  ["route", "private", "missing-observation"],
  ["scope", "temporary", "unprotected"],
  ["tls", "warning", "unprotected"],
  ["allowedOwners", ["user-1", "user-2"], "other-owner"],
  ["allowedOwners", [], "other-owner"],
  ["anonymous", "unknown", "denial-unconfirmed"],
  ["otherUser", "allowed", "denial-unconfirmed"],
  ["expiredSession", undefined, "denial-unconfirmed"],
  ["otherServices", "changed", "service-conflict"],
  ["dnsChanged", true, "service-conflict"],
  ["sharedTunnelRestarted", true, "service-conflict"],
]) {
  test(`inconsistent observation: ${field}`, () => {
    const result = planConnection({ ...request, observation: { ...request.observation, [field]: value } });
    assert.equal(result.decision.reason, reason);
    assert.equal(result.simulation, null);
    assert.equal(JSON.stringify(result).includes(request.address), false);
  });
}

test("wrong DNS fails closed even when another tunnel on the host is healthy", () => {
  const result = planConnection({
    ...request,
    observation: {
      ...request.observation,
      dns: {
        hostname: "phone.example",
        recordType: "CNAME",
        target: `${otherTunnelId}.cfargotunnel.com`,
        proxied: true,
      },
    },
  });
  assert.equal(result.simulation, null);
  assert.equal(result.handoff, null);
  assert.equal(result.enabled, false);
  assert.equal(result.decision.status, "blocked");
  assert.equal(result.decision.reason, "dns-mismatch");
  assert.equal(result.decision.next, "check-dns");
  assert.equal(JSON.stringify(result).includes(otherTunnelId), false);
});

test("wrong tunnel target fails closed despite another healthy tunnel", () => {
  const { tunnelId: _omitted, ...targetWithoutId } = request.target;
  const result = planConnection({
    ...request,
    target: targetWithoutId,
    observation: {
      ...request.observation,
      dns: {
        hostname: "phone.example",
        recordType: "CNAME",
        target: `${otherTunnelId}.cfargotunnel.com`,
        proxied: true,
      },
      tunnel: {
        id: otherTunnelId,
        status: "healthy",
        connectors: 2,
        ingress: [{ hostname: "other.example", service: "http://127.0.0.1:9000" }],
      },
      tunnels: [
        {
          id: otherTunnelId,
          status: "healthy",
          connectors: 2,
          ingress: [{ hostname: "other.example", service: "http://127.0.0.1:9000" }],
        },
      ],
    },
  });
  assert.equal(result.simulation, null);
  assert.equal(result.decision.status, "blocked");
  assert.equal(result.decision.reason, "wrong-tunnel");
  assert.equal(result.decision.next, "check-tunnel");
});

test("Cloudflare 1033 fails closed without restarting shared tunnels", () => {
  const result = planConnection({
    ...request,
    observation: {
      ...request.observation,
      tunnel: {
        ...request.observation.tunnel,
        status: "disconnected",
        connectors: 0,
        errorCode: 1033,
      },
      tunnels: [
        request.observation.tunnels[0],
        {
          ...request.observation.tunnel,
          status: "disconnected",
          connectors: 0,
          errorCode: 1033,
        },
      ],
      probe: {
        unauthenticatedStatus: 302,
        authenticatedStatus: 530,
        redirected: false,
        finalOrigin: "https://phone.example:8443",
        appVerified: false,
        cfError: 1033,
      },
    },
  });
  assert.equal(result.simulation, null);
  assert.equal(result.decision.status, "blocked");
  assert.equal(result.decision.reason, "tunnel-error-1033");
  assert.equal(result.decision.next, "check-tunnel");
});

test("login redirect alone fails closed and never produces a simulation or handoff", () => {
  const result = planConnection({
    ...request,
    observation: {
      ...request.observation,
      probe: {
        unauthenticatedStatus: 302,
        authenticatedStatus: 302,
        redirected: true,
        location: "https://team.cloudflareaccess.com/cdn-cgi/access/login/phone.example",
        finalOrigin: "https://team.cloudflareaccess.com",
        appVerified: false,
        cfError: null,
      },
    },
  });
  assert.equal(result.simulation, null);
  assert.equal(result.handoff, null);
  assert.equal(result.enabled, false);
  assert.equal(result.decision.status, "blocked");
  assert.equal(result.decision.reason, "login-redirect-only");
  assert.equal(result.decision.next, "check-endpoint");
});

test("missing route or probe evidence fails closed rather than falling back to success", () => {
  for (const [omitted, expectedReason] of [
    ["dns", "dns-mismatch"],
    ["tunnel", "tunnel-unconfirmed"],
    ["probe", "endpoint-unconfirmed"],
  ]) {
    const obs = { ...request.observation };
    delete obs[omitted];
    const result = planConnection({ ...request, observation: obs });
    assert.equal(result.simulation, null, omitted);
    assert.equal(result.decision.reason, expectedReason, omitted);
  }
});
