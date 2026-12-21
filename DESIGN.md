# Contribute to the Bongdal Pocket phone view

Start with one task, such as reopening a chat after a disconnect. Capture the same state at 390px, 699px and 700px. The first two use `.window.narrow`; the last is a desktop control. A narrow window is not proof of touch input, a phone connection or permission to run a command. Keep those conditions separate.

## Before submitting a phone change

1. Reuse desktop type, colour, icon and shape tokens. If content does not fit, move secondary detail into a sheet before shrinking text. Check the size floors and role limits below.
2. Keep the visible control compact and enlarge the hit area, not its fill. Test adjacent controls at their edges. Verify keyboard focus and that the on-screen keyboard does not cover the composer.
3. Check light and dark themes with long labels in English, Korean, Japanese and Chinese. Compare the same state on a wide viewport; revert unintended desktop differences.
4. In a source checkout, run `pnpm exec vitest run src/theme/phone.test.ts src/theme/phoneLook.test.ts`. Review the affected browser cases below as well. A passing style check cannot establish reachability on a physical phone.

For a regression, report the smallest reproducing width, theme, input method and expected state. Use synthetic content. See the [system boundaries](docs/OMHER-BOUNDARY.md) before changing an action rather than its layout.

## Scope and baseline

The desktop's computed values are the starting baseline, overridden only where the owner decided otherwise for the phone. Neither a reference app nor a mock-up is a standard.

Keep desktop output identical when changing the phone:

1. Put phone rules under `.window.narrow` (or `:root[data-narrow="true"]` for portals on `<body>`).
2. When a shared desktop rule overrides a phone rule, scope the shared rule to `.window:not(.narrow)` so desktop computed values do not move (for example, the light Settings `.mseg` rule in `src/settings/settings.css`).

## Owner decisions for the phone

These rules override desktop parity on a phone:

