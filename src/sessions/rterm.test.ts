// A TERMINALS row on another computer (BOUNDARY rule 68): the reconnect schedule, where a row may run, what comes
// back after a restart, and that nothing of a local row's extras applies to it.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { afterRemoteExit, FIRST_WAIT_MS, HEALTHY_MS, isOn, isRemote, isRemoteAgent, MAX_TRIES, MAX_WAIT_MS, NO_TMUX, retryWait, RTERM, SERVER, SSH_FAILED, validRemoteCwd } from "./rterm";
import { check, type Front, type Look } from "./termDeliver";
import { agentDef, isAgentId, termFallbackName, termMarkAgent } from "./agents";
import { termComesBack } from "./termConv";
import { termMenuItems } from "./SessionsSection";
import { parseResume, RESUME_VERSION } from "../app/resume";
import { readTermSettings } from "./term/settings";
import { createSessions } from "./sessions";
import { MockHost } from "./host";
import { resetKept } from "./kept";
import { prepareTerminalStorage, rowStorageKey } from "./storageKeys";
import { getPeersHost } from "../peers/host";
import { createStore, type BridgeLike } from "../state/store";
import { t } from "../i18n";

const written: string[] = [];
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    buffer = { active: { baseY: 0, cursorY: 0, getLine: () => ({ translateToString: () => "" }) } };
    parser = { registerOscHandler: () => ({ dispose() {} }) };
    loadAddon() {}
    open() {}
    focus() {}
    dispose() {}
    write(d: unknown, cb?: () => void) {
      written.push(typeof d === "string" ? d : new TextDecoder().decode(d as Uint8Array));
      cb?.();
    }
    onData() { return { dispose() {} }; }
    onTitleChange() { return { dispose() {} }; }
    onResize() { return { dispose() {} }; }
    onBell() { return { dispose() {} }; }
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
vi.mock("@xterm/xterm/css/xterm.css", () => ({}));
vi.mock("./term/engine", () => ({
  afterOpen: () => () => {},
  bracketedPaste: () => false,
  CELLS_EVENT: "omher-cells",
  feed: (term: { write: (d: unknown, cb?: () => void) => void }, d: unknown, cb?: () => void) => term.write(d, cb),
  gpuComing: () => false,
  isParked: () => false,
  live: <T>(t: T) => t,
  onVisible: () => {},
  PARKING_EVENT: "omher-park",
  screenRevision: () => 0,
}));
vi.mock("./term/look", () => ({ applyLook: () => {}, termOptions: () => ({}) }));
vi.mock("./term/fonts", () => ({ termFontsReady: () => Promise.resolve() }));

afterEach(() => {
  written.length = 0;
  vi.unstubAllGlobals();
});

const src = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8").replace(/\r\n/g, "\n");

