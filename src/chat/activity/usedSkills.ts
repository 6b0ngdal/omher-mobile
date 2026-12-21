import type { Skill } from "../../lib/protocol";
import { botHostKey, botNames, chatTarget, type Store } from "../../state/store";

// Keep even a failed lookup for these turn summaries: opening another turn never becomes polling. The store's
// own cache coalesces this read with the composer; a new store (connection lifetime) gets a new cache.
const lists = new WeakMap<Store, Map<string, { host: string; list: Promise<Skill[]> }>>();
export function usedSkillCatalog(store: Store, key: string): Promise<Skill[]> {
  const state = store.getSnapshot();
  const bot = chatTarget(key, botNames(state)).bot;
  const owner = state.bots.find(b => b.name === bot);
  const host = owner ? botHostKey(owner) : "";
  let cache = lists.get(store);
  if (!cache) lists.set(store, cache = new Map());
  const previous = cache.get(bot);
  if (previous?.host === host) return previous.list;
  const list = store.actions.skills(bot).catch(() => []);
  cache.set(bot, { host, list });
  return list;
}

/** Preserve the event's whole name; a slash is presentation, not part of the catalogue slug. */
export const skillName = (name: string) => name.startsWith("/") ? name : `/${name}`;
export const skillDescription = (name: string, catalog: readonly Skill[]) => catalog.find((s) => skillName(s.name) === skillName(name))?.description ?? "";
