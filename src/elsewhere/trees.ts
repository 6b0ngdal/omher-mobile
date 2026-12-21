// One worktree list per bot, shared by the Worktrees and Diff tabs and "Hand to <bot>" (src/handover/); Refresh (or
// 10 s) reads it again.
import type { Bot, Worktree } from "../lib/protocol";
import { botHostKey, getStore } from "../state/store";

const TREES_TTL = 10_000;
const trees = new Map<string, { owner: string | undefined; at: number; p: Promise<{ worktrees: Worktree[] }> }>();

export const botWorkspaceKey = (bot: Bot) => JSON.stringify([bot.name, botHostKey(bot)]);

export function currentBotWorkspace(name: string) {
  const bot = getStore().getState().bots.find(b => b.name === name);
  return bot && botWorkspaceKey(bot);
}

export function loadTrees(bot: string, fresh = false): Promise<{ worktrees: Worktree[] }> {
  const owner = currentBotWorkspace(bot);
  const hit = trees.get(bot);
  if (hit && hit.owner === owner && !fresh && Date.now() - hit.at < TREES_TTL) return hit.p;
  const p = getStore().actions.panelWorktrees(bot);
  trees.set(bot, { owner, at: Date.now(), p });
  p.catch(() => trees.get(bot)?.p === p && trees.delete(bot));
  return p;
}
