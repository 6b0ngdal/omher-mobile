import { Terminal } from "@xterm/xterm";
import { afterEach, expect, it, vi } from "vitest";
import { flushHistory, flushHistoryNow, restoredText, trackHistory, watchHistorySetting, type HistoryHost } from "./history";
import { writeTermSettings } from "./settings";
import { feed } from "./engine";

const saves: string[] = [];
const host: HistoryHost = {
  historySave: vi.fn(async (_key, text) => { saves.push(text); }),
  historyClear: vi.fn(async () => {}),
  historyRead: vi.fn(async () => null),
  historyRemove: vi.fn(async () => {}),
  historyPrune: vi.fn(async () => {}),
};
watchHistorySetting(host);

const toggle = (keepHistory: boolean) => writeTermSettings({ keepHistory });
function track() {
  const term = new Terminal({ cols: 32, rows: 4, allowProposedApi: true });
  const tr = trackHistory(host, "s1", () => term);
  return {
    print: (s: string) => new Promise<void>(resolve => {
      feed(term, s, resolve);
      tr.touch();
    }),
    dispose() {
      tr.stop();
      term.dispose();
    },
  };
}

afterEach(() => {
  toggle(true);
  saves.length = 0;
  vi.clearAllMocks();
});

for (const queued of [false, true]) {
  it(`does not serialize old or disabled text, including queued output (${queued})`, async () => {
    const t = track();
    try {
      await t.print("old");
      toggle(false);
      const printed = t.print("\r\nprivate");
      if (!queued) await printed;
      toggle(true);
      await printed;
      await t.print("\r\npublic");
      await flushHistoryNow();
      expect(saves.join("")).not.toContain("private");
      expect(saves.join("")).not.toContain("old");
      expect(saves.join("")).toContain("public");
    } finally { t.dispose(); }
  });
}

it("does not restore a read from before an off/on transition", async () => {
  let resume!: () => void;
  vi.mocked(host.historyRead).mockImplementationOnce(() => new Promise(resolve => {
    resume = () => resolve({ text: "prior", at: 1 });
  }));
  const before = restoredText(host, "s1");
  toggle(false);
  toggle(true);
  resume();
  expect(await before).toBe("");
});

it("waits for a save that took the dirty bit before the final flush", async () => {
  let resume!: () => void;
  vi.mocked(host.historySave).mockImplementationOnce(() => new Promise(resolve => { resume = resolve; }));
  const t = track();
  try {
    await t.print("first");
    await vi.dynamicImportSettled();
    flushHistory();
    expect(host.historySave).toHaveBeenCalledOnce();
    const done = vi.fn();
    const final = flushHistoryNow().then(done);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(done).not.toHaveBeenCalled();
    resume();
    await final;
    expect(done).toHaveBeenCalledOnce();
  } finally { resume?.(); t.dispose(); }
});

it("finishes a delayed clear before saving a newly enabled terminal", async () => {
  let resume!: () => void;
  vi.mocked(host.historyClear).mockImplementationOnce(() => new Promise(resolve => { resume = resolve; }));
  const t = track();
  try {
    toggle(false);
    toggle(true);
    await t.print("\r\npublic");
    const final = flushHistoryNow();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(host.historySave).not.toHaveBeenCalled();
    resume();
    await final;
    expect(saves.join("")).toContain("public");
  } finally { resume?.(); t.dispose(); }
});

it("delivers a changed snapshot only after the prior write has settled", async () => {
  let resume!: () => void;
  vi.mocked(host.historySave).mockImplementationOnce((_key, text) => new Promise(resolve => {
    resume = () => { saves.push(text); resolve(); };
  }));
  const t = track();
  try {
    await t.print("first");
    await vi.dynamicImportSettled();
    flushHistory();
    await t.print("\r\nsecond");
    const final = flushHistoryNow();
    expect(host.historySave).toHaveBeenCalledOnce();
    resume();
    await final;
    expect(saves).toHaveLength(2);
    expect(saves[0]).not.toContain("second");
    expect(saves[1]).toContain("second");
  } finally { if (!saves.length) resume?.(); t.dispose(); }
});

it("reports an unwritten terminal during shutdown and retries the same content", async () => {
  const t = track();
  try {
    await t.print("waiting to save");
    vi.mocked(host.historySave).mockRejectedValueOnce(new Error("storage full"));
    expect(await flushHistoryNow()).toBe(false);
    expect(await flushHistoryNow()).toBe(true);
    expect(saves.at(-1)).toContain("waiting to save");
  } finally { t.dispose(); }
});