- **Dense and readable, the desktop's sibling (2026-12-06).** Phone type and margins match the desktop's hand while showing as many lines as readability allows, replacing the earlier "type a step larger than the desktop" bundle (13/13/14/15/17/20/28px, chat 16px on 26px). [`src/theme/phone.test.ts`, `e2e/phone-density.spec.ts`]
- **No grey filled boxes at rest.** Do not draw grey pills, grey square buttons, or grey fills on segmented tracks (`.mseg`, `.tk-seg`), search fields (`.search-f`), plain secondary buttons (`.btn`, in the window and in `<body>` portals), always-visible touch drawer `⋯` buttons (`.bot-more`), the remote folder picker's buttons, pinned chat questions, chat step arrows, or the chat header's model button. Draw plain text or icons over the page, or use a hairline outline (`box-shadow: inset 0 0 0 1px var(--line)`). Press tints and chosen-state indicators remain. Every phone-only look override must appear in `ALLOWED` in `src/theme/phoneLook.test.ts` with its reason. [`src/theme/phoneLook.test.ts`, `e2e/phone-fills.spec.ts`]
- **The drawer's GitHub chip is the desktop's filled pill (2026-12-06).** `.tk-gh-chip` is drawn by the desktop's rule alone: 22px tall, `--r-full`, `--raise` fill (`src/sidebar/sidebar.css`), reached through a transparent 44px ring (`src/app/phone-touch.css`). [`src/theme/phoneLook.test.ts`]
- **No 44px filled squares.** Keep filled controls at desktop size (26, 30, or 36px) and catch the finger with a transparent 44px touch ring (`src/app/phone-touch.css`). On every bot row in the drawer, `⋯` stays at desktop size inside a 44px touch ring at the row's end (`src/sidebar/sidebar.css`). [`src/theme/phone.test.ts`, `e2e/narrow-audit.spec.ts`]
- **Pill switches only, with no glass or extra rounding.** Do not add frosted glass, translucency, or extra border radii. Switches (`[role="switch"]`, `.pg-tog`, `.acc-switch`) are the exception and use pill ends (`--r-full`) on a phone. [`e2e/phone-fills.spec.ts`]
- **Settings row layout (2026-12-06).** A control sits on its title's line, as on the desktop, while the label keeps a 200px measure (120px for a title without a description line under it), and wraps under the title from the row's left edge when it does not (`src/settings/settings.css`). A switch, a two-option choice, and a short button or value stay beside the title. Two buttons, a long value, and a choice of three or more span under it (`flex: 1 1 100%`). [`e2e/phone-fills.spec.ts`]
- **Arrangement opened (2026-12-06).** Where moving a control or folding a bar shows more content inside the phone's navigation model (drawer, full-screen panel, bottom sheet), the phone rearranges it. Layer 3 lists each case.
- **Fields: the 16px floor is for iOS only (2026-12-06).** Only iOS Safari zooms the page for a focused field under 16px, so the floor sits inside `@supports (-webkit-touch-callout: none)` (`src/app/app.css`, covering both the window and portals). On every other phone, a field reads at its own token size, and the message bar's field reads at `--fs-msg`. [`src/theme/phone.test.ts`]
- **A row a finger does not tap takes the desktop's row height (2026-12-06).** Information lines, key-value rows, detail lines, and log lines have no 44px floor. Only tapped rows hold the 44px hit floor (`button.ew-ss`, `.pn-row.link`, `.tk-row`, `.tk-me-fold` in `src/app/phone-panel.css`).
- **Reading defaults.** Sentence text never drops below 13px. A mark beside text (a time, a count, a key, a caption) is 12px. Chat body text is 14px on a 22px line (Text size medium 15px on 24px, large 16px on 26px). Default chat bubbles are `open`. [`e2e/phone-read.spec.ts`, `e2e/narrow-type.spec.ts`]
- **The phone follows OMHER Desktop 1.3.6 (2026-12-17).** The desktop a phone takes its look from is the official app as it ships (`rlaope/oh-my-hermes`, `apps/omher` at `omher-v1.3.6`), while this repository's desktop view stays the 1.2.8 it was built on. A phone takes 1.3.6's colours (`src/app/app.css`, below), its display face for titles and the drawer's wordmark, its raised 16px message card with a disc send, your bubble's hairline rim, the drawer's caption weight, round counts and soft foot line, Settings' 12px groups, the plan graph's colours and the pages' raised ask box (`src/app/phone-desktop.css`). The phone keeps its own sizes, floors, 44px rings and the no-grey-fill rule above. [`src/theme/tokens.test.ts`, `src/theme/phoneLook.test.ts`, `e2e/narrow-desktop-chrome.spec.ts`]
- **Run graph.** On a phone panel, the run graph (`src/runs/RunGraph.tsx`) draws one stage per row and scales to fit the panel width down to two thirds of its size. [`e2e/narrow-runs.spec.ts`]

## Three layers

### 1. Sizes: one phone bundle

`src/theme/tokens.css` holds the only rules that resize omher for a phone: five rules covering the base bundle, the two Text size steps of a chat, caption tracking for scripts without case, and the run graph drawing (`.bv`). [`src/theme/phone.test.ts`]

Each of the five targets both the window and the page:

```css
.window.narrow,
:root[data-narrow="true"] { … }
```

`.window.narrow` is the app's window under 700px. `:root[data-narrow="true"]` is the page while that window is narrow (`src/main.tsx` sets it while the window is under 700px, and the desktop window never drops below 900px, so desktop never receives it). The second selector covers portals rendered on `<body>` (dialogs, sheets, confirms, toasts, viewers) so one bundle sizes the entire phone UI. [`e2e/phone-density.spec.ts`]

| Token | Desktop | Phone | Why |
| --- | --- | --- | --- |
| `--fs-2xs` / `--lh-2xs` | 11px / 16px | 12px / 16px | A mark beside text (time, count, key, caption), raised to the phone mark floor |
| `--fs-xs` / `--lh-xs` | 12px / 18px | 13px / 18px | The smallest sentence (row subtitle, description, hint), raised to the phone sentence floor |
| `--fs-sm` / `--lh-sm` | 13px / 20px | 13px / 20px | Row text and button words, matching desktop |
| `--fs-md` / `--lh-md` | 14px / 22px | 14px / 22px | Body text, matching desktop |
| `--fs-lg` / `--lh-lg` | 16px / 24px | 16px / 24px | Titles and names, matching desktop |
| `--fs-xl` / `--lh-xl` | 20px / 28px | 20px / 28px | Headings, matching desktop |
| `--fs-2xl` / `--lh-2xl` | 28px / 36px | 28px / 36px | Display numbers, matching desktop |
| `--fs-msg`, `--lh-msg` | 13px, 1.55 (medium 14px, large 15px at 1.6) | 14px, 22px (medium 15px / 24px, large 16px / 26px) | Chat reads one Text size step above desktop, aligned to the 2px line grid |
| `--caption-tracking` | 0.07em | 0.07em (0 under `:lang(ko)`, `:lang(ja)`, `:lang(zh)`) | Letter spacing spreads capitals and is disabled for scripts without case |

