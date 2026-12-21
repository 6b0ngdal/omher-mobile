import { afterEach, expect, it, vi } from "vitest";
import { findRepos, getDash, readRepo } from "./dash";
import { MeFail, taskHost } from "./host";
import { accountState, detectAccounts, forgetAccount, getMeData, readAccount, readMore } from "./me";
import { chooseAccount, getTasks, pinRepo, removeAccount, resetTasks, setFilter, setSource, subscribeTasks, unpinRepo } from "./state";
import type { DashRepo, GhAccounts, MeItem, MePage, TaskRemote } from "./types";

function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const account = { login: "example", host: "github.com" };
const id = "example@github.com";
const repo = "example/lib";
const answer = (branch: string): DashRepo => ({ repo, branch, ci: "", prs: [], runs: [], releases: [], ahead: null, rate: false });
const issue: MeItem = {
  repo, number: 7, title: "test", url: "", pr: false, draft: false, state: "open", author: "example",
  labels: [], created: 1, updated: 1, asked: false, ci: "", review: "", conflict: false, requested: 0,
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetTasks();
  forgetAccount(id);
  forgetAccount("other@github.com");
});

it("retires pinned repository results immediately when the selected reader changes", async () => {
  chooseAccount(account);
  chooseAccount({ ...account, login: "other" });
  pinRepo(repo);
  const old = pending<DashRepo>();
  const load = vi.spyOn(taskHost(), "dash").mockReturnValueOnce(old.promise).mockResolvedValue(answer("current"));
  const first = readRepo(repo);
  removeAccount(id);
  await readRepo(repo);
  old.resolve(answer("old"));
  await first;
  expect(load).toHaveBeenLastCalledWith("other@github.com", repo, false);
  expect(getDash().repos[repo].data?.branch).toBe("current");
  removeAccount("other@github.com");
  expect(getDash().repos[repo]).toBeUndefined();
});

it("can read a repository again immediately after unpinning it during loading", async () => {
  chooseAccount(account);
  pinRepo(repo);
  const old = pending<DashRepo>();
  const load = vi.spyOn(taskHost(), "dash").mockReturnValueOnce(old.promise).mockResolvedValue(answer("new"));
  const request = readRepo(repo);
  unpinRepo(repo);
  old.resolve(answer("old"));
  await request;
  pinRepo(repo);
  await readRepo(repo);
  expect(load).toHaveBeenCalledTimes(2);
  expect(getDash().repos[repo].data?.branch).toBe("new");
});

it("does not restore old rows after losing account access while loading another page", async () => {
  chooseAccount(account);
  const load = vi.spyOn(taskHost(), "me").mockResolvedValue({ items: [issue], more: true });
  await readAccount(id);
  const next = pending<MePage>();
  load.mockReturnValueOnce(next.promise).mockRejectedValueOnce(new MeFail("auth", "signed out"));
  const more = readMore(id, "assigned");
  await readAccount(id, true);
  expect(getMeData().lists[id].sections).toEqual({});
  next.resolve({ items: [{ ...issue, number: 8 }], more: false });
  await more;
  expect(getMeData().lists[id].sections).toEqual({});
});

it("stops a removed account's outstanding section reads even if re-added by the time they join", async () => {
  chooseAccount(account);
  const old = pending<MePage>();
  const load = vi.spyOn(taskHost(), "me").mockReturnValueOnce(old.promise).mockResolvedValue({ items: [], more: false });
  const first = readAccount(id);
  removeAccount(id);
  chooseAccount(account);
  await readAccount(id, true);
  old.resolve({ items: [issue], more: false });
  await first;
  expect(load.mock.calls.filter(call => !call[3])).toHaveLength(1);
  expect(getMeData().lists[id].sections.review?.items).toEqual([]);
});

it("the latest account detection and folder discovery win", async () => {
  const older = pending<GhAccounts>();
  const folder = pending<TaskRemote | null>();
  vi.spyOn(taskHost(), "ghAccounts").mockReturnValueOnce(older.promise).mockResolvedValue({ installed: false, accounts: [] });
  vi.spyOn(taskHost(), "remote").mockReturnValueOnce(folder.promise);
  const a = detectAccounts();
  const b = findRepos(["/tmp/old"]);
  await detectAccounts(true);
  await findRepos([]);
  older.resolve({ installed: true, accounts: [] });
  folder.resolve({ source: "github", repo });
  await Promise.all([a, b]);
  expect(getMeData().detected?.installed).toBe(false);
  expect(getDash().found).toEqual([]);
});

it("updates subscribers when preferences are unwritable, without keeping a hidden filter", () => {
  vi.stubGlobal("localStorage", { setItem: () => { throw new Error("quota"); } });
  const changed = vi.fn();
  const off = subscribeTasks(changed);
  try {
    setFilter("mentioned");
    setSource("gitlab");
    expect(changed).toHaveBeenCalledTimes(2);
    expect(getTasks().filter).toBe("open");
  } finally {
    off();
  }
});

it("cannot add more accounts than survive a reload", () => {
  for (let n = 0; n < 12; n++) expect(chooseAccount({ ...account, login: "reader" + n })).toBe(true);
  expect(chooseAccount(account)).toBe(false);
});

