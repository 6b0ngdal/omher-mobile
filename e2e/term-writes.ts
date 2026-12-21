import type { Page } from "@playwright/test";

type Call = { op: string; id: number; data?: string };
type Hosts = {
  __omherSessions: { ptyOf(id: string): number | null };
  __omherSessionCalls?: Call[];
  __omherShellCalls?: Call[];
};

/** For tests where only one terminal may receive input. A write anywhere else fails the test. */
export function terminalWrites(page: Page, host: "shell" | "agent", session?: string) {
  return page.evaluate(({ host, session }) => {
    const w = window as unknown as Hosts;
    const id = session ?? document.querySelector<HTMLElement>('[data-testid="terminal"]')?.dataset.session;
    const pty = id && w.__omherSessions.ptyOf(id);
    if (typeof pty !== "number") throw new Error("Missing test terminal");
    const writes: string[] = [];
    for (const [kind, calls] of [["shell", w.__omherShellCalls], ["agent", w.__omherSessionCalls]] as const) {
      for (const call of calls ?? []) {
        if (call.op !== "write") continue;
        if (host !== kind || call.id !== pty) throw new Error(`Unexpected write to ${kind} PTY ${call.id}`);
        if (typeof call.data !== "string") throw new Error("Missing write data");
        writes.push(call.data);
      }
    }
    return writes;
  }, { host, session });
}

/** A restart changes the PTY id. Retain every destination so a late paste to either generation is visible. */
export function allTerminalWrites(page: Page) {
  return page.evaluate(() => {
    const w = window as unknown as Hosts;
    if (!Array.isArray(w.__omherSessionCalls)) throw new Error("Missing session call log");
    const writes = (calls?: Call[]) => (calls ?? []).filter(call => call.op === "write").map(({ id, data }) => ({ id, data }));
    return { agent: writes(w.__omherSessionCalls), shell: writes(w.__omherShellCalls) };
  });
}