The two rules a phone token may differ by:

1. **The floors.** A phone raises only what the desktop sets below its floors: 11px to 12px for marks, and 12px to 13px for sentences, each keeping the desktop's line height. Every other size and line-height token equals `:root`.
2. **Chat, one step up.** Chat body text takes the desktop's next Text size step (13, 14, 15px becomes 14, 15, 16px) because 14px is the smallest comfortable size for Korean body text on a phone.

Two steps share 13px on a phone. A row's name (`600`, `--ink`) and the line under it (`400`, `--quiet` or `--muted`) separate by weight and ink, matching the desktop hierarchy.

A mark is a time, a count, a badge, a key hint, a status word, a caption, a chip's label, and code or terminal output. Anything read as a clause is a sentence and stays 13px or larger, so any sentence the desktop sets at `--fs-2xs` takes `--fs-xs` under `.window.narrow`. A mark the desktop sets off the scale (10px to 11.5px) takes the mark's own token, `--fs-2xs`, the same way, and a sentence or label it sets off the scale (11.5px or 12.5px) takes `--fs-xs`: the Details head's Edit button and identity line read 12px on a phone (`.details-edit`, `.details-id span` in `src/app/app.css`).

The run graph drawing (`.bv`) keeps desktop type on a phone, raised only to 13px on an 18px line for its two smallest steps, and scales down to no less than two thirds of its natural size to fit the panel width. [`e2e/narrow-runs.spec.ts`]

A phone rule outside the bundle sets `font-size` in three cases only: an iOS input's 16px floor (inside `@supports (-webkit-touch-callout: none)` in `src/app/app.css`), chat messages and composer input (`--fs-msg`), and a small size lifted onto the phone scale (a sentence from `--fs-2xs` or off the scale to `--fs-xs`, or an off-scale mark to `--fs-2xs`). The test accepts exactly five values: `var(--fs-msg)`, `max(16px, var(--fs-md))`, `max(16px, var(--fs-msg))`, `var(--fs-xs)` and `var(--fs-2xs)`. One older rule sits outside them and is listed in `KNOWN` for its owner: `.cm-recall` at `var(--fs-md)` in `src/app/phone-panel.css`. The two title rules described below are listed in `TITLES`. [`src/theme/phone.test.ts`] Any phone rule that sets `line-height` uses its size's own `--lh-*` token.

Two titles the desktop sets off the scale take the scale's nearest step on a phone, rounded up because a phone never sets text smaller than the desktop (rule 1 above): a head's 13.5px title (`.head-title` in `src/app/app.css`, the board's `.kb-head-title` and a sheet's `.upd-dlg-t`) reads `--fs-md`, 14px, and the bot page's 18px name (`.be-name b` in `src/settings/settings.css`) reads `--fs-xl`, 20px. The desktop keeps 13.5 and 18px. Both rules sit in `:where()` so the Hermes palette, which sets its own larger sizes for them (15.5 and 21px in `src/theme/hermes.css`), keeps those on a phone. `src/theme/phone.test.ts` admits these two values for these two rules only (`TITLES`), and `e2e/phone-density.spec.ts` admits no size off the bundle.

The terminal keeps the user's **Settings > Terminal** value. With no stored value, a phone starts at the desktop's `13px` font size and a `1` line height instead of the desktop's `1.2` (`TERM_PHONE_DEFAULTS` in `src/sessions/term/settings.ts`, used while the viewport is under 700px). At 360x800 with the 44px phone key dock, that shows at least 34 rows by 41 columns (36 by 45 at 390x844). [`src/theme/measures.test.ts`, `e2e/phone-density.spec.ts`]

