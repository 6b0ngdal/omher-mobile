import { describe, expect, it, vi } from "vitest";
import type { OpParams, PrDetail } from "../lib/protocol";
import { reviewedTarget, sameTarget, submitMerge } from "./prMerge";

const pr: PrDetail = {
  repo: "acme/demo", number: 12, state: "OPEN", title: "Test", body: "",
  url: "https://github.com/acme/demo/pull/12", isDraft: false, mergeable: "MERGEABLE",
  baseRefName: "main", headRefName: "feature", baseRefOid: "c".repeat(40), headRefOid: "a".repeat(40),
  reviews: [], statusCheckRollup: [], reviewDecision: "",
};
const target = { repo: "acme/demo", number: 12, base_ref: "main", base_sha: "c".repeat(40), head_sha: "a".repeat(40) };

describe("PR merge destination", () => {
  it("only accepts a matching GitHub.com URL and both full revisions", () => {
    expect(reviewedTarget(pr)).toEqual(target);
    for (const patch of [
      { repo: "another/demo" }, { number: 13 }, { url: "https://other.example.com/acme/demo/pull/12" },
      { repo: "-bad/demo", url: "https://github.com/-bad/demo/pull/12" },
      { baseRefName: "main\nrelease" }, { headRefName: "" }, { headRefName: "name".repeat(64) },
      { baseRefOid: "" }, { headRefOid: "a".repeat(7) }, { state: "MISSING" }, { baseRefName: "" },
    ]) expect(reviewedTarget({ ...pr, ...patch })).toBeNull();
  });

  it("separates every change in destination from the reviewed snapshot", () => {
    expect(sameTarget(target, { ...target })).toBe(true);
    expect(sameTarget(target, undefined)).toBe(false);
    for (const patch of [
      { repo: "another/demo" }, { number: 13 }, { base_ref: "release" },
      { base_sha: "d".repeat(40) }, { head_sha: "b".repeat(40) },
    ]) expect(sameTarget(target, { ...target, ...patch })).toBe(false);
  });

  it("does not reissue an unconfirmed request after a disconnect or a duplicate tap", async () => {
    const send = vi.fn(async () => { throw { code: "disconnected" }; });
    const req: OpParams<"panel.pr_merge"> = { bot: "example", ...target, method: "merge", confirm: true };
    await Promise.all([submitMerge("scope", req, send), submitMerge("scope", req, send)]);
    await submitMerge("scope", req, send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(req);
  });

  it("shares the in-flight lock for one PR opened in two different workspaces", async () => {
    const send = vi.fn(async () => { throw { code: "timeout" }; });
    const first = { bot: "one", ...target, method: "merge", confirm: true } satisfies OpParams<"panel.pr_merge">;
    const second = { cwd: "/tmp/example", ...target, method: "rebase", confirm: true } satisfies OpParams<"panel.pr_merge">;
    await Promise.all([submitMerge("one", first, send), submitMerge("two", second, send)]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(first);
  });
});
