import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "./cases/connect.mjs";

const { test } = await (process.env.VITEST ? import("vitest") : import("node:test"));

test("the connection case refuses live execution before touching a device or clock", async () => {
  const result = await run({ mode: "live", now: () => assert.fail("live clock used") });
  assert.deepEqual(result, { status: "unverified", checks: 1 });
});

async function checkPair(ports) {
  const root = fileURLToPath(new URL("../../.omo/", import.meta.url));
  const scratch = fs.mkdtempSync(join(root, "connect-test-"));
  try {
    return await run({ scratch, ports, mode: "fixture", now: () => 1_798_000_000_000 });
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

test("both virtual phones must pass before reporting fixture coverage", async () => {
  assert.deepEqual(await checkPair([30101, 30102]), { status: "pass", checks: 39 });
});

test("an overlapping simulated entrance fails the case rather than silently dropping a route", async () => {
  await assert.rejects(checkPair([30101, 30101]), error =>
    error instanceof assert.AssertionError && error.actual?.reason === "entrance-unconfirmed");
});
