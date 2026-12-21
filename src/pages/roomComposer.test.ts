import { describe, expect, it, vi } from "vitest";
import { createStore, type BridgeLike } from "../state/store";
import { forgetRoom, roomComposer } from "./roomComposer";

const bot = (name: string, online = true) => ({
  name, display_name: name, model: "", provider: "", description: "", running: false,
  is_default: name === "default", status: online ? "online" as const : "offline" as const,
});

describe("room drafts", () => {
  it("isolates hosts, stores and replacements of the same room", () => {
    const owner = {};
    const old = roomComposer(owner, "A", "1");
    old.edit({ text: "reserved", reply: { seq: 1, sender: "m", threadId: "t" } });
    const sending = old.begin()!;
    expect(old.begin()).toBeNull();
    old.edit({ text: "new" });
    old.finish(sending, "lost acknowledgement");
    old.finish(sending);
    const failed = old.read().failed[0];
    old.recover(failed, false);
    expect(old.read().text).toBe("new");
    expect(old.read().failed).toEqual([failed]);
    expect(roomComposer({}, "A", "1").read().text).toBe("");
    expect(roomComposer(owner, "B", "1").read().text).toBe("");
    expect(roomComposer(owner, "A", "1")).toBe(old);
    old.edit({ text: "" });
    old.recover(failed, false);
    expect(old.read().reply?.threadId).toBe("t");
    expect(old.read().text).toBe("reserved");
    forgetRoom(owner, "A", "1");
    expect(roomComposer(owner, "A", "1").read().text).toBe("");
  });

  it("invalidates earlier room lists and the selection on a host change, even after a return", async () => {
    const a = { rooms: [{ room_id: "one", name: "One", members: ["x", "y"], disbanded: false }] };
    let respond!: (answer: typeof a) => void;
    const request = vi.fn().mockResolvedValueOnce(a).mockReturnValueOnce(new Promise<typeof a>(resolve => { respond = resolve; }));
    const store = createStore({ request } as unknown as BridgeLike);
    const change = (online: boolean) => store.dispatch({ type: "bots", bots: [bot("default", online), bot("other")] });
    change(true);
    await store.actions.loadRooms();
    store.actions.openRooms("one");
    const pending = store.actions.loadRooms();
    change(false);
    expect(store.getState().rooms).toEqual([]);
    expect(store.getState().ui.roomId).toBeNull();
    await store.actions.loadRooms("default");
    expect(request).toHaveBeenCalledTimes(2);
    change(true);
    respond(a);
    await pending;
    expect(store.getState().roomsLoaded).toBe(false);
    expect(store.getState().rooms).toEqual([]);
    store.dispose();
  });
});
