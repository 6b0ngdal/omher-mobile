import { describe, expect, it } from "vitest";
import { attachDelegations, countsOf, fromDag, isRepaired, type DagRecord } from "../lib/runs";
import { moodOf, sceneNodes, settledOf } from "./blobScene";
import { statusOf } from "./boxView";

function plan(current: string, extra: string[] = []) {
  const task = (id: string, outcome: string) => ({ id, attempts: [{ outcome }] });
  const record: DagRecord = {
    run: "x", session_id: "s",
    nodes: [task("target", "failed"), task("old", "failed"), task("new", current)],
    repairs: { target: [["old"], ["new", ...extra]] },
  };
  return fromDag(record, "bot");
}

describe("repeated repairs", () => {
  it("keeps the superseded attempt in history without showing an open failure", () => {
    const run = plan("accepted");
    expect(run.state).toBe("done");
    expect(run.nodes[1].state).toBe("failed");
    expect(countsOf(run)).toEqual({ nodes: 3, done: 1, repaired: 1, failed: 0, running: 0, superseded: 1 });
    expect(isRepaired(run.nodes[0], run.nodes)).toBe(true);
    expect(isRepaired(run.nodes[1], run.nodes)).toBe(false);
    expect(statusOf(run.nodes[0], run).tone).toBe("repaired");
    expect(statusOf(run.nodes[1], run).tone).toBe("off");
    expect(settledOf(sceneNodes(run.nodes))).toBe("done");
    expect(moodOf(sceneNodes(run.nodes))).toBe("rest");
  });

  it("cannot use an older repair or an incomplete latest group to declare success", () => {
    for (const run of [plan("open"), plan("failed"), plan("accepted", ["missing"])]) {
      expect(isRepaired(run.nodes[0], run.nodes)).toBe(false);
      expect(run.state).not.toBe("done");
      expect(settledOf(sceneNodes(run.nodes))).not.toBe("done");
    }
  });
});

describe("delegation ownership", () => {
  function join(starts: number[], times: number[], owner = "s") {
    const attempts = starts.map(s => ({ handed_out_at: s, settled_at: s + 6 }));
    const run = fromDag({ run: "x", session_id: "s", nodes: [{ id: "n", attempts }] }, "bot");
    return attachDelegations(run, times.map((started, i) => ({
      id: "d" + i, parent_session_id: owner, started,
      tasks: [{ index: i, goal: "", status: "running", model: String(i), dag: { run: "x", node: "n" } }],
    }))).nodes[0];
  }

  it("uses only a unique task in the expected attempt and session", () => {
    const node = join([10, 30], [31]);
    expect(node.attempts[0].model).toBeUndefined();
    expect(node.attempts[1].model).toBe("0");
    expect(node.model).toBe("0");
    expect(join([10], [10], "other").model).toBeUndefined();
    expect(join([10], [10, 10]).model).toBeUndefined();
    expect(join([10, 10], [10]).model).toBeUndefined();
    expect(join([10], [200]).model).toBeUndefined();
    expect(join([10, 30], [10]).model).toBeUndefined();
  });

  it("rejects duplicated graph keys", () => {
    expect(() => fromDag({ run: "x", session_id: "s", nodes: [{ id: "n" }, { id: "n" }] }, "bot")).toThrow();
  });
});
