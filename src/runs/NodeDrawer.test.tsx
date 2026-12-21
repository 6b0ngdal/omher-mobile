import { afterEach, describe, expect, it, vi } from "vitest";
import { setLang } from "../i18n";
import type { RunNode } from "../lib/runs";
import { fillChat, statusLine, whoLine } from "./nodeStory";

const node = (p: Partial<RunNode> = {}): RunNode => ({
  id: "n1",
  label: "Build API",
  deps: [],
  layer: 0,
  state: "done",
  attempts: [{ n: 1, outcome: "accepted" }],
  ...p,
});

afterEach(() => setLang("en"));

describe("nodeStory helpers", () => {
  it("formats statusLine in natural language for done, running, failed+repaired, and waiting", () => {
    const now = 1000;
    expect(statusLine(node({ ended: 460 }), [], [], now)).toContain("9m");
    expect(statusLine(node({ state: "running", started: 700 }), [], [], now)).toContain("5m");
    const failed = node({ id: "bad", state: "failed" });
    const repair = node({ id: "fix", repairOf: "bad", state: "done" });
    expect(statusLine(failed, [], [failed, repair], now)).toContain("repair");
    const parent = node({ id: "p1", state: "running" });
    expect(statusLine(node({ state: "waiting", attempts: [] }), [parent], [parent], now)).toContain("1");
  });

  it("formats whoLine with CLI and model details", () => {
    const line = whoLine(node({ executor: "codex", model: "gpt-6.1", effort: "high" }), { kind: "dag" });
    expect(line).toContain("Codex");
    expect(line).toContain("GPT-6.1");
  });

  it("fillChat prefills text, unmaximises panel, and closes panel on narrow viewports", () => {
    const prefill = vi.fn();
    const togglePanel = vi.fn();
    const setPanelMax = vi.fn();
    fillChat({ ui: { panelMax: true }, actions: { prefill, togglePanel, setPanelMax } }, "retry please", true);
    expect(setPanelMax).toHaveBeenCalledWith(false);
    expect(prefill).toHaveBeenCalledWith("retry please");
    expect(togglePanel).toHaveBeenCalledWith(false);
  });
});
