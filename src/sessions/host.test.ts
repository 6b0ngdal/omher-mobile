// TauriHost.ack: what the terminal has drawn reaches the shell as one `session_ack` per session per task, and a
// call that fails loses no credit (its bytes ride on the next acknowledgement). The shell's command bridge is stood
// in for by overriding `core()`; nothing here needs a Tauri window.
import { describe, expect, it, vi } from "vitest";
import { TauriHost } from "./host";

const dialog = vi.hoisted(() => ({ calls: [] as Record<string, unknown>[], answer: null as string | string[] | null }));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: async (options: Record<string, unknown>) => {
    dialog.calls.push(options);
    return dialog.answer;
  },
}));

type Sent = { id: number; bytes: number };

class Host extends TauriHost {
  sent: Sent[] = [];
  /** how many of the next `session_ack` calls fail */
  fail = 0;
  /** the bridge itself cannot be loaded */
  noBridge = false;
  protected override async core() {
    if (this.noBridge) throw new Error("no bridge");
    const invoke = async (cmd: string, args: unknown) => {
      expect(cmd).toBe("session_ack");
      if (this.fail > 0) {
        this.fail -= 1;
        throw new Error("the call did not go through");
      }
      this.sent.push(args as Sent);
    };
    return { invoke, Channel: class {} } as unknown as Awaited<ReturnType<TauriHost["core"]>>;
  }
}

/** The end of this task and of everything it queued. */
const task = () => new Promise<void>((r) => setTimeout(r, 0));
const total = (sent: Sent[], id: number) => sent.filter((s) => s.id === id).reduce((n, s) => n + s.bytes, 0);

describe("TauriHost.ack", () => {
  it("sends one acknowledgement for everything one session drew in the same task", async () => {
    const h = new Host();
    for (const n of [100, 20, 3]) h.ack(7, n);
    expect(h.sent).toEqual([]); // not before the task ends
    await task();
    expect(h.sent).toEqual([{ id: 7, bytes: 123 }]);
  });

  it("sends one per session, and a later task sends again", async () => {
    const h = new Host();
    h.ack(1, 10);
    h.ack(2, 5);
    h.ack(1, 1);
    await task();
    expect(h.sent).toEqual([
      { id: 1, bytes: 11 },
      { id: 2, bytes: 5 },
    ]);
    h.ack(2, 64);
    await task();
    h.ack(2, 64);
    await task();
    expect(h.sent.slice(2)).toEqual([
      { id: 2, bytes: 64 },
      { id: 2, bytes: 64 },
    ]);
  });

  it("carries the bytes of a failed call into the next acknowledgement instead of dropping them", async () => {
    const h = new Host();
    h.fail = 1;
    h.ack(3, 1000);
    await task();
    expect(h.sent).toEqual([]); // the call failed
    h.ack(3, 24);
    await task();
    expect(h.sent).toEqual([{ id: 3, bytes: 1024 }]);
  });

  it("another session's acknowledgement takes the carried bytes along, and a call that went through is not sent twice", async () => {
    const h = new Host();
    h.fail = 1; // the first call of the task (session 1) fails, the second (session 2) goes through
    h.ack(1, 500);
    h.ack(2, 70);
    await task();
    expect(h.sent).toEqual([{ id: 2, bytes: 70 }]);
    h.ack(2, 30);
    await task();
    expect(total(h.sent, 1)).toBe(500);
    expect(total(h.sent, 2)).toBe(100);
    expect(h.sent).toHaveLength(3);
  });

  it("keeps everything when the bridge cannot be loaded, and sends it once it can", async () => {
    const h = new Host();
    h.noBridge = true;
    h.ack(4, 10);
    h.ack(5, 20);
    await task();
    h.ack(4, 1);
    await task();
    expect(h.sent).toEqual([]);
    h.noBridge = false;
    h.ack(5, 2);
    await task();
    expect(total(h.sent, 4)).toBe(11);
    expect(total(h.sent, 5)).toBe(22);
  });

  it("loses nothing over many tasks with calls failing now and then", async () => {
    const h = new Host();
    const acked = new Map<number, number>();
    for (let i = 0; i < 300; i++) {
      const id = 1 + (i % 3);
      const n = 1 + ((i * 7919) % 65536);
      if (i % 11 === 0) h.fail += 1;
      h.ack(id, n);
      acked.set(id, (acked.get(id) ?? 0) + n);
      if (i % 4 === 3) await task();
    }
    h.fail = 0;
    for (const id of acked.keys()) h.ack(id, 0);
    await task();
    for (const [id, n] of acked) expect(total(h.sent, id), `session ${id}`).toBe(n);
  });
});