### 2. Parts: what a role may change

Each part keeps its desktop look unless an owner decision overrides it (outlined controls instead of resting grey fills, or pill switches). A role changes only the properties listed below.

| Role | Examples | On a phone |
| --- | --- | --- |
| Filled control | `.btn`, `.ui-ib`, composer send and attach, model button | Drawn at desktop size (26, 30, or 36px) with a transparent 44px touch ring (`src/app/phone-touch.css`). Plain secondary buttons and the header model button drop the resting grey fill. |
| Outlined control | `.search-f`, `.mseg`, `.tk-seg`, plain `.btn` | No resting grey fill. Outlined with `box-shadow: inset 0 0 0 1px var(--line)` where a boundary is needed. |
| Switch | `[role="switch"]`, `.pg-tog`, `.acc-switch` | Pill ends (`--r-full`). |
| One-line tapped row | Menu item, segment choice, tab, pressed list row | 44px tall hit floor with no resting fill. |
| Two-line row | Bot row, thread row, panel list row, provider row | Two 18px lines plus 6px padding above and below, totaling 48px (`src/sidebar/sidebar.css`, `src/app/phone-panel.css`). |
| Row nobody taps | Fact, key-value row, schedule line, log line | Desktop row height with no 44px floor. |
| Card or Settings row | `.st-row`, `.pn-run`, `.pn-row`, `.au-row`, `.bot-card` | The desktop's padding (`.st-row` 9px vertical, 12px horizontal); no phone rule pads a Settings row. At least 44px when interactive. [`src/theme/measures.test.ts`] |
| Header | `.head`, `.pg-head`, `.tk-head`, `.pn-bot-head`, `.side-top`, session head | 48px one row (`src/app/app.css`, `src/app/phone-panel.css`, `src/sidebar/sidebar.css`, `src/sessions/phone-head.css`), aligned on the screen's 12px side padding. |
| Text | Every role | Desktop rule's size token at its phone value. |
| Field | `.field`, `.search-f`, composer, terminal line field | 44px row height (`src/chat/phone.css`, `src/sessions/term/term-keys.css`), text at its own token size (`--fs-msg` in the composer), 16px floor on iOS only. |

Spacing follows the desktop 4px grid with a 2px half step and 1px hairlines.

| Measure | Phone | Desktop |
| --- | --- | --- |
| Screen side padding (chat column, page body, panel body) | 12px | 16 to 28px |
| Header and panel head height | 48px | 52px |
| Panel tab row, Settings tab row, search field | 44px | Pointer size |
| One-line tapped row height | 44px | 24 to 44px |
| Two-line row vertical padding | 6px (48px total) | 8px |
| Card and Settings row padding | Desktop value (`.st-row` 9px 12px) | `.st-row` 9px 12px |
| Gap above a section (including caption) | 12px | 6 to 16px |
| Gap between a caption and its group | 4px | 6px |
| Gap between chat messages | 12px | 18px |
| Gap between blocks in a message / list items | 8px / 4px | 8px / 2px |
| Your bubble padding | 8px 12px | 8px 12px |
| Air under header before first message | 8px | 18px |
| Air between last message and message bar | 16px | 20px |
| Message bar at rest | 46px, one row (`--bar-h: 46px`, `src/chat/phone.css`) | One row |
| Air under message bar | 8px, or safe area when larger (`--bar-air`) | None |
| Terminal dock at rest | 44px key bar (`.term-keybar`, 45px with top border, 89px with line field open) | None |
| Terminal key | 30px drawn (`--ctl-md`), 44px minimum width, 8px gap, 45px touch ring | None |
| Terminal padding | Half the Settings value (8px 3px 4px 8px at default 16px, `src/sessions/sessions.css`) | Settings value |
| Drawer foot at rest | Two 44px rows (93px measured, 101px bottom chrome including 8px air) | None |

The 46px message bar holds a 44px row inside a 1px card rim. Its 26px controls sit 9px from the field and 18px apart (`--ring` in `src/chat/phone.css`) so no two 44px touch rings overlap.

### 3. Arrangement: what a phone moves

A phone rearranges the screen in these cases only:

