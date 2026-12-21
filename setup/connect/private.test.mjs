import assert from "node:assert/strict";
import test from "node:test";
import { checkPrivate } from "./private.mjs";

const target = { owner: "u1", port: 8797, privateOrigin: "https://pc.group.ts.net.example" };
const device = {
  sharing: "tailnet-only", policy: "owner-device-only", nameDisclosureAccepted: true,
  pcApp: "connected", phoneApp: "connected", pcOwner: "u1", phoneOwner: "u1", deviceApproved: true,
  privatePort: 8798, upstream: "http://127.0.0.1:8798", directLocal: "denied",
  identitySource: "server-verified-user", sharedUser: "denied", taggedDevice: "denied",
  clientIdentity: "ignored", refusalParity: true, independentReview: "approved",
};

test("a reviewed, isolated device pair satisfies the simulation checklist", () => {
  assert.equal(checkPrivate(target, device), null);
});

for (const [field, value, reason] of [
  ["sharing", "public", "private-scope"],
  ["policy", "all-members", "private-scope"],
  ["nameDisclosureAccepted", false, "private-scope"],
  ["pcApp", "offline", "device-unconfirmed"],
  ["phoneApp", "installed", "device-unconfirmed"],
  ["pcOwner", "u2", "device-unconfirmed"],
  ["phoneOwner", "u2", "device-unconfirmed"],
  ["deviceApproved", undefined, "device-unconfirmed"],
  ["upstream", "http://0.0.0.0:8798", "entrance-unconfirmed"],
  ["directLocal", "allowed", "entrance-unconfirmed"],
  ["identitySource", "login-header", "identity-unconfirmed"],
  ["sharedUser", "allowed", "identity-unconfirmed"],
  ["taggedDevice", "unknown", "identity-unconfirmed"],
  ["clientIdentity", "trusted", "identity-unconfirmed"],
  ["refusalParity", false, "review-required"],
  ["independentReview", "pending", "review-required"],
]) {
  test(`private setup refuses ${field} = ${value}`, () => {
    assert.equal(checkPrivate(target, { ...device, [field]: value }), reason);
  });
}

test("the private entrance cannot replace the existing Access listener", () => {
  assert.equal(checkPrivate({ ...target, port: device.privatePort }, device), "entrance-unconfirmed");
});

test("an unrelated domain cannot stand in for the simulated device name", () => {
  assert.equal(checkPrivate({ ...target, privateOrigin: "https://pc.example" }, device), "private-scope");
});
