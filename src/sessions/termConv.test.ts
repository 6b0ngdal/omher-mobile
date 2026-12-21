import { describe, expect, it } from "vitest";
import { clearDrafts, getDraft, releaseTerminalDrafts, setDraft } from "../app/drafts";
import type { SessionRec } from "./agents";
import { bindTermDraft, termDraftKey, convChatRef, GIVES_ID, learns, TERM_CONTINUES, termStart, TRACKS_ID, tracksId } from "./termConv";

const ID = "0e2c5a8e-6c1b-4f7e-9a3d-2b1c4d5e6f70";
const NEW = "11111111-2222-4333-8444-555555555555";
const make = () => NEW;

describe("termStart", () => {
  it("a new terminal gets an id omher made only where the CLI takes one", () => {
    for (const agent of ["claude", "gemini", "qwen", "grok", "copilot", "pi"]) expect(termStart({ agent }, make), agent).toEqual({ again: false, sessionId: NEW });
    for (const agent of ["codex", "agy", "omo", "omp", "opencode", "kimi", "cline", "omh", "shell"]) expect(termStart({ agent }, make), agent).toEqual({ again: false });
  });

  it("a kept id continues by each agent's own way", () => {
    for (const agent of ["claude", "codex", "agy"]) expect(termStart({ agent, agentSession: ID }, make), agent).toEqual({ again: true, resume: ID });
    for (const agent of ["gemini", "qwen", "grok"]) expect(termStart({ agent, agentSession: ID, used: true }, make), agent).toEqual({ again: true, resume: ID });
    // Copilot CLI and pi open the conversation by the same --session-id
    for (const agent of ["copilot", "pi"]) expect(termStart({ agent, agentSession: ID }, make), agent).toEqual({ again: true, sessionId: ID });
  });

  it("a Gemini CLI, Qwen Code or Grok conversation nobody used starts as a new one; a titled one continues", () => {
    for (const agent of ["gemini", "qwen", "grok"]) {
      expect(termStart({ agent, agentSession: ID }, make), agent).toEqual({ again: false, sessionId: NEW });
      expect(termStart({ agent, agentSession: ID, agentTitle: "fix the build" }, make), agent).toEqual({ again: true, resume: ID });
    }
  });

  it("an agent that cannot continue ignores a kept id (an older omher's row) and starts fresh", () => {
    for (const agent of ["opencode", "kimi", "cline", "omp", "omo"]) expect(termStart({ agent, agentSession: ID, used: true }, make), agent).toEqual({ again: false });
  });

  it("the lists agree", () => {
    expect([...TERM_CONTINUES].sort()).toEqual([...GIVES_ID, "codex", "agy"].sort());
    expect(["codex", "agy"].every(learns)).toBe(true);
    expect(["claude", "gemini", "opencode"].some(learns)).toBe(false);
    expect([...TRACKS_ID].sort()).toEqual(["agy", "claude", "codex", "omo"]);
    expect(["claude", "codex", "agy", "omo"].every(tracksId)).toBe(true);
    expect(["gemini", "opencode", "omh", "shell"].some(tracksId)).toBe(false);
  });

  it("enables TermChat immediately for agy, omo, codex and other coding agents even before the first UUID is created", () => {
    for (const agent of ["agy", "omo", "codex", "opencode", "gemini"] as const) {
      expect(convChatRef({ agent, cwd: "/root/work/app" })).toEqual({ agent, ref: `${agent}:pending`, pending: true });
    }
    expect(convChatRef({ agent: "agy", cwd: "/root/work/app", agentSession: ID })).toEqual({ agent: "agy", ref: `agy:${ID}` });
    expect(convChatRef({ agent: "shell", cwd: "/root/work/app" })).toBeNull();
  });
});

describe("draft ownership", () => {
  const start = () => bindTermDraft({
    id: "s1", agent: "agy", cwd: "/example", status: "running", startedAt: 1, view: "terminal",
  }, true);
  const withFile = (r: SessionRec, agentSession?: string) => bindTermDraft({ ...r, agentSession });

  it("only the first file can inherit the unnamed draft and file changes create a fresh binding", () => {
    const waiting = start();
    const a = withFile(waiting, ID);
    const b = withFile(a, NEW);
    const back = withFile(b, ID);
    const empty = withFile(b);
    expect(termDraftKey(a)).toBe(termDraftKey(waiting));
    expect(termDraftKey(b)).not.toBe(termDraftKey(a));
    expect(termDraftKey(back)).toBe(termDraftKey(a));
    expect(a.termDraft).not.toBe(back.termDraft);
    expect(bindTermDraft(back).termDraft).toBe(back.termDraft);
    expect(termDraftKey(empty)).not.toBe(termDraftKey(a));
    expect(termDraftKey(withFile(empty, NEW))).toBe(termDraftKey(b));
    expect(termDraftKey(b)).not.toContain(NEW);
  });

  it("isolates restarted programs, accounts and agents even with identical file IDs", () => {
    const a = withFile(start(), ID);
    const again = bindTermDraft(a, true);
    const other = bindTermDraft({ ...a, account: "other" });
    const moved = bindTermDraft({ ...other, agent: "codex" });
    const fresh = bindTermDraft({ ...a, agentSession: undefined }, true);
    expect(new Set([a, again, other, moved].map(termDraftKey)).size).toBe(4);
    expect(termDraftKey(fresh)).not.toBe(termDraftKey(a));
    expect(termDraftKey(withFile(fresh, NEW))).toBe(termDraftKey(fresh));
    expect(termDraftKey(other)).not.toContain("other");
  });

  it("releasing an old run keeps every conversation of the replacement, including edits made during startup", ({ onTestFinished }) => {
    onTestFinished(clearDrafts);
    const old = withFile(start(), ID);
    const next = bindTermDraft(old, true);
    const other = withFile(next, NEW);
    setDraft(termDraftKey(old), "old");
    setDraft(termDraftKey(next), "new");
    setDraft(termDraftKey(other), "other");
    releaseTerminalDrafts(next.id, next.termDraft!.run);
    expect(getDraft(termDraftKey(old))).toBe("");
    expect(getDraft(termDraftKey(withFile(other, ID)))).toBe("new");
    expect(getDraft(termDraftKey(other))).toBe("other");
  });
});