1. The sidebar becomes a drawer opened by the menu button.
2. The side panel becomes a full-screen overlay.
3. A popover taller than half the screen opens as a bottom sheet over a scrim. So does a short popover drawn in place that would end below the visible screen, such as New terminal from low in the drawer. [`e2e/phone-sheet.spec.ts`, `e2e/phone-first-task.spec.ts`]
4. **Settings rows.** Controls sit on the title's line while the title keeps 200px, otherwise below it. Choices of three or more always sit below the title and span the row. [`e2e/phone-fills.spec.ts`]
5. **Single-row message bar.** `[+] [field] [mic] [send]` stays on one 46px row (field 44px at `--fs-msg`).
   - The bot chat's model picker stays in the header (`src/chat/parts/Header.tsx`, `src/chat/phone.css`). When tight, the bot name truncates first (keeping at least 44px), and the model label truncates only past 60% of the row without running under its chevron.
   - A thread header shows the bot name (capped at 28% width) and the thread title on up to two lines (13px on 18px). Tapping the title toggles full expansion (`aria-expanded` in `src/threads/ThreadChat.tsx`).
   - A thread's model picker appears on a 44px strip above the composer row only while the composer has focus (`.window.narrow .composer:focus-within > .cm-bar`), keeping the resting bar at 46px.
   - The prompt recall button (`composer-history` in `src/chat/parts/Composer.tsx`) sits beside the composer when needed so phone users can recall the previous message without an Up arrow key.
   - Copy and read-aloud actions under an answer stay at 22px icons inside 44px-wide unfilled boxes.
6. **Single-row terminal dock.** Keys render at 30px (`--ctl-md`) with 45px touch rings in a 44px bar. A pinned Keyboard toggle (`term-ime-toggle` in `src/sessions/term/TermKeys.tsx`) opens the 44px line input row and soft keyboard on demand. Find (`session-term-find`) sits at the end of the key row.
7. **Single scrolling drawer.** Between the 48px brand header and the 101px two-row foot (four navigation tabs plus any waiting update pill, and the "me" row with the PC status and usage marks), `.side-scroll` scrolls as one list (`src/sidebar/Sidebar.tsx`, `src/sidebar/sidebar.css`). There is no resize drag handle between bots and terminals on a phone, and the dock shows only bots scrolled out of view (`src/sidebar/dockState.ts`). [`e2e/phone-density.spec.ts`, `e2e/narrow-audit.spec.ts`, `src/sidebar/dockState.test.ts`]
8. **Tasks headers and switches without clipped segments.** The Tasks header stays on one 48px row when the scope switch fits beside the title (Korean at 360px) and folds cleanly onto a second row via `data-fold` (`src/tasks/TasksPage.tsx`, `src/app/phone-panel.css`) when four English segments would clip. Switches in toolbars or dashboard bars wrap whole segments onto full rows rather than scrolling sideways. In Repository view, `.tk-sub` places the inline search input (`.tk-search`, `data-testid="tasks-search"`) beside the source switcher. [`e2e/phone-density.spec.ts`]

There is no phone-only bottom tab bar, rail, glass surface, or separate card shape.

## What a first screen holds

Density floors are verified by `e2e/phone-density.spec.ts` using `e2e/density-probe.ts` against the mock bridge, in the dark theme, at 360x800 and 390x844 in Korean and English. The floors below are the Korean targets; English has its own Tasks header targets. `firstRowY` is the top edge of the first list row under the top bars (`firstTextY` when a view has no list), `rowsVisible` and `linesVisible` count wholly visible rows and text lines in the first viewport, and `topBar` is the bottom of the top bars. Every screen also has no sideways scroll and uses only the bundle's text sizes, and the chat, thread, terminal, and panel headers are one 48px row. The table lists the main screens; `TARGETS` in the spec holds every screen.

