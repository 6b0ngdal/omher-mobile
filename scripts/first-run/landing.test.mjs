import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { closed, run, validSample } from "./cases/landing.mjs";
import { address, page, request } from "./landing.mjs";
import { copy } from "./landing-client.mjs";

const { test } = await (process.env.VITEST ? import("vitest") : import("node:test"));
const root = fileURLToPath(new URL("../../", import.meta.url));

test("the English start page links to packaged help and keeps setup closed", async () => {
  const html = page(root);
  assert.match(html, /<html lang="en">/);
  assert.match(html, /href="README.md"/);
  assert.match(html, /href="..\/host-support.md"/);
  assert.match(html, /Send a first hello/);
  assert.equal(closed(html), true);
  assert.equal((await run({ root, mode: "fixture" })).status, "pass");
});

test("a missing or blocked clipboard still offers exactly one selection", async () => {
  for (const api of [undefined, { writeText() { throw new Error("blocked"); } }]) {
    let attempts = 0;
    assert.equal(await copy(request("en"), api, () => attempts++), "manual");
    assert.equal(attempts, 1);
  }
});

test("never report success before the clipboard confirms", async () => {
  const pending = Promise.withResolvers();
  const result = copy(request("en"), { writeText: () => pending.promise }, () => {});
  assert.equal(await Promise.race([result, "waiting"]), "waiting");
  pending.reject(new Error("permission revoked"));
  assert.equal(await result, "manual");
});

test("reject omitted, substituted and repeated addresses or extra instructions", () => {
  assert.throws(() => request("ko"), RangeError);
  assert.throws(() => page(root, "ko"), RangeError);
  const text = request("en");
  for (const replacement of ["", address + "/path", address + " " + address, address.replace("https", "http")]) {
    assert.equal(validSample(text.replace(address, replacement)), false);
  }
  assert.equal(validSample(`${text} Install.`), false);
  assert.equal(validSample(`${text}\n`), false);
});

test("public rendering stays closed across variants and adjacent practice calls", async () => {
  for (const lang of ["en"]) {
    for (const readme of [true, false]) {
      const original = page(root, lang, { readme });
      const practice = page(root, lang, { readme, rehearsal: true });
      assert.notEqual(page(root, lang, { readme, rehearsal: true, variant: true }), practice);
      assert.equal(closed(practice), false);
      assert.equal(closed(original + request(lang)), false);
      assert.equal(page(root, lang, { readme, variant: true }), original);
    }
  }
  assert.equal((await run({ root, mode: "live" })).status, "unverified");
});
