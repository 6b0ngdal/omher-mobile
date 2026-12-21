import { afterEach, expect, it, vi } from "vitest";
import { writePty } from "../sessions/inputTrace";
import { getShellHost } from "./host";

afterEach(() => vi.unstubAllGlobals());

for (const phone of [true, false]) {
  it(`keeps each panel shell's data channel ${phone ? "on the phone" : "out of desktop invokes"}`, async () => {
    let callback = 40;
    const calls: [string, Record<string, unknown>][] = [];
    vi.stubGlobal("window", {
      ...(phone ? { __OMHER_RELAY__: "mock" } : {}),
      __TAURI_INTERNALS__: {
        transformCallback: () => ++callback,
        invoke: async (cmd: string, args: Record<string, unknown>) => {
          if (cmd === "host_name") return "mock";
          calls.push([cmd, args]);
          if (cmd.endsWith("_start")) return { id: 7, cwd: "/tmp" };
        },
      },
    });
    const host = getShellHost();
    const ignore = () => {};
    for (const login of [false, true]) {
      const { id, localChannel } = await (login
        ? host.startGhLogin(null, 80, 24, ignore, ignore)
        : host.start(null, 80, 24, ignore, ignore));
      const channel = (calls.at(-1)![1].onData as { id: number }).id;
      expect(localChannel).toBe(phone ? channel : undefined);
      const target = localChannel === undefined ? id : { id, localChannel };
      await writePty(host, target, "x", () => ({ row: "panel", program: "shell", by: "key" }));
      await host.resize(target, 40, 12);
      await host.close(target);
      const expected = phone ? { id, localChannel: channel } : { id };
      expect(calls.slice(-3)).toEqual([
        ["session_write", { ...expected, data: "x" }],
        ["session_resize", { ...expected, cols: 40, rows: 12 }],
        ["session_close", expected],
      ]);
    }
  });
}