| Screen | 360x800 floor | 390x844 floor |
| --- | --- | --- |
| Drawer | `firstRowY <= 300` (with mode tabs and workspace links above bots), `rowsVisible >= 4`, bot rows 48px tall and 2px apart, bottom chrome 99 to 102px | Same |
| Chat | `rowsVisible >= 8`, `linesVisible >= 55`, message bar 46px | `rowsVisible >= 8`, `linesVisible >= 58`, message bar 46px |
| Chat, keyboard up | `linesVisible >= 38`, composer above the keyboard (lifted via `--vv-bottom`) | `linesVisible >= 40` |
| Thread | `firstTextY <= 60` | Same |
| Terminal | Grid `>= 34 rows by 41 cols`, key bar 44px, dock 45px | Grid `>= 36 rows by 45 cols`, key bar 44px, dock 45px |
| Panel, Details | `firstRowY <= 256`, tab row 44px, a Details row `<= 48px` | Same |
| Panel, Terminal | `firstRowY <= 140`, `rowsVisible >= 4` | Same |
| Run graph | `firstRowY <= 607`, `rowsVisible >= 3`, `linesVisible >= 58` | `firstRowY <= 634`, `rowsVisible >= 3`, `linesVisible >= 60` |
| Run node | `linesVisible >= 39` | `linesVisible >= 40` |
| Tasks, Me / GitHub / Items | `topBar <= 49` (Korean) / `<= 97` (English) | Same |
| Tasks, Repository | `topBar <= 97` (Korean) / `<= 141` (English) | Same |
| Settings, General | `firstRowY <= 180`, `rowsVisible >= 4`, `linesVisible >= 30` | `firstRowY <= 180`, `rowsVisible >= 4`, `linesVisible >= 33` |
| Settings, Agents | `firstRowY <= 180`, `rowsVisible >= 14` | `firstRowY <= 180`, `rowsVisible >= 15` |

## The bar a change must meet

