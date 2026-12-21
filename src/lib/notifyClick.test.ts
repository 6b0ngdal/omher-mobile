// FE-4: a phone's notification click opens what the notification is about. The page (notify.ts, notifyClick.ts) and
// the service worker (remote/pwa/sw.js, run here with a stand-in `self`) are run together.
import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const SW = fs.readFileSync(new URL("../../remote/pwa/sw.js", import.meta.url), "utf8");

/** The worker with stand-in `self`: `click(data, pages)` fires its notificationclick and settles when it has. */
function worker() {
  const on: Record<string, (e: unknown) => void> = {};
  const opened: string[] = [];
  let pages: { focus: () => Promise<unknown>; postMessage: (m: unknown) => void }[] = [];
  const self = {
    addEventListener: (t: string, f: (e: unknown) => void) => (on[t] = f),
    skipWaiting() {},
    location: { origin: "https://omher.example" },
    clients: {
      claim() {},
      matchAll: async () => pages,
      openWindow: async (url: string) => void opened.push(url),
    },
  };
  new Function("self", "fetch", "Response", SW)(self, fetch, Response);
  return {
    opened,
    async click(data: unknown, open: typeof pages) {
      pages = open;
      let wait: Promise<unknown> = Promise.resolve();
      on.notificationclick({ notification: { data, close() {} }, waitUntil: (p: Promise<unknown>) => (wait = p) });
      await wait;
    },
  };
}

/** A phone's page: the relay's address set (phonePage()), notifications allowed, a worker registration that records
 *  what it showed, and the page's service worker container (its "message" listeners). */
function phonePage(href = "https://omher.example/") {
  const shown: { title: string; options: { data: unknown } }[] = [];
  const listeners: ((e: { data: unknown }) => void)[] = [];
  const replaced: string[] = [];
  vi.stubGlobal("window", { __OMHER_RELAY__: "wss://omher.example/relay", addEventListener() {}, focus() {} });
  vi.stubGlobal("Notification", { permission: "granted" });
  vi.stubGlobal("location", new URL(href));
  vi.stubGlobal("history", { state: null, replaceState: (_s: unknown, _t: string, url: string) => replaced.push(url) });
  vi.stubGlobal("navigator", {
    serviceWorker: {
      getRegistration: async () => ({ showNotification: async (title: string, options: { data: unknown }) => void shown.push({ title, options }) }),
      addEventListener: (t: string, f: (e: { data: unknown }) => void) => t === "message" && listeners.push(f),
    },
  });
  const page = { url: href, focus: async () => {}, postMessage: (data: unknown) => listeners.forEach((f) => f({ data })) };
  return { shown, listeners, replaced, page };
}

beforeEach(() => vi.resetModules());
afterEach(() => vi.unstubAllGlobals());

