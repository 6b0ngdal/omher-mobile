// UI strings by key, in English, Korean, Japanese and Chinese. English is the source: every key lives in `en`, and
// the other three carry the same keys with the same `{slots}` (i18n.test.ts). On a first run (no `omher.lang` and
// not onboarded yet) the language comes from the system's preferred languages and is saved; after that it comes
// from `omher.lang`, which Settings › General › Language (and the first-run card) writes through the store's
// setLanguage, so the app re-renders without a restart. literals.test.ts fails on new hard-coded English.
// Only English is in the first download: each other language is a chunk of its own (about 75 KB compressed) that
// main.tsx loads before the first screen and setLanguage loads before switching. A string of a language not loaded
// yet reads as English.
import { Fragment, createElement, type ReactNode } from "react";
import { readStored, saveStored } from "../lib/storage";
import { en } from "./en";

export type Lang = "en" | "ko" | "ja" | "zh";
export type Key = keyof typeof en;
export const LANGS: readonly Lang[] = ["en", "ko", "ja", "zh"];
/** The languages loaded so far, English always. */
export const DICT: Partial<Record<Lang, Record<Key, string>>> = { en };
const LOAD: Record<Exclude<Lang, "en">, () => Promise<Record<Key, string>>> = {
  ko: () => import("./ko").then((m) => m.ko),
  ja: () => import("./ja").then((m) => m.ja),
  zh: () => import("./zh").then((m) => m.zh),
};
const loading = new Map<Lang, Promise<void>>();
/** Fetch a language's strings once; English is always here. A failed load can be asked for again. */
export function loadLang(l: Lang): Promise<void> {
  if (l === "en" || DICT[l]) return Promise.resolve();
  let p = loading.get(l);
  if (!p) {
    p = LOAD[l]().then(
      (d) => {
        DICT[l] = d;
      },
      (e: unknown) => {
        loading.delete(l);
        throw e;
      },
    );
    loading.set(l, p);
  }
  return p;
}
export const LANG_KEY = "omher.lang";
/** Each language in its own words, for the picker. */
export const LANG_NAMES: Record<Lang, string> = { en: "English", ko: "한국어", ja: "日本語", zh: "中文" };
/** The BCP 47 tag for `<html lang>` and dates: zh is Simplified Chinese. */
export const LANG_TAG: Record<Lang, string> = { en: "en", ko: "ko", ja: "ja", zh: "zh-CN" };

/** The first of the system's languages omher speaks (any `zh-*` is zh), else English. */
export function detectLang(prefs: readonly string[] | undefined): Lang {
  for (const p of prefs ?? []) {
    if (typeof p !== "string") continue;
    const base = p.toLowerCase().split(/[-_]/)[0];
    if (LANGS.includes(base as Lang)) return base as Lang;
  }
  return "en";
}

type Store = Pick<Storage, "getItem">;
function browserPrefs(): readonly string[] | undefined {
  try {
    if (typeof navigator === "undefined") return;
    if (Array.isArray(navigator.languages) && navigator.languages.length) return navigator.languages;
    if (navigator.language) return [navigator.language];
  } catch {
    // Embedded browsers can hide language preferences just like storage.
  }
}

function pickLanguage(store: Store | undefined, prefs: readonly string[] | undefined): { lang: Lang; save: boolean } {
  const read = (key: string) => {
    if (store) return store.getItem(key);
    if (typeof window !== "undefined") return readStored(key);
  };
  try {
    const saved = read(LANG_KEY);
    const lang = LANGS.find(l => l === saved);
    if (lang) return { lang, save: false };
    if (saved !== undefined) {
      const onboarded = read("omher.onboarded");
      if (onboarded === "1") return { lang: "en", save: false };
      return { lang: detectLang(prefs), save: onboarded !== undefined };
    }
  } catch {
    // The browser may refuse getItem even when it exposes localStorage.
  }
  return { lang: typeof window === "undefined" ? "en" : detectLang(prefs), save: false };
}

/** The language to show: `omher.lang` when it names one; else on a first run only (not yet onboarded) the system's
 *  language; an install that already ran without choosing one stays English. */
export function readLang(store?: Store, prefs: readonly string[] | undefined = browserPrefs()): Lang {
  return pickLanguage(store, prefs).lang;
}

/** readLang, and a language picked from the system on first run is saved, so it outlives the first-run card. */
function bootLang(): Lang {
  const { lang, save } = pickLanguage(undefined, browserPrefs());
  if (save) saveStored(LANG_KEY, lang);
  return lang;
}

let current: Lang = "en";
export const lang = (): Lang => current;
/** The current language as a locale tag, for `toLocaleDateString` and friends. */
export const locale = (): string => LANG_TAG[current];
/** Switch the language for strings read from now on and tell the page (`<html lang>` picks the CJK glyphs). The
 *  store's `setLanguage` calls it and then re-renders. */
export const setLang = (l: Lang) => {
  current = l;
  if (typeof document !== "undefined") document.documentElement.lang = LANG_TAG[l];
};
setLang(bootLang());

/** `t("plans.of", { bot: "Kami" })`: the string for `key` in the current language, its `{slots}` filled. */
export function t(key: Key, vars?: Record<string, string | number>, l: Lang = current): string {
  const s = DICT[l]?.[key] ?? en[key];
  return vars ? s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m)) : s;
}

/** `t` for a sentence that holds markup: each `{slot}` takes text or an element (`<code>`, a link), so the
 *  translation keeps its own word order. */
export function tx(key: Key, vars: Record<string, ReactNode>, l: Lang = current): ReactNode {
  const parts = (DICT[l]?.[key] ?? en[key]).split(/\{(\w+)\}/g);
  return createElement(
    Fragment,
    null,
    ...parts.map((p, i) => (i % 2 === 1 ? createElement(Fragment, { key: i }, p in vars ? vars[p] : `{${p}}`) : p)),
  );
}

/** "Slack, Discord and Telegram" in the current language (English without the serial comma, as omher writes it). */
export function listText(items: string[], l: Lang = current): string {
  return new Intl.ListFormat(l === "en" ? "en-GB" : LANG_TAG[l], { type: "conjunction" }).format(items);
}