| Measure | Bar | Held by |
| --- | --- | --- |
| Sentence text | 13px or larger. On a phone, 12px is allowed only for marks (desktop 11px and 12px). | `src/theme/phone.test.ts`, `e2e/narrow-type.spec.ts` |
| Text contrast | 4.5:1 for text and 3:1 for edges, dots or focus rings (WCAG 2.2 AA). See [Colour on a phone](#colour-on-a-phone). A 12px mark in `--quiet` never sits on `--raise2` (4.27:1), using `--muted` instead. Amber warnings use `--needs-text`, Where-row timestamps on `--selected` use `--muted`, and GitHub labels mix 35% of the label colour into `--ink` so every label colour reaches 4.5:1 on its tint (`src/app/phone-panel.css`). | `src/theme/tokens.test.ts` |
| Touch target | 44px for every interactive control, with no overlapping rings | `e2e/narrow-audit.spec.ts` |
| Field | 16px or larger on iOS only (`@supports (-webkit-touch-callout: none)` in `src/app/app.css`) | `src/theme/phone.test.ts` |
| Text fit | No clipped or overlapping text and no horizontal page scroll in Korean and English at 360px | `e2e/phone-density.spec.ts` |
| Parity | Desktop computed values stay unchanged outside layers 1 to 3 and owner phone overrides | `e2e/narrow-desktop-chrome.spec.ts` |
| Density | Meets every first-screen floor in the table above | `e2e/phone-density.spec.ts` |
| Phone look overrides | Every phone-only look override is listed in `ALLOWED` with its reason (no resting grey boxes, pill switches) | `src/theme/phoneLook.test.ts`, `e2e/phone-fills.spec.ts` |
| Phone-only rules | Tracked per CSS file against `BUDGET`. Removals lower the budget in the same commit. See [Phone rule budgets](#phone-rule-budgets). | `src/theme/phone.test.ts` |

### Colour on a phone

A phone draws the desktop's colours. It changes one only where a desktop pair reads under WCAG 2.2 AA: 4.5:1 for text, 3:1 for a dot or an edge.

Two tokens in `src/theme/tokens.css` give status and board marks their own ink:

- `--danger-text` is `--danger` written as text (a failed check, a closed PR). Dark uses `var(--danger)`. Light uses `#a52f25`, darker than light's `--danger` (`#c0392b`), so it holds 4.5:1 on every surface and on its own 12% tint.
- `--amber` (`#d39b2a`) is the boards' mark for a card that waits on you in the Kanban layout. One value serves both themes.

The phone's colours live in `src/app/app.css`:

- **OMHER Desktop 1.3.6's colours.** Every colour rule of 1.3.6's `theme/tokens.css` (the base, light, each colour set in both themes, and Hermes), written under `:root[data-narrow="true"]` in the same order, so the sets and the light theme cascade on a phone as they do there: neutral charcoal-slate surfaces, the logo pink retuned so white ink keeps 4.5:1 on every stop, the needs, warning and pull-request marks, and each set's brand-tag gradient (`--g-mark`). These replace the earlier phone accent stops (`#cd3a89`, `#c54e53`), which 1.3.6's own stops make unneeded.
- **Hermes light status green.** Inside the phone's Hermes light rule, `--ok-text` is `var(--ok)`, because the default `--ok-text` reads 4.42:1 on its badge tint over Hermes' grey panel.
- **Placeholders.** A field's placeholder takes `--muted` where no rule of its own colours it. Chromium's default grey reads 3.8:1 to 4.3:1 on the Files, Settings and her fields.

`src/theme/tokens.test.ts` reads both stylesheets and checks every pair below in four cases: the default set (`omh`) in dark and light, and `hermes` in dark and light, each with the phone rules applied.

| Foreground | Background | Minimum |
| --- | --- | --- |
| `--ink`, `--body` | `--bg`, `--side`, `--raise`, `--raise2`, `--active-row`, `--bub-bot`, `--bub-me` | 4.5:1 |
| `--muted` | The same, without `--bub-me` (your bubble keeps the desktop tint, where default dark `--muted` reads 4.39:1) | 4.5:1 |
| `--quiet` | `--side`, `--bg` | 4.5:1 |
| `--link`, `--accent` | `--bg` | 4.5:1 |
| `--link` | `--bub-bot`, `--bub-me` | 4.5:1 |
| `--ok-text`, `--danger-text` | `--bg`, `--side`, `--raise`, `--grp-bg`, and the word's own 12% tint over `--bg` and `--side` | 4.5:1 |
| `--spin` | `--bg`, `--side` | 4.5:1 |
| `--on-accent` | `--a1`, `--a2`, `--a3` | 4.5:1 |
| `--ansi-0` to `--ansi-15` | `--bg`, `--bub-bot`, a code block (5% `--ink` over `--page`) | 4.5:1 |
| `--ok`, `--danger` (dots) | `--bg`, `--side` | 3:1 |
| `--a3`, dark only (a live dot) | `--bg` | 3:1 |

### Phone rule budgets

`BUDGET` in `src/theme/phone.test.ts` caps the phone-only rules outside the bundle, file by file. A change that removes rules lowers the number in the same commit. A new rule needs a reason a token, a role or an arrangement rule can't carry it, and that reason sits beside the number. Some of them:

| File | Budget | Reason |
| --- | --- | --- |
| `src/app/app.css` | 64 | The phone's colours where a desktop one reads under 4.5:1 (two rules), the Details head's marks at `--fs-2xs`, placeholders in `--muted`, and the panel, which covers the whole screen on a phone, drawn with no overlay shadow (so a framed row in it is no card inside a card), and a head's title on the scale's nearest step (14px) |
| `src/app/gate.css` | 1 | The gate's ssh error wraps evenly on a phone (`text-wrap: pretty`) so it never ends on a lone word |
| `src/app/phone-panel.css` | 206 | The Kanban board shows one column at a time under column tabs (`BoardView.tsx`), the ask box is a textarea (`kit.tsx`), a button the desktop outlines drops only its fill, the bottom shell's tab row stands the bar's height and a tab's name is drawn 44px so every ring there is whole, a worktree's folder line wraps where it does not fit, a row's status word and folder name sit at the mark floor, and a plugin or app card's state word keeps its status ink in the text token |
| `src/chat/chat.css` | 1 | Under reduced motion a phone keeps the jump pill's and the pinned question's fade |
| `src/items/items.css` | 1 | The waiting note reads in the amber text token (`--needs-text`): the desktop's light amber reads 4.42 on the page |
| `src/settings/accounts/accounts.css` | 2 | An account's meta lines read at the sentence size, and in light a pool's sign-in-again warning reads in the red text token (the desktop's `--usage-red` reads 4.15 on the group) |
| `src/settings/settings.css` | 32 | Among them: a row's tag at the mark floor, with the `!important` the desktop sets it with, and the bot page's name on the scale's nearest step (20px) |
| `src/settings/computer/computer.css` | 2 | The Computer page's status words read in the text tokens of their dots: in light, `--ok` reads 4.13 on the group and `--w4` 1.9 |
| `src/sidebar/sidebar.css` | 91 | Among them: in light the usage card's warning values and states read in the text tokens (the drawer's `--usage-red` and `--usage-amber` read 4.4 and 3.3 on white; the marks' rings keep them) |

A phone rule outside `src/theme/tokens.css` uses one of three selector forms:

| Target | Selector | Example |
| --- | --- | --- |
| Inside the window | `.window.narrow X` | `.window.narrow .head` |
| Inside a portal on `<body>` | `:root[data-narrow="true"] X` | `:root[data-narrow="true"] .nb-foot` |
| Both window and portals | `:is(.window.narrow, :root[data-narrow="true"]) X` | `:is(.window.narrow, :root[data-narrow="true"]) :is(input, textarea, select)` |

All three carry the same specificity weight before `X`, so source order resolves ties. Portals never restate token sizes already provided by the bundle.

### Recorded debt

By the owner's decision of 2026-12-12, the coloured side stripes and the accent outline below stay as they are. Each sits in a rule the desktop shares, so a phone draws it the desktop's way, and it is recorded here instead of overridden. The frontend draft guard reports exactly these lines; a change that removes one deletes its row.

| Where | Rule | What it marks |
| --- | --- | --- |
| `src/app/gotoPicker.css:153` | `.goto-row.active` | the go-to picker's chosen row (accent) |
| `src/chat/activity/activity.css:220` | `.act-step.fail` | a failed activity step (`--danger`) |
| `src/chat/cards/cards.css:33` | `.card.risky` | a risky action's card (`--danger`) |
| `src/chat/cards/cards.css:290` | `.card.risky:focus-within` | the same card while it holds focus |
| `src/elsewhere/panel.css:121` | `.pn-run.bad` | a failed run in the Terminal tab (`--danger`) |
| `src/files/files.css:381` | `.wf-callout` | a callout in a Markdown file (accent) |
| `src/items/items.css:55` | `.it-spin` | the items board's spinner, a ring the guard reads as an outline (amber) |
| `src/layout/layout.css:394` | `.kb-card[data-col="working"]` | a board card at work (accent) |
| `src/layout/layout.css:397` | `.kb-card[data-col="needs_you"]` | a board card that waits on you (`--amber`) |
| `src/peers/peers.css:188` | `.peer-fail` | a failed SSH connection (`--danger`) |
| `src/sidebar/sidebar.css:2138` | `.ai-row.active` | the chosen agent inbox row (accent) |
| `src/sidebar/sidebar.css:2270` | `.sr-item.active::before` | the chosen space in the rail (accent bar) |
| `src/threads/overview.css:287` | `.th-ov-card[data-state="needs_you"]` | a thread card that waits on you (`--amber`) |
| `src/threads/overview.css:290` | the same card in the light theme | (`#b87c0f`) |
| `src/threads/overview.css:294` | `.th-ov-card[data-state="running"]` | a running thread card (accent) |

### Checker waivers

The frontend detect check reads the rendered page. Two places waive one of its rules with `data-detect-ignore`, each for a reason the check cannot see. A change that removes the reason removes the waiver.

| Where | Waived | Why |
| --- | --- | --- |
| `.brand` in `src/sidebar/Sidebar.tsx` | `low-contrast`, `gradient-text` | The wordmark is the owner's logotype in the brand gradient (`--g-word`). WCAG 1.4.3 exempts a logotype from contrast, and the brand stays as drawn. |
| `ul.hm-list` in `src/home/HomePage.tsx` | `low-contrast` | Each row's divider is a 0.5px background image (`.hm-list > li + li` in `src/home/home.css`). The check reads the image's colour as the fill under the row's text and reports 4.10 and 4.37. On the page the text sits on `--grp-bg`: "Limited" in `--danger` reads 5.15 and the reset countdown in `--needs-text` reads 5.48. |

## Borrowing from another app

Compare by role rather than by screen. Record omher's value, the reference value, and how each meets the bars above. Adopt a reference value only when it meets the bars better, and apply it as a token or role rule so every screen benefits consistently. External design studies (such as the AGPL Doriterm comparison) inform design values only and never contribute code.
