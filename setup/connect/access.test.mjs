import assert from "node:assert/strict";
import test from "node:test";
import { accessGuide, checkAccess, isDedicatedOrigin } from "./access.mjs";

test("the address must already be an exact HTTPS origin, including any non-default port", () => {
  for (const address of ["https://phone.example", "https://phone.example:8443"]) {
    assert.equal(isDedicatedOrigin(address), true, address);
  }
  for (const address of [
    null, undefined, {}, "", "http://phone.example", "https://phone.example/",
    "https://phone.example:443", "https://phone.example:0", "https://phone.example:65536",
    "https://name@phone.example", "https://phone.example?q=1", "https://phone.example#part",
    "https://phone.example/path", "https://phone.example/..", "https://phone.example\n",
    "https://phone..example", "https://-phone.example", "https://phone.example.",
    "https://127.0.0.1", "https://[::1]", "https://phone.localhost", "https://tmp.trycloudflare.com",
    "https://tmp.ngrok-free.app", "https://pc.net.ts.net",
  ]) assert.equal(isDedicatedOrigin(address), false, String(address));
});

const tunnelId = "11111111-1111-4111-8111-111111111111";
const otherTunnelId = "22222222-2222-4222-8222-222222222222";
const origin = "https://phone.example";
const target = {
  team: "demo.cloudflareaccess.com",
  audience: "a".repeat(64),
  port: 8797,
  origin,
  tunnelId,
};
const application = {
  origin,
  issuer: "https://demo.cloudflareaccess.com",
  audience: "a".repeat(64),
  upstream: "http://127.0.0.1:8797",
  identitySource: "access-verified-user",
  policy: "single-user-all-paths",
  bypass: false,
  protectedBeforePublish: true,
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
    finalOrigin: origin,
    appVerified: true,
    cfError: null,
  },
};

test("a matching existing protected application needs no new tunnel", () => {
  assert.equal(checkAccess(target, application), null);
});

for (const [field, value, reason] of [
  ["issuer", "https://evil.cloudflareaccess.com", "wrong-application"],
  ["audience", "b".repeat(64), "wrong-application"],
  ["upstream", "http://127.0.0.1:8798", "wrong-upstream"],
  ["upstream", "http://0.0.0.0:8797", "wrong-upstream"],
  ["identitySource", "client-header", "access-unconfirmed"],
  ["identitySource", "service", "access-unconfirmed"],
  ["policy", "single-path", "access-unconfirmed"],
  ["bypass", true, "access-unconfirmed"],
  ["protectedBeforePublish", undefined, "access-unconfirmed"],
  ["dnsChanged", true, "service-conflict"],
  ["tunnelRestarted", true, "service-conflict"],
  ["sharedTunnelRestarted", true, "service-conflict"],
]) {
  test(`Access rejects ${field} = ${value}`, () => {
    assert.equal(checkAccess(target, { ...application, [field]: value }), reason);
  });
}

test("matching malformed application settings cannot confirm the target", () => {
  const team = "demo.cloudflareaccess.com.example";
  assert.equal(checkAccess({ ...target, team }, { ...application, issuer: `https://${team}` }), "wrong-application");
  assert.equal(checkAccess({ ...target, audience: "" }, { ...application, audience: "" }), "wrong-application");
});

test("wrong DNS records are rejected even when another tunnel is healthy", () => {
  assert.equal(checkAccess(target, { ...application, dns: undefined }), "dns-mismatch");
  assert.equal(
    checkAccess(target, {
      ...application,
      dns: { ...application.dns, hostname: "other.example" },
    }),
    "dns-mismatch",
  );
  assert.equal(
    checkAccess(target, {
      ...application,
      dns: { ...application.dns, hostname: "phone.example." },
    }),
    "dns-mismatch",
  );
  assert.equal(
    checkAccess(target, {
      ...application,
      dns: { ...application.dns, recordType: "A", target: "203.0.113.10" },
    }),
    "dns-mismatch",
  );
  assert.equal(
    checkAccess(target, {
      ...application,
      dns: { ...application.dns, proxied: false },
    }),
    "dns-mismatch",
  );
  // DNS points to another healthy tunnel instead of the target tunnel.
  assert.equal(
    checkAccess(target, {
      ...application,
      dns: { ...application.dns, target: `${otherTunnelId}.cfargotunnel.com` },
    }),
    "dns-mismatch",
  );
});

