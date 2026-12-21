import { describe, expect, it, vi } from "vitest";
import { t } from "../i18n";
import { appendLine, classifyInstallFailure, createStatusPoll, gateMode, latestStep, lineTone, pollMs, setupCopy, type BridgeState, type GateMode } from "./BridgeGate";

describe("first-run installation and SSH endpoints", () => {
  it.each([[false, false], [true, false], [false, true]] as const)("keeps desktop copy for narrow=%s relay=%s", (narrow, relay) => {
    expect(setupCopy(narrow, relay)).toEqual({
      note: "gate.step1Text", server: "gate.useServer", back: "remote.choiceInstall",
      head: "remote.head", text: "remote.text", writes: "remote.writes",
    });
  });

  it.each([
    ["en", "on the Bongdal Pocket server", "from the Bongdal Pocket server", "another server"],
    ["ko", "Bongdal Pocket 서버에", "Bongdal Pocket 서버에서", "다른 서버"],
    ["ja", "Bongdal Pocket サーバーに", "Bongdal Pocket サーバーから", "別のサーバー"],
    ["zh", "在 Bongdal Pocket 服务器上", "从 Bongdal Pocket 服务器", "另一台服务器"],
  ] as const)("names both servers on narrow relay pages in %s", (lang, target, source, other) => {
    const copy = setupCopy(true, true);
    for (const key of [copy.note, copy.back]) expect(t(key, undefined, lang)).toContain(target);
    expect(t(copy.note, undefined, lang)).toContain("oh-my-hermes");
    for (const key of [copy.server, copy.head, copy.text]) expect(t(key, undefined, lang)).toContain(other);
    expect(t(copy.text, undefined, lang)).toContain(source);
    expect(t(copy.text, undefined, lang)).toContain("SSH");
    expect(t(copy.writes, undefined, lang)).toContain("Bongdal Pocket");
  });
});

describe("phone gate status checks", () => {
  function gate() {
    let status: BridgeState | null = null;
    const read = vi.fn<() => Promise<BridgeState>>().mockRejectedValue("no host");
    const checks = createStatusPoll(read, (apply) => {
      status = apply(status);
    });
    return { ...checks, read, current: () => status };
  }

  it("keeps the same disconnected result until a late host answers and ignores a refusal after ready", async () => {
    const g = gate();
    await g.poll();
    const first = g.current();
    await g.poll();
    expect(g.current()).toBe(first);
    expect(first).toMatchObject({ state: "failed", connection: "host" });
    g.read.mockResolvedValueOnce({ state: "ready" });
    await g.poll();
    await g.poll();
    expect(g.current()).toEqual({ state: "ready" });
  });

  it("rechecks status immediately and discards a pre-click answer even before the new check settles", async () => {
    const g = gate();
    await g.poll();
    let finish!: (s: BridgeState) => void;
    const answer = new Promise<BridgeState>((resolve) => {
      finish = resolve;
    });
    g.read.mockResolvedValueOnce({ state: "ready" }).mockReturnValueOnce(answer);
    const stale = g.poll();
    const pending = g.recheck();
    expect(g.read).toHaveBeenCalledTimes(3);
    await stale;
    expect(g.current()?.state).toBe("failed");
    await g.poll();
    finish({ state: "starting" });
    await pending;
    expect(g.current()?.state).toBe("failed");
  });

  it("marks relay loss only for a refused poll and clears it on a confirmed host absence", async () => {
    const g = gate();
    g.read.mockRejectedValueOnce("relay disconnected");
    await g.poll();
    expect(g.current()).toMatchObject({ connection: "relay" });
    g.read.mockResolvedValueOnce({ state: "failed", error: "relay disconnected" });
    await g.poll();
    expect(g.current()).not.toHaveProperty("connection");
    await g.recheck();
    expect(g.current()).toMatchObject({ connection: "host" });
  });

  it("distinguishes a relay refusal from reported bridge errors, SSH and unrelated refusals", async () => {
    const g = gate();
    await g.poll();
    for (const result of [{ state: "failed", error: "no host" }, { state: "failed", mode: "remote", error: "no host" }] as const) {
      g.read.mockResolvedValueOnce(result);
      await g.poll();
      expect(g.current()).toEqual(result);
    }
    g.read.mockRejectedValueOnce("no host key");
    await g.poll();
    expect(g.current()).toEqual({ state: "failed", error: "no host key" });
  });

  it.each([
    ["en", "isn’t connected", "app service is running", "automatically"],
    ["ko", "연결되지 않았어요", "앱 서비스가 실행 중인지", "자동으로"],
    ["ja", "接続されていません", "アプリサービスが動作", "自動"],
    ["zh", "尚未连接", "应用服务是否正在运行", "自动"],
  ] as const)("names OMHER and explains automatic recovery and the server check in %s", (lang, reason, action, recovery) => {
    expect(t("gate.noHost", undefined, lang)).toContain("OMHER");
    expect(t("gate.noHost", undefined, lang)).toContain(reason);
    expect(t("gate.noHostHelp", undefined, lang)).toContain(action);
    expect(t("gate.noHostHelp", undefined, lang)).toContain(recovery);
  });
});