describe("a phone's notification click (FE-4)", () => {
  it("runs the click the page gave the notification, through the service worker", async () => {
    const p = phonePage();
    const { showNote } = await import("./notify");
    const onClick = vi.fn();
    await showNote({ title: "Kami", body: "Done.", bot: "kami", tag: "kami:message" }, onClick);
    expect(p.shown).toHaveLength(1);
    const data = p.shown[0].options.data as { bot: string; click: string; url: string };
    expect(data).toMatchObject({ bot: "kami", url: "/?omherBot=kami" });
    expect(typeof data.click).toBe("string");
    await worker().click(data, [p.page]);
    expect(onClick).toHaveBeenCalledTimes(1);
    await worker().click(data, [p.page]); // a click runs once
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("shows a private notification while a phone page runs in the background", async () => {
    const p = phonePage();
    const { showNote } = await import("./notify");
    await showNote({ title: "PRIVATE-NAME", body: "PRIVATE-ACTION", bot: "kami", tag: "kami:approval" });
    expect(p.shown).toHaveLength(1);
    expect(JSON.stringify(p.shown)).not.toContain("PRIVATE-");
    expect(p.shown[0].title).toBe("Bongdal Pocket");
  });

  it("opens the notification's bot when the page no longer holds its click (it was loaded since)", async () => {
    const p = phonePage();
    const { onNotificationBot } = await import("./notifyClick");
    const open = vi.fn();
    onNotificationBot(open);
    await worker().click({ bot: "kami", click: "n7", url: "/?omherBot=kami" }, [p.page]);
    expect(open).toHaveBeenCalledWith("kami");
  });

  it("with no page open, opens one at the bot, which the page opens once and drops from its address", async () => {
    const w = worker();
    await w.click({ bot: "kami bot", click: "n1", url: "/?omherBot=kami%20bot" }, []);
    expect(w.opened).toEqual(["/?omherBot=kami%20bot"]);
    const p = phonePage("https://omher.example" + w.opened[0]);
    const { onNotificationBot } = await import("./notifyClick");
    const open = vi.fn();
    onNotificationBot(open);
    expect(open).toHaveBeenCalledWith("kami bot");
    expect(p.replaced).toEqual(["/"]);
  });

  it("keeps the worker's notification address on this origin", async () => {
    const w = worker();
    await w.click({ bot: "x", url: "https://evil.example/" }, []);
    expect(w.opened).toEqual(["/"]);
  });

  it("keeps a folder request with its bot even when a terminal exists with the same id", async () => {
    const p = phonePage();
    const { onNotificationBot, onNotificationSession } = await import("./notifyClick");
    const open = vi.fn();
    const terminal = vi.fn();
    onNotificationBot(open);
    onNotificationSession(terminal);
    await worker().click({ bot: "kami", session: "s1" }, [p.page]);
    expect(terminal).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledWith("kami", "s1");
  });

  it("never invokes a different tab’s first click from an older tab", async () => {
    phonePage();
    const prior = await import("./notifyClick");
    const note = prior.phoneNoteData({ bot: "kami" }, vi.fn());
    vi.resetModules();
    const p = phonePage();
    const current = await import("./notifyClick");
    const other = vi.fn();
    const open = vi.fn();
    current.onNotificationBot(open);
    current.phoneNoteData({ bot: "friren" }, other);
    await worker().click(note, [p.page]);
    expect(other).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledWith("kami");
  });

  it("uses a stable terminal link across tabs and refuses to run a callback on a reused local id", async () => {
    phonePage();
    const { phoneNoteData, setNotificationSessions, workerMessage, onNotificationSession } = await import("./notifyClick");
    let list = [{ id: "s1", linkId: "abcdef2345" }];
    setNotificationSessions(() => list);
    const stale = vi.fn();
    const open = vi.fn();
    onNotificationSession(open);
    const data = phoneNoteData({ bot: "term:s1", target: { terminal: "s1" } }, stale);
    expect(data.url).toBe("/?omherSession=abcdef2345");
    list = [{ id: "s1", linkId: "different2" }, { id: "s2", linkId: "abcdef2345" }];
    workerMessage({ ...data, type: "omher:notification-click" });
    expect(stale).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledWith("abcdef2345");
  });

  it("keeps peer names that look like terminal keys in chat, including a folder after reload", async () => {
    const p = phonePage();
    const { onNotificationBot, onNotificationSession, phoneNoteData, setNotificationSessions } = await import("./notifyClick");
    setNotificationSessions(() => [{ id: "s1", linkId: "abcdef2345" }]);
    const open = vi.fn(), terminal = vi.fn();
    onNotificationBot(open);
    onNotificationSession(terminal);
    const w = worker();
    await w.click({ bot: "term:mini", session: "a:5" }, [p.page]);
    expect(open).toHaveBeenCalledWith("term:mini", "a:5");
    const note = phoneNoteData({ bot: "term:s1" });
    expect(note.url).toBe("/?omherBot=term%3As1");
    await w.click(note, [p.page]);
    expect(open).toHaveBeenCalledWith("term:s1");
    const session = "1:a/b ?한국";
    const folder = phoneNoteData({ bot: "fold:term:s1:" + session, target: { bot: "term:s1", session } });
    expect(folder.url).toBe("/?omherBot=term%3As1&omherFolder=" + encodeURIComponent(session));
    await w.click(folder, [p.page]);
    expect(open).toHaveBeenCalledWith("term:s1", session);
    expect(terminal).not.toHaveBeenCalled();
  });

  it("only invokes a stored click when the full target matches", async () => {
    const p = phonePage();
    const { onNotificationBot, phoneNoteData } = await import("./notifyClick");
    const action = vi.fn(), open = vi.fn();
    onNotificationBot(open);
    const note = phoneNoteData({ bot: "kami" }, action);
    await worker().click({ ...note, session: "another" }, [p.page]);
    expect(action).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledWith("kami", "another");
  });

  it("opens the target once when the chosen window closes during focus", async () => {
    const p = phonePage();
    const w = worker();
    const postMessage = vi.fn();
    await w.click({ bot: "kami", url: "/?omherBot=kami" }, [
      { ...p.page, postMessage, focus: async () => { throw Error("closed"); } },
    ]);
    expect(w.opened).toEqual(["/?omherBot=kami"]);
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("preserves all outstanding warnings across startup", async () => {
    phonePage("https://omher.example/?omherAnswer=unknown");
    const { onPhoneNotice, phoneNotice } = await import("./notifyClick");
    const seen: string[] = [];
    for (const n of ["unknown", "gone", "renew", "gone"] as const) phoneNotice(n);
    onPhoneNotice(n => seen.push(n))();
    expect(seen.sort()).toEqual(["gone", "renew", "unknown"]);
    const later = vi.fn();
    Object.assign(location, { search: "" });
    onPhoneNotice(later)();
    expect(later).not.toHaveBeenCalled();
  });

  it("only opens a known phone page from a quota alert", async () => {
    const p = phonePage();
    const { onNotificationBot } = await import("./notifyClick");
    const open = vi.fn();
    onNotificationBot(vi.fn(), open);
    const w = worker();
    await w.click({ url: "/?omherPage=accounts" }, [p.page]);
    expect(open).toHaveBeenCalledWith("accounts");
    await w.click({ url: "/?omherPage=unknown" }, [p.page]);
    await w.click({ url: "https://external.example/?omherPage=home" }, [p.page]);
    expect(open).toHaveBeenCalledOnce();
  });

  it("does nothing in the desktop app", async () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    const add = vi.fn();
    vi.stubGlobal("navigator", { serviceWorker: { addEventListener: add } });
    vi.stubGlobal("location", new URL("http://tauri.localhost/?omherBot=kami"));
    const { onNotificationBot } = await import("./notifyClick");
    const open = vi.fn();
    onNotificationBot(open);
    expect(open).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
  });
});