it("a confirmed authentication failure in one list clears all repositories for that account, including pending answers", async () => {
  chooseAccount(account);
  chooseAccount({ ...account, login: "other" });
  pinRepo(repo);
  pinRepo("other/kept");
  const read = vi.spyOn(taskHost(), "dash").mockResolvedValue(answer("old"));
  await readRepo(repo);
  await readRepo("other/kept");
  const delayed = pending<DashRepo>();
  read.mockReturnValueOnce(delayed.promise);
  const old = readRepo(repo, true);
  vi.spyOn(taskHost(), "me").mockRejectedValue(new MeFail("auth", "signed out"));
  await readAccount(id);
  expect(getDash().repos[repo].data).toBeNull();
  expect(getDash().repos[repo].fail?.kind).toBe("auth");
  delayed.resolve(answer("late"));
  await old;
  expect(getDash().repos[repo].data).toBeNull();
  expect(getDash().repos["other/kept"].data?.branch).toBe("old");
});

it("an authentication error on the dashboard clears the sidebar and rejects an older refresh", async () => {
  chooseAccount(account);
  pinRepo(repo);
  const load = vi.spyOn(taskHost(), "me").mockResolvedValue({ items: [issue], more: false });
  await readAccount(id);
  const delayed = pending<MePage>();
  load.mockReturnValueOnce(delayed.promise);
  const old = readAccount(id, true);
  vi.spyOn(taskHost(), "dash").mockRejectedValue(new MeFail("auth", "signed out"));
  await readRepo(repo, true);
  expect(getMeData().lists[id].sections).toEqual({});
  delayed.resolve({ items: [issue], more: true });
  await old;
  expect(getMeData().lists[id].sections).toEqual({});
  expect(getMeData().lists[id].loading).toBe(false);
  await readAccount(id, true);
  expect(getMeData().lists[id].sections.review?.items).toEqual([issue]);
});

it("a removed login in a fresh account list clears signed-in data without affecting other accounts", async () => {
  chooseAccount(account);
  chooseAccount({ ...account, login: "other" });
  pinRepo(repo);
  pinRepo("other/kept");
  vi.spyOn(taskHost(), "dash").mockResolvedValue(answer("old"));
  vi.spyOn(taskHost(), "me").mockResolvedValue({ items: [issue], more: false });
  await readRepo(repo);
  await readRepo("other/kept");
  await readAccount(id);
  await readAccount("other@github.com");
  vi.spyOn(taskHost(), "ghAccounts").mockResolvedValue({
    installed: true,
    accounts: [{ host: "github.com", login: "other", active: true, state: "success", scopes: [] }],
  });
  await detectAccounts(true);
  expect(getMeData().lists[id].sections).toEqual({});
  expect(getDash().repos[repo].data).toBeNull();
  expect(getMeData().lists["other@github.com"].sections.review?.items).toEqual([issue]);
  expect(getDash().repos["other/kept"].data?.branch).toBe("old");
});

it("leaves task lists and pinned dashboards intact when the account check rejects", async () => {
  chooseAccount(account);
  pinRepo(repo);
  vi.spyOn(taskHost(), "dash").mockResolvedValue(answer("main"));
  vi.spyOn(taskHost(), "me").mockResolvedValue({ items: [issue], more: false });
  vi.spyOn(taskHost(), "ghAccounts")
    .mockResolvedValueOnce({ installed: true, accounts: [{ host: "github.com", login: "example", active: true, state: "success", scopes: [] }] })
    .mockRejectedValueOnce(new Error("relay closed"));
  await detectAccounts(true);
  await readRepo(repo);
  await readAccount(id);
  await detectAccounts(true);
  expect(getMeData().lists[id].sections.review?.items).toEqual([issue]);
  expect(getMeData().lists[id].fail).toBeNull();
  expect(getDash().repos[repo].data?.branch).toBe("main");
  expect(getDash().repos[repo].fail).toBeNull();
  expect(accountState(getTasks().accounts[0], getMeData().detected)).toBe("ok");
});

it("leaves task lists and pinned dashboards intact on an installed-but-empty account check, then clears on a real sign-out", async () => {
  chooseAccount(account);
  pinRepo(repo);
  vi.spyOn(taskHost(), "dash").mockResolvedValue(answer("main"));
  vi.spyOn(taskHost(), "me").mockResolvedValue({ items: [issue], more: false });
  await readRepo(repo);
  await readAccount(id);
  const gh = vi.spyOn(taskHost(), "ghAccounts");
  gh.mockResolvedValueOnce({ installed: true, accounts: [] });
  await detectAccounts(true);
  expect(getMeData().lists[id].sections.review?.items).toEqual([issue]);
  expect(getMeData().lists[id].fail).toBeNull();
  expect(getDash().repos[repo].data?.branch).toBe("main");
  expect(getDash().repos[repo].fail).toBeNull();
  expect(accountState(getTasks().accounts[0], getMeData().detected)).toBe("unknown");

  gh.mockResolvedValueOnce({ installed: true, accounts: [{ host: "github.com", login: "example", active: true, state: "error", scopes: [] }] });
  await detectAccounts(true);
  expect(getMeData().lists[id].sections).toEqual({});
  expect(getMeData().lists[id].fail?.kind).toBe("auth");
  expect(getDash().repos[repo].data).toBeNull();
  expect(getDash().repos[repo].fail?.kind).toBe("auth");
});