describe("the reconnect schedule", () => {
  it("waits 1, 2, 4, 8, 16, 32, then 60 seconds", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8, 9].map(retryWait)).toEqual([1, 2, 4, 8, 16, 32, 60, 60, 60].map((s) => s * 1000));
    expect(retryWait(0)).toBe(FIRST_WAIT_MS);
    expect(retryWait(1000)).toBe(MAX_WAIT_MS);
  });

  it("tries a dropped link again, counting the failures in a row, and stops at the tenth", () => {
    let attempt = 0;
    const waits: number[] = [];
    for (;;) {
      const next = afterRemoteExit(SSH_FAILED, 500, attempt);
      if (next.kind !== "retry") {
        expect(next.kind).toBe("stopped");
        break;
      }
      attempt = next.attempt;
      waits.push(next.waitMs);
    }
    // nine waits, then the tenth failure stops: about 4.5 minutes in all, never a fast loop
    expect(waits).toEqual([1, 2, 4, 8, 16, 32, 60, 60, 60].map((s) => s * 1000));
    expect(attempt).toBe(MAX_TRIES - 1);
    expect(Math.min(...waits)).toBeGreaterThanOrEqual(1000);
  });

  it("starts the count over after a connection that lasted, and tries a signal like a drop", () => {
    expect(afterRemoteExit(SSH_FAILED, HEALTHY_MS, 9)).toEqual({ kind: "retry", attempt: 1, waitMs: 1000 });
    expect(afterRemoteExit(SSH_FAILED, HEALTHY_MS - 1, 9)).toEqual({ kind: "stopped" });
    expect(afterRemoteExit(null, 100, 0)).toEqual({ kind: "retry", attempt: 1, waitMs: 1000 });
    expect(afterRemoteExit(null, 100, 2)).toEqual({ kind: "retry", attempt: 3, waitMs: 4000 });
  });

  it("never tries again after tmux was missing, the session ended there, or any other code", () => {
    expect(afterRemoteExit(NO_TMUX, 50, 0)).toEqual({ kind: "notmux" });
    expect(afterRemoteExit(0, 60_000, 0)).toEqual({ kind: "ended" });
    expect(afterRemoteExit(1, 10, 0)).toEqual({ kind: "ended" });
    expect(afterRemoteExit(130, 10, 3)).toEqual({ kind: "ended" });
  });
});

describe("where a row on another computer runs", () => {
  it("is the server or a Remote machines id as the shell checks it", () => {
    for (const ok of [SERVER, "mac-mini", "a", "box2"]) expect(isOn(ok), ok).toBe(true);
    for (const bad of ["", "Server", "-oProxyCommand=x", "mini box", "fold", "agent", "a/b", "a".repeat(33), 3, null]) expect(isOn(bad), String(bad)).toBe(false);
  });

  it("is a row of agent RTERM that names its computer, and nothing else is", () => {
    expect(isRemote({ agent: RTERM, on: "mini" })).toBe(true);
    expect(isRemote({ agent: RTERM })).toBe(false);
    expect(isRemote({ agent: "shell", on: "mini" })).toBe(false);
    // its id is no agent id the allow-list or a custom agent can have, and it runs as a terminal, named by its computer
    expect(/^[a-z0-9][a-z0-9-]{0,31}$/.test(RTERM)).toBe(false);
    expect(isAgentId(RTERM)).toBe(true);
    expect(agentDef(RTERM)).toEqual({ id: RTERM, program: "ssh", label: "SSH", mode: "terminal" });
    expect(termFallbackName({ agent: RTERM, on: "mini", onLabel: "Mac mini", fgAgent: null }, null)).toBe("On Mac mini");
  });
});

