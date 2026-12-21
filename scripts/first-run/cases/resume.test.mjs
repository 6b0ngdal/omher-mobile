import { expect, test } from "vitest";
import { greetingTarget } from "../../../src/home/firstReply.ts";
import { run } from "./resume.mjs";

test("a same-named bot on another peer cannot inherit a greeting", () => {
  const first = { name: "one" };
  const second = { name: "two" };
  expect(greetingTarget([first, second], "one")).toBe(first);
  expect(greetingTarget([second, first], "one")).toBe(first);
  expect(greetingTarget([first], "one")).toBe(first);
  expect(greetingTarget([second, { ...first, host: { peer: "B" } }], "one")).toBeUndefined();
  expect(greetingTarget([second], "one")).toBeUndefined();
  expect(greetingTarget([], "one")).toBeUndefined();
});

test("fixture interruptions and terminal guards cannot certify a live device", async () => {
  expect((await run({ mode: "fixture" })).status).toBe("pass");
  expect((await run({ mode: "live" })).status).toBe("unverified");
});