describe("the step line under the progress bar, before Details", () => {
  it("shows the installer's newest step line", () => {
    expect(latestStep(["[hermes] installing", "Collecting pyyaml", "[ok] hermes 0.23.5"])).toBe("[ok] hermes 0.23.5");
  });
  it("never shows curl or other shell text (closing-gate finding)", () => {
    const lines = [
      "[omh] downloading",
      "curl -fsSL https://raw.githubusercontent.com/rlaope/oh-my-hermes/main/install.sh | sh",
      "curl: (6) Could not resolve host: raw.githubusercontent.com",
      "[failed] curl exited 6",
      "[hint] run: curl -fsSL … | sh",
    ];
    expect(latestStep(lines)).toBe("[omh] downloading");
    expect(latestStep(["[x] ssh host omh doctor", "[x] cat install.sh"])).toBeUndefined();
  });
  it("is empty when no step line has come yet", () => {
    expect(latestStep([])).toBeUndefined();
    expect(latestStep(["Collecting pyyaml", "   "])).toBeUndefined();
  });
});

describe("installer output on the setup screen", () => {
  it("keeps every line until the cap, then only the newest", () => {
    expect(appendLine(["a"], "b")).toEqual(["a", "b"]);
    expect(appendLine(["a", "b", "c"], "d", 3)).toEqual(["b", "c", "d"]);
    let lines: string[] = [];
    for (let i = 0; i < 450; i++) lines = appendLine(lines, String(i));
    expect(lines).toHaveLength(400);
    expect(lines[0]).toBe("50");
    expect(lines[399]).toBe("449");
  });
});

describe("installer line tones", () => {
  it("marks failures bad, done steps ok, and leaves the rest plain", () => {
    expect(lineTone("      [failed] Install OMH package")).toBe("bad");
    expect(lineTone("  ERROR: could not reach github.com")).toBe("bad");
    expect(lineTone("curl: (56) The requested URL returned error: 404")).toBe("bad");
    expect(lineTone("      [ok] Hermes Agent")).toBe("ok");
    expect(lineTone("[note] omher: found Hermes")).toBe("plain");
    expect(lineTone("No ERROR here")).toBe("plain");
  });
});

describe("the gate after the app was up", () => {
  const walk = (states: ("ready" | "starting" | "failed" | undefined)[]) => {
    const modes: GateMode[] = [];
    let m: GateMode = "boot";
    for (const st of states) modes.push((m = gateMode(m, st)));
    return modes;
  };

  it("shows its screen alone until the bridge is first ready", () => {
    expect(walk([undefined, "starting", "failed", "starting", "ready"])).toEqual(["boot", "boot", "boot", "boot", "up"]);
  });

  it("leaves the app alone while a bridge that died is started again", () => {
    expect(walk(["ready", "starting", "starting", "ready"])).toEqual(["up", "up", "up", "up"]);
  });

  it("covers the app when the shell gives up, until Retry brings the bridge back", () => {
    expect(walk(["ready", "starting", "failed", "starting", "failed", "ready"])).toEqual(["up", "up", "down", "down", "down", "up"]);
  });

  it("keeps asking the shell after ready, less often", () => {
    expect(pollMs(false)).toBe(500);
    expect(pollMs(true)).toBe(2000);
  });
});

describe("why a first-run install failed", () => {
  const run = ["OMH installer", "[hermes] Install Hermes Agent with its official installer (non-interactive)"];
  it.each([
    ["curl: (6) Could not resolve host: raw.githubusercontent.com", 1, "network"],
    ["curl: (7) Failed to connect to github.com port 443 after 3 ms: Couldn't connect to server", 1, "network"],
    ["fatal: unable to access 'https://github.com/x/': Failed to connect to github.com", 128, "network"],
    ["curl: (28) Connection timed out after 30001 milliseconds", 1, "network"],
    ["mkdir: /usr/local/bin: Permission denied", 1, "permission"],
    ["npm ERR! code EACCES", 1, "permission"],
    ["cp: /Applications/omher.app: Operation not permitted", 1, "permission"],
    ["sudo: a terminal is required to read the password", 1, "permission"],
    ["[failed] Install OMH package", 1, "unknown"],
  ] as const)("%s (exit %i) is %s", (line, code, kind) => {
    expect(classifyInstallFailure([...run, line, "[failed] Hermes' installer failed (its output is above)."], code)).toBe(kind);
  });

  it("calls a signal or Ctrl-C / SIGTERM exit an interruption, whatever the lines say", () => {
    const lines = [...run, "curl: (6) Could not resolve host: x"];
    expect(classifyInstallFailure(lines, null)).toBe("interrupted");
    expect(classifyInstallFailure(lines, 130)).toBe("interrupted");
    expect(classifyInstallFailure(lines, 143)).toBe("interrupted");
  });

  it("takes the newest cause when the lines hold both", () => {
    expect(classifyInstallFailure(["curl: (6) Could not resolve host: a", "mkdir: x: Permission denied"], 1)).toBe("permission");
    expect(classifyInstallFailure(["mkdir: x: Permission denied", "curl: (7) Failed to connect to b"], 1)).toBe("network");
  });

  it("reads only the newest lines: a cause long scrolled away does not decide", () => {
    const old = ["curl: (6) Could not resolve host: a", ...Array.from({ length: 40 }, (_, i) => `[ok] step ${i}`)];
    expect(classifyInstallFailure(old, 1)).toBe("unknown");
  });

  it("is unknown with an empty log, and for exit 0 refused by the shell (Hermes not found after install)", () => {
    expect(classifyInstallFailure([], 1)).toBe("unknown");
    expect(classifyInstallFailure(["[ok] done"], 0)).toBe("unknown");
    expect(classifyInstallFailure([], undefined)).toBe("unknown");
  });

  it("does not take a word that only contains sudo or a tool named for timing", () => {
    expect(classifyInstallFailure(["pseudocode generated"], 1)).toBe("unknown");
  });
});
