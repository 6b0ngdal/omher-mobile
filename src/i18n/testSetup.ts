// Vitest setup: every language loaded, as a page has its own after main.tsx, so a test can switch language and read
// the strings at once. loadLang.test.ts takes a fresh copy of the module to see the on-demand loading itself.
import { DICT as LOADED, LANGS, loadLang, type Key, type Lang } from "./index";

await Promise.all(LANGS.map(loadLang));

/** Every language's strings, all loaded by the line above: for tests that read a language directly. */
export const DICT = LOADED as Record<Lang, Record<Key, string>>;
