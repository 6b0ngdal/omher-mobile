// Synthetic observations for the handoff tests and first-run simulations only.
export function accessFixture(origin, upstream) {
  const hostname = new URL(origin).hostname;
  const id = "11111111-1111-4111-8111-111111111111";
  return {
    dns: { hostname, recordType: "CNAME", target: `${id}.cfargotunnel.com`, proxied: true },
    tunnel: { id, status: "healthy", connectors: 1, ingress: [{ hostname, service: upstream }] },
    probe: {
      unauthenticatedStatus: 302, authenticatedStatus: 200, redirected: false,
      finalOrigin: origin, appVerified: true,
    },
  };
}