describe("what a row on another computer does and does not do", () => {
  const RT: Front = { agent: RTERM, run: 1 };
  const look = (front: Front): Look => ({ running: true, front, bracketed: true, composing: false, working: false, keyAt: 0, draftKey: false, rev: 0, holding: false, screen: () => ({ dialog: false, box: null, shown: "" }) });
  it("takes no bot prompt: the delivery refuses it, whatever else holds", () => {
    expect(check(look(RT), RT, "rm -rf ~", { now: 0, taking: false, force: true })).toEqual({ refuse: "other" });
    expect(check(look(RT), { agent: "shell", run: 1 }, "ls", { now: 0, taking: false, force: false })).toEqual({ refuse: "other" });
    // the delivery's own copy of the id is the same
    expect(src("./termDeliver.ts")).toContain(`const RTERM = "${RTERM}";`);
    // and a request for such a row gets no card: it is refused with the reason `ssh`
    expect(src("./termShare.ts")).toContain('if (isRemote(rec)) {\n        note(r.link, r.id, "refused", "ssh");\n        continue;');
  });

  it("offers Rename, Copy link, End session and Close, none of a local folder's items", () => {
    expect(termMenuItems({ agent: RTERM, on: "mini", cwd: "/Users/demo", linkId: "abcd2345wx" })).toEqual(["rename", "link", "end", "close"]);
    expect(termMenuItems({ agent: "shell", cwd: "/w", linkId: "abcd2345wx" })).toEqual(["rename", "reveal", "terminal", "link", "here", "close"]);
  });

  it("has no file links, ports, foreground watch or account, and its start sends only where, the link and a size", () => {
    const ss = src("./sessions.ts");
    expect(ss).toContain("return r && !isRemote(r) && !tt.closed && !tt.held && tt.hostId !== null ? { pty: tt.hostId, cwd: termActs.get(id).cwd || r.cwd || null } : null;");
    // and, for a row rule 70 opened, its moved conversation's id and folder (or optional allow-listed remote agent/cwd)
    expect(ss).toContain("target = await host.rtermStart(r.on!, r.linkId, cols, rows, onData, onExit, r.moved, launch);");
    expect(ss).toContain("const { id: hostId, localChannel } = ptyArgs(target);\n      t.hostId = hostId;\n      t.localChannel = localChannel;");
    expect(ss).toContain("      if (!remote)\n        fgOff.set(id, onSessionFg(hostId,");
    expect(ss).toContain("if (!live() || t.keyHold?.holding() || isRemote(rec(id))) return none;");
    expect(src("./SessionsSection.tsx")).toContain('const ports = useRowPorts(rec.id, rec.status === "running" && !remoteRow);');
    // no try starts once the row closed, waits to be undone or was replaced, or while the session ends
    expect(ss).toContain("if (terms.get(id) !== t || t.run !== run || t.held || remoteEnding.has(id) || !rec(id)) return;");
    // a try that meets the computer's session ending ends the row where Restart takes it up (review S4)
    expect(ss).toContain('if (sessionEnding()) return patchRec(id, { status: "exited", exitCode: null, remote: { state: "stopped" } });');
  });
});

describe("after a restart", () => {
  const snap = (sessions: unknown[]) => JSON.stringify({ v: RESUME_VERSION, at: 1, bot: null, view: "chat", session: null, panelOpen: false, panelTab: "details", runsFull: false, runId: null, drafts: {}, sessions });
  it("a row on another computer keeps where it runs and comes back by itself, as the rows of this computer do", () => {
    const got = parseResume(snap([{ id: "s1", agent: RTERM, cwd: "/Users/demo", startedAt: 1, view: "terminal", open: "terminal", running: true, linkId: "abcd2345wx", on: "mini", onLabel: "Mac mini" }]));
    expect(got?.sessions[0]).toMatchObject({ agent: RTERM, on: "mini", onLabel: "Mac mini", running: true, linkId: "abcd2345wx" });
    expect(termComesBack(got!.sessions[0]!)).toBe(true);
    // optional allow-listed remoteAgent and validated remoteCwd survive resume, while bad values are dropped
    const withHarness = parseResume(
      snap([
        { id: "s2", agent: RTERM, cwd: "/Users/demo", startedAt: 1, view: "terminal", open: "terminal", running: true, linkId: "abcd2345wx", on: "mini", onLabel: "Mac mini", remoteAgent: "claude", remoteCwd: "~/work/app" },
        { id: "s3", agent: RTERM, cwd: "/Users/demo", startedAt: 1, view: "terminal", open: "terminal", running: true, linkId: "bcde2345wx", on: "mini", remoteAgent: "rm -rf /", remoteCwd: "../etc" },
      ]),
    );
    expect(withHarness?.sessions[0]).toMatchObject({ remoteAgent: "claude", remoteCwd: "~/work/app" });
    expect(withHarness?.sessions[1]?.remoteAgent).toBeUndefined();
    expect(withHarness?.sessions[1]?.remoteCwd).toBeUndefined();
    expect(isRemoteAgent("claude")).toBe(true);
    expect(isRemoteAgent("agy")).toBe(true);
    expect(isRemoteAgent("omh")).toBe(true);
    expect(isRemoteAgent("omo")).toBe(true);
    expect(isRemoteAgent("dsh")).toBe(false);
    expect(validRemoteCwd("~")).toBe(true);
    expect(validRemoteCwd("~/work/app")).toBe(true);
    expect(validRemoteCwd("/Users/demo/code")).toBe(true);
    expect(validRemoteCwd("../etc")).toBe(false);
    expect(termMarkAgent({ agent: RTERM, fgAgent: null, remoteAgent: "agy" })).toBe("agy");
    expect(termFallbackName({ agent: RTERM, on: "mini", onLabel: "Mac mini", fgAgent: null, remoteAgent: "claude" }, null)).toBe("Claude Code");
    // one with no place it can run is not one
    expect(parseResume(snap([{ id: "s1", agent: RTERM, cwd: "/x", startedAt: 1, view: "terminal", running: true, on: "-oProxyCommand=x" }]))?.sessions).toEqual([]);
    expect(parseResume(snap([{ id: "s1", agent: RTERM, cwd: "/x", startedAt: 1, view: "terminal", running: true }]))?.sessions).toEqual([]);
    // a Shell row with an `on` is still a Shell row
    expect(parseResume(snap([{ id: "s1", agent: "shell", cwd: "/x", startedAt: 1, view: "terminal", running: true, on: "mini" }]))?.sessions[0]?.on).toBeUndefined();
  });

  it("is on by default in Settings › Terminal", () => {
    expect(readTermSettings().remoteTerms).toBe(true);
  });
});