test("wrong tunnel target or missing hostname ingress fails despite another healthy tunnel", () => {
  const targetWithoutId = {
    team: target.team,
    audience: target.audience,
    port: target.port,
    origin: target.origin,
  };
  // DNS and observation point at another healthy tunnel that only routes other.example.
  assert.equal(
    checkAccess(targetWithoutId, {
      ...application,
      dns: { ...application.dns, target: `${otherTunnelId}.cfargotunnel.com` },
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
    }),
    "wrong-tunnel",
  );
  // Target tunnel id explicitly mismatched even though observation tunnel is healthy.
  assert.equal(
    checkAccess(target, {
      ...application,
      dns: { ...application.dns, target: `${otherTunnelId}.cfargotunnel.com` },
      tunnel: {
        id: otherTunnelId,
        status: "healthy",
        connectors: 2,
        ingress: [{ hostname: "phone.example", service: "http://127.0.0.1:8797" }],
      },
    }),
    "wrong-tunnel",
  );
  // Same tunnel has matching hostname but routes to the wrong local port.
  assert.equal(
    checkAccess(target, {
      ...application,
      tunnel: {
        ...application.tunnel,
        ingress: [{ hostname: "phone.example", service: "http://127.0.0.1:8798" }],
      },
      tunnels: [
        application.tunnels[0],
        {
          ...application.tunnel,
          ingress: [{ hostname: "phone.example", service: "http://127.0.0.1:8798" }],
        },
      ],
    }),
    "wrong-upstream",
  );
  // Tunnels inventory shows another healthy tunnel while target tunnel is absent from inventory.
  assert.equal(
    checkAccess(target, {
      ...application,
      tunnels: [application.tunnels[0]],
    }),
    "wrong-tunnel",
  );
  // Catch-all or wildcard rule shadowing the target hostname prevents reaching the target service.
  assert.equal(
    checkAccess(target, {
      ...application,
      tunnel: {
        ...application.tunnel,
        ingress: [
          { service: "http_status:404" },
          { hostname: "phone.example", service: "http://127.0.0.1:8797" },
        ],
      },
      tunnels: undefined,
    }),
    "wrong-tunnel",
  );
  assert.equal(
    checkAccess(target, {
      ...application,
      tunnel: {
        ...application.tunnel,
        ingress: [
          { hostname: "*.example", service: "http://127.0.0.1:9000" },
          { hostname: "phone.example", service: "http://127.0.0.1:8797" },
        ],
      },
      tunnels: undefined,
    }),
    "wrong-tunnel",
  );
  // Path-scoped ingress does not publish the whole app upstream.
  assert.equal(
    checkAccess(target, {
      ...application,
      tunnel: {
        ...application.tunnel,
        ingress: [{ hostname: "phone.example", path: "^/login", service: "http://127.0.0.1:8797" }],
      },
      tunnels: undefined,
    }),
    "wrong-upstream",
  );
  // Conflicting duplicate tunnel entries in inventory fail closed.
  assert.equal(
    checkAccess(target, {
      ...application,
      tunnels: [
        application.tunnel,
        { ...application.tunnel, status: "disconnected", connectors: 0, errorCode: 1033 },
      ],
    }),
    "wrong-tunnel",
  );
});

test("Cloudflare 1033 and disconnected tunnel states are rejected even with another healthy tunnel", () => {
  assert.equal(
    checkAccess(target, {
      ...application,
      tunnel: { ...application.tunnel, status: "disconnected", connectors: 0, errorCode: 1033 },
      tunnels: [
        application.tunnels[0],
        { ...application.tunnel, status: "disconnected", connectors: 0, errorCode: 1033 },
      ],
      probe: { ...application.probe, authenticatedStatus: 530, cfError: 1033, appVerified: false },
    }),
    "tunnel-error-1033",
  );
  assert.equal(
    checkAccess(target, {
      ...application,
      probe: { ...application.probe, authenticatedStatus: 530, cfError: 1033, appVerified: false },
    }),
    "tunnel-error-1033",
  );
  assert.equal(
    checkAccess(target, {
      ...application,
      tunnel: { ...application.tunnel, connectors: 0 },
      tunnels: [application.tunnels[0], { ...application.tunnel, connectors: 0 }],
    }),
    "tunnel-error-1033",
  );
  assert.equal(
    checkAccess(target, {
      ...application,
      tunnel: { ...application.tunnel, status: "error-1033" },
      tunnels: [application.tunnels[0], { ...application.tunnel, status: "error-1033" }],
    }),
    "tunnel-error-1033",
  );
});

test("login redirect alone never counts as confirmed access", () => {
  assert.equal(
    checkAccess(target, {
      ...application,
      probe: {
        unauthenticatedStatus: 302,
        authenticatedStatus: 302,
        redirected: true,
        location: "https://demo.cloudflareaccess.com/cdn-cgi/access/login/phone.example",
        finalOrigin: "https://demo.cloudflareaccess.com",
        appVerified: false,
        cfError: null,
      },
    }),
    "login-redirect-only",
  );
  // Following the Access login redirect to a 200 login page on *.cloudflareaccess.com is still redirect-only.
  assert.equal(
    checkAccess(target, {
      ...application,
      probe: {
        unauthenticatedStatus: 302,
        authenticatedStatus: 200,
        redirected: true,
        finalOrigin: "https://demo.cloudflareaccess.com",
        appVerified: false,
        cfError: null,
      },
    }),
    "login-redirect-only",
  );
  assert.equal(
    checkAccess(target, {
      ...application,
      probe: {
        ...application.probe,
        loginOnly: true,
      },
    }),
    "login-redirect-only",
  );
  // Missing probe or unverified origin response fails closed.
  assert.equal(checkAccess(target, { ...application, probe: undefined }), "endpoint-unconfirmed");
  assert.equal(
    checkAccess(target, {
      ...application,
      probe: { ...application.probe, appVerified: false },
    }),
    "endpoint-unconfirmed",
  );
  assert.equal(
    checkAccess(target, {
      ...application,
      probe: { ...application.probe, authenticatedStatus: 502, appVerified: false },
    }),
    "endpoint-unconfirmed",
  );
  // Unauthenticated 200 contradicts Access protection.
  assert.equal(
    checkAccess(target, {
      ...application,
      probe: { ...application.probe, unauthenticatedStatus: 200 },
    }),
    "access-unconfirmed",
  );
});

test("accessGuide states that DNS and shared tunnels are not changed or restarted automatically", () => {
  assert.match(accessGuide.limit, /DNS.*shared tunnels/);
});