// TauriHost.pickFolder: the native folder dialog, one folder, with its own "New Folder" button on, so the person can
// make a new directory there (omher makes none). Cancel is null.
describe("TauriHost.pickFolder", () => {
  it("opens a folder dialog at the given folder that can create directories, and returns the folder picked", async () => {
    dialog.calls.length = 0;
    dialog.answer = "/home/you/code/new-app";
    expect(await new TauriHost().pickFolder("/home/you")).toBe("/home/you/code/new-app");
    expect(dialog.calls).toHaveLength(1);
    expect(dialog.calls[0]).toMatchObject({ directory: true, multiple: false, canCreateDirectories: true, defaultPath: "/home/you" });
  });

  it("answers null when the person cancels", async () => {
    dialog.calls.length = 0;
    dialog.answer = null;
    expect(await new TauriHost().pickFolder("/home/you")).toBeNull();
    expect(dialog.calls[0]).toMatchObject({ canCreateDirectories: true });
  });
});

it("a late phone attachment can release only its two callbacks, once", async () => {
  const calls: string[] = [];
  let next = 11;
  class AttachHost extends TauriHost {
    protected override async core() {
      const invoke = async (command: string) => {
        calls.push(command);
        return { id: 7, cols: 80, rows: 24 };
      };
      return { invoke, Channel: class { id = next++; } } as unknown as Awaited<ReturnType<TauriHost["core"]>>;
    }
  }
  vi.stubGlobal("window", {
    __OMHER_RELAY__: "mock",
    __TAURI_INTERNALS__: { unregisterCallback(id: number) { calls.push("unreg " + id); } },
  });
  try {
    const host = new AttachHost();
    const join = () => host.keptAttach("abcd2345wx", false, () => {}, () => {});
    const first = await join();
    const second = await join();
    expect([first.localChannel, second.localChannel]).toEqual([11, 13]);
    first.detach?.();
    first.detach?.();
    expect(calls).toEqual(["kept_attach", "kept_attach", "unreg 11", "unreg 12"]);
  } finally {
    vi.unstubAllGlobals();
  }
});

for (const phone of [false, true]) {
  it(`keeps an agent or remote terminal on its own ${phone ? "page channel" : "desktop PTY"}`, async () => {
    const calls: [string, Record<string, unknown>][] = [];
    let next = 11;
    class Started extends TauriHost {
      protected override async core() {
        const invoke = async (command: string, args: Record<string, unknown>) => {
          calls.push([command, args]);
          return 7;
        };
        return { invoke, Channel: class { id = next++; } } as unknown as Awaited<ReturnType<TauriHost["core"]>>;
      }
    }
    vi.stubGlobal("window", phone ? { __OMHER_RELAY__: "mock" } : {});
    try {
      const host = new Started();
      const ignore = () => {};
      for (const remote of [false, true]) {
        const row = await (remote
          ? host.rtermStart("mini", "abcd2345wx", 80, 24, ignore, ignore)
          : host.start("pi", "/work", 80, 24, ignore, ignore));
        const args = phone ? { id: 7, localChannel: remote ? 13 : 11 } : { id: 7 };
        expect(row).toEqual(phone ? args : 7);
        await host.write(row, "input", true);
        await host.resize(row, 60, 10);
        await host.close(row);
        expect(calls.slice(-3)).toEqual([
          ["session_write", { ...args, data: "input", shield: true }],
          ["session_resize", { ...args, cols: 60, rows: 10 }],
          ["session_close", args],
        ]);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
}