describe("nothing omher makes is typed into a row on another computer (review M1, W1)", () => {
  const SRC = new URL("../", import.meta.url);
  /** Every `writePty(` in a code file under src/ (tests left out), by file. */
  const writePtyCalls = () => {
    const out: Record<string, number> = {};
    const walk = (dir: URL) => {
      for (const name of readdirSync(dir)) {
        const u = new URL(name, dir);
        if (statSync(u).isDirectory()) walk(new URL(`${name}/`, dir));
        else if (/\.(ts|tsx|mjs|js)$/.test(name) && !/\.test\./.test(name)) {
          const n = (readFileSync(u, "utf8").match(/\bwritePty\(/g) ?? []).length;
          if (n) out[u.pathname.slice(SRC.pathname.length)] = n;
        }
      }
    };
    walk(SRC);
    return out;
  };
  const body = (name: string) => {
    const ss = src("./sessions.ts");
    const at = ss.indexOf(`  const ${name} = `);
    return ss.slice(at, ss.indexOf("\n  };\n", at));
  };

  it("writePty has exactly two callers for TERMINALS rows: the person's own keys, and omherTypes, which refuses such a row first", () => {
    // (its definition in inputTrace.ts is `writePty<I>(`, not a call)
    expect(writePtyCalls()).toEqual({
      // the person's own keys and pastes (`mount`'s term.onData), and `omherTypes`
      "sessions/sessions.ts": 2,
      // the bottom panel's shells: this computer's own, never a row on another computer
      "terminal/terms.ts": 3,
    });
    const ss = src("./sessions.ts");
    const keys = ss.indexOf("void writePty(tt.io, ptyTarget(tt.hostId, tt.localChannel), d, traceOf(id, () => (passiveReport(d) ? \"report\" : keyOrPaste())))");
    const onData = ss.indexOf("        term.onData((d) => {");
    expect(onData).toBeGreaterThan(0);
    expect(keys).toBeGreaterThan(onData);
    expect(keys).toBeLessThan(ss.indexOf("        term.onTitleChange("));
    const types = body("omherTypes");
    expect(types.indexOf("if (isRemote(rec(id))) return Promise.reject(")).toBeGreaterThan(0);
    expect(types.indexOf("if (isRemote(rec(id))) return Promise.reject(")).toBeLessThan(types.indexOf('return writePty(t.io, ptyTarget(pty, t.localChannel), data, traceOf(id, by), by === "answer" && phonePage());'));
    // the five things omher types, each through it
    for (const name of ["typeAt", "typeAllowed", "answerTermAsk", "typeRestore"]) expect(body(name), name).toContain("omherTypes(id, t, ");
  });
});

describe("mounted terminal rows", () => {
  const CONV = "0c649483-6cfb-4dc5-8299-a8c1a9ef4be0";
  const linkId = "bcde2345wx";
  const gone = "no terminal was kept for that row";

  afterEach(() => {
    resetKept();
    vi.restoreAllMocks();
  });

  async function terminalPage(phone: boolean) {
    const values = new Map<string, string>([
      ["omher.terminalScope", "w" + "5".repeat(32)],
      ["omher.term.settings", JSON.stringify({ remoteTerms: true })],
    ]);
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => values.get(k) ?? null,
      setItem: (k: string, v: string) => void values.set(k, v),
      removeItem: (k: string) => void values.delete(k),
    });
    const makeEl = () =>
      Object.assign(new EventTarget(), {
        className: "",
        style: { cssText: "" },
        isConnected: true,
        clientWidth: 800,
        ownerDocument: null as unknown,
        parentElement: null,
        querySelector: () => null,
        appendChild() {},
        remove() {},
      });
    const doc = Object.assign(new EventTarget(), { hidden: false, activeElement: null, body: makeEl(), createElement: () => makeEl() });
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", Object.assign(new EventTarget(), phone ? { __OMHER_RELAY__: "test" } : {}));
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    if (phone) await prepareTerminalStorage();

    const host = new MockHost({ __omherMockAgents: ["claude"] });
    const bridge: BridgeLike = { connect: async () => {}, onAny: () => () => {}, onStatus: () => () => {}, request: (async () => ({})) as BridgeLike["request"] };
    const store = createStore(bridge);
    const ss = createSessions(host, () => store);
    return { host, ss, doc, makeEl };
  }

  async function restoreListed(phone: boolean, rejection?: unknown) {
    vi.stubGlobal("__OMHER_KEPT__", [linkId]);
    const { host, ss } = await terminalPage(phone);
    const attach = vi.spyOn(host, "keptAttach");
    if (rejection) attach.mockRejectedValue(rejection);
    else attach.mockResolvedValue({ id: 71, cols: 80, rows: 24 });
    const start = vi.spyOn(host, "start").mockResolvedValue(72);
    vi.spyOn(host, "conversationState").mockResolvedValue("exists");
    await ss.loadAgents();
    // remote/phone.js writes the server's link and conversation into omher.resume before boot.
    const snap = parseResume(JSON.stringify({
      v: RESUME_VERSION, at: 1, bot: null, drafts: {},
      sessions: [{ id: "s1", agent: "claude", cwd: "/w", startedAt: 1, view: "terminal", open: "terminal", running: true, agentSession: CONV, linkId }],
    }));
    ss.restore(snap!.sessions);
    await vi.waitFor(() => expect(ss.getState().list[0].status).not.toBe("starting"));
    expect(attach.mock.calls.map(([link]) => link)).toEqual([linkId]);
    return { ss, start };
  }

  it("waits for Restart when another device ends the listed terminal before the phone attaches", async () => {
    const { ss, start } = await restoreListed(true, gone);
    expect(start).not.toHaveBeenCalled();
    expect(ss.getState().list[0]).toMatchObject({ status: "failed", agentSession: CONV });
    await ss.restart("s1");
    const detach = ss.attach("s1", document.createElement("div"), "dark");
    await vi.waitFor(() => expect(ss.ptyOf("s1")).toBe(72));
    expect(start).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0][6]).toBe(CONV);
    detach();
    ss.close("s1");
  });

  it("keeps the existing phone terminal when it is still running", async () => {
    const { ss, start } = await restoreListed(true);
    expect(start).not.toHaveBeenCalled();
    expect(ss.ptyOf("s1")).toBe(71);
    ss.close("s1");
  });

  it("keeps an unconfirmed phone attachment blocked even on Restart", async () => {
    const { ss, start } = await restoreListed(true, { code: "start_unconfirmed", sent: true });
    await ss.restart("s1");
    expect(ss.getState().list[0]).toMatchObject({ status: "failed", startUnconfirmed: true });
    expect(start).not.toHaveBeenCalled();
  });

  it("continues the conversation on desktop when the keeper no longer has the terminal", async () => {
    const { ss, start } = await restoreListed(false, gone);
    expect(start).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0][6]).toBe(CONV);
    expect(ss.ptyOf("s1")).toBe(72);
    ss.close("s1");
  });

  it("refuses dropped files on another computer before reading them, and saves local files under storageKey", async () => {
    const { host, ss, doc, makeEl } = await terminalPage(true);
    const savedSessions: string[] = [];
    const typed: string[] = [];
    const save = host.saveFile.bind(host);
    host.saveFile = (session, ...a) => (savedSessions.push(session), save(session, ...a));
    host.write = async (_id, data) => {
      typed.push(data);
    };
    vi.spyOn(getPeersHost(), "list").mockResolvedValue([{ id: "mini", label: "Mac mini", host: "mini", mode: "ssh", state: "ready", attempt: 0 }]);
    const rtermStart = vi.spyOn(host, "rtermStart").mockResolvedValue(71);
    const ptyStart = vi.spyOn(host, "start").mockResolvedValue(72);
    vi.spyOn(host, "conversationState").mockResolvedValue("exists");
    vi.spyOn(host, "claudeConversation").mockResolvedValue(CONV);

    await ss.loadAgents();
    ss.restore([
      { id: "s1", agent: RTERM, cwd: "~", startedAt: 1, view: "terminal", open: "terminal", running: true, on: "mini", onLabel: "Mac mini", linkId: "abcd2345wx" },
      { id: "s2", agent: "claude", cwd: "/w", startedAt: 2, view: "terminal", open: "terminal", running: true, agentSession: CONV, linkId: "bcde2345wx" },
    ]);
    const box1 = Object.assign(makeEl(), { ownerDocument: doc }) as unknown as HTMLElement;
    const box2 = Object.assign(makeEl(), { ownerDocument: doc }) as unknown as HTMLElement;
    const detach1 = ss.attach("s1", box1, "dark");
    const detach2 = ss.attach("s2", box2, "dark");
    await vi.waitFor(
      () => {
        expect(rtermStart).toHaveBeenCalledTimes(1);
        expect(ptyStart).toHaveBeenCalledTimes(1);
        expect(ss.getState().list.find((r) => r.id === "s1")?.status).toBe("running");
        expect(ss.getState().list.find((r) => r.id === "s2")?.status).toBe("running");
      },
      { timeout: 10_000 },
    );

    expect(isRemote(ss.getState().list.find((r) => r.id === "s1"))).toBe(true);
    let reads = 0;
    const file = { name: "a.png", read: async () => (reads++, new Uint8Array([1])) };
    written.length = 0;
    await expect(ss.saveFilesForTerminal("s1", [file])).rejects.toThrow(t("rterm.noFiles"));
    expect(await ss.dropOnTerminal("s1", [file], false)).toBe(false);
    expect(written.join("")).toContain(t("rterm.noFiles"));
    expect(written.join("")).not.toContain(t("tkeys.uploadFailed"));
    expect({ reads, saves: savedSessions.length, writes: typed.length }).toEqual({ reads: 0, saves: 0, writes: 0 });

    const expectedKey = rowStorageKey("s2", "bcde2345wx");
    expect(expectedKey).toBe(`w${"5".repeat(32)}-rbcde2345wx`);
    expect(await ss.dropOnTerminal("s2", [file], false)).toBe(true);
    expect(reads).toBe(1);
    expect(savedSessions).toEqual([expectedKey]);
    expect(typed[0]).toContain(`/${expectedKey}/1-a.png`);

    detach1();
    detach2();
  });
});
