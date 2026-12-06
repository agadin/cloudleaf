# Cloudleaf AI module (`frontend/cloudleaf-modules/ai`)

Server side: `worker/src/ai/` (`aiApp`, routes under `/api/cloudleaf/ai/*`).

## Module keys used (`index.cjs` → `moduleImports`)

| Key | File | Export shape |
|---|---|---|
| `sourceEditorExtensions` | `extension.ts` | `export const extension = (options) => Extension` |
| `mainEditorLayoutModals` | `components/ai-command-controller.tsx` | `export default` component (AI command popup; registers commands in `CommandRegistryProvider`) |
| `pdfLogEntryHeaderActionComponents` | `components/fix-error-button.tsx` | `export default` component, props `{ logEntry, id }` |
| `settingsModalEditorTabSections` | `components/settings-section.tsx` | `export default` hook `() => SettingsSection \| null` |
| `editorFloatingMenuActions` | `components/floating-menu-action.tsx` | `export default` component |
| `railEntries` | `components/chat/rail-entry.tsx` | `export default` `RailElement` (key `cloudleaf-ai-chat`, icon `smart_toy`) |

All six keys already exist in `frontend/web/config/settings.cloudleaf.js` (`railEntries` is appended after Overleaf's own rail tabs by `rail.tsx`). No other frontend files are touched.

## Features

- **Inline ghost text** (`extension.ts`): starts 400 ms after typing stops (only for `input.type` transactions). Any keystroke or cursor move
  cancels the pending timer and aborts the in-flight fetch (`AbortController`). Results are kept in a client LRU (200 entries).
  - Keys: **Tab** accepts the suggestion. It defers to the autocomplete popup when that is open. **Esc** dismisses. **Mod-→** accepts one word. **Alt-\\** triggers manually and works even when mode is Off. **Mod-K** opens the AI command popup.
  - Typing the characters the suggestion shows keeps the rest of the suggestion visible.
  - Auto-trigger needs an empty selection, nothing after the cursor except closing `)}]$`, and no open autocomplete popup.
- **Mode**: Off / Code & math only (the default) / Everywhere. It is stored server-side (`aiInlineMode`, `/api/cloudleaf/settings`, Settings → AI) and cached in localStorage under `cloudleaf.ai.inlineMode` (`settings-store.ts`).
  - "Code & math only" covers math (`$…$`, `\(…\)`, `\[…\]`, `$$`, and the align/equation/gather/… family), tabular/array, TikZ/pgfplots, the preamble, and macro definitions (`\newcommand`, `\def`, `\DeclareMathOperator`, …).
  - Detection uses the Overleaf lezer tree first (`tree-context.ts`: `$MathContainer`, `EquationEnvironment`, `TabularEnvironment`, `NewCommand`/`Def`, `$Environment` names). It falls back to the regex/stack scanner in `shared/context-detector.ts`, which has unit tests.
- **Context sent**: about 40 lines before and 10 after the cursor, plus user macros and `\usepackage` names. Macros are collected from every doc opened this session, because they usually live in main.tex. The total is trimmed to ≤ 1.5k tokens (`shared/latex-context.ts`), and the Worker trims again.
- **Command popup**:
  - Presets: "Make this a table", "Convert to align", "Fix this", or a free-form instruction. It works on the selection, or at the cursor when nothing is selected.
  - The result streams in over SSE. The popup then shows a line diff with **Accept / Reject / Try again**.
  - Accept applies the change as a normal CodeMirror transaction (`userEvent: input.ai`), so it goes through OT. If the text changed in the meantime, the popup either relocates it or refuses to apply.
- **Fix with AI** (log pane, error entries only):
  1. Opens the file named in the log entry (`findEntityByPath` + `openDocWithId`, then waits for the editor).
  2. Sends the error plus 20 lines before and 10 after the error line.
  3. Shows the minimal line patch as a diff.
  4. Before applying the patch, it checks that those lines are unchanged.
- **429 handling**:
  - Inline suggestions pause for `retryAfter` and show a short "rate-limited" notice as ghost text.
  - The popup and the fix button wait out the limit with a visible countdown (up to 90 s total), then show an error.
- **Settings → Editor → "AI assistant"**: a mode dropdown and a usage meter (`GET /usage`) showing today and this month: tokens in/out, estimated $, requests, cache hits, and rate-limited counts.

## AI chat panel

A rail tab named "AI assistant" sits next to the file tree, search, review and chat tabs. Overleaf's command palette (Mod-P) can also open it with "AI: Open chat panel".

- **Server**: `POST /api/cloudleaf/ai/chat` streams SSE `ChatEvent`s: `start`, `thinking`, `delta`, `done` or `error`. It uses the smart model (`deepseek-v4.1-flash`) with `reasoning_effort: "low"` and up to 4096 output tokens.
  - The reasoning deltas are never forwarded. They only trigger a "Thinking…" indicator.
  - The user turn is stored only after the model accepted the request, so a 429 retry doesn't store it twice.
- **Limits and usage**: per-user 12/min, plus the shared account window of 19/min across chat, command and fix (the model's limit is 20 rpm). Usage is recorded as kind `chat` in `ai_usage` and appears in the usage meter.
- **History**: stored per project in D1 (`worker/migrations/0700_ai_chat.sql`).
  - `GET /chats?projectId=` lists chats. `GET /chats/:id` returns one chat.
  - `DELETE /chats/:id` deletes one chat. `DELETE /chats?projectId=` clears the project's chats.
  - The panel reopens the latest chat. It has New chat, a history list with per-chat delete, and Clear all.
- **Context chips** (toggle state is kept in localStorage `cloudleaf.ai.chatChips`):
  - **Current file**: sent whole up to 40k characters, otherwise a window around the cursor. A `<<CURSOR>>` marker shows the cursor position. The Worker adds line-number gutters and trims the file to about 5k tokens.
  - **Selection**: shown only when text is selected.
  - **Project outline**: built server-side from the live ProjectDO docs (headings, `\input` and `\include`, `.bib` entry counts).
  - **Compile errors**: from the compile context's `logEntries.errors`. The chip shows only when there are errors.
  - **@file references**: typing `@` opens a file-path autocomplete. The Worker resolves `@path` from the live docs, matching the exact path first, then the basename.
- **Rendering**: `shared/markdown.ts` parses the answer into an AST, which React renders as text nodes. No HTML from the model is ever injected, and only `http(s)`/`mailto` links are allowed. LaTeX code blocks get light syntax colouring.
- **Code-block actions**: **Insert** (at the cursor), **Replace** (the selection), **Apply as diff**, and **Copy**. Apply as diff picks its target in this order:
  1. the selection;
  2. the `lines=A-B` range the model names in the fence info (```` ```latex lines=12-18 ````), used only when the answer was about the file that's open now;
  3. a region located by anchoring the block's first and last lines (`shared/apply-block.ts`).

  It then shows the existing `AiDiffView` before you accept. All edits are CodeMirror transactions (`userEvent: input.ai`), so they go through OT and undo.
- **Styles**: injected once from `components/chat/styles.ts`. They use Overleaf's themed tokens and the accent variables, so the Cloudleaf orange theme applies.

## Command palette integration

- Command palette: `use-command-registry-source.tsx` now lists every registered command whose id starts with
  `cloudleaf-` (patch 5 in `frontend/PATCHES.md`), so `cloudleaf-ai-{command,table,align,fix}` appear under their
  "AI: …" labels; `command-palette` is enabled in `worker/src/pages/defaults.ts`. No file of this module was changed;
  it compiles as-is in the production webpack build (`modules by path ../cloudleaf-modules/ai/ 40 KiB 9 modules`).

## Background: what the command palette needed

1. **Command palette**: Overleaf's `use-command-registry-source.tsx` only lists a fixed allow-list of command ids, and the palette is gated by the `command-palette` split-test flag. Our ids (`cloudleaf-ai-command`, `cloudleaf-ai-table`, `cloudleaf-ai-align`, `cloudleaf-ai-fix`) are registered, but they will appear in the palette only after two changes:
   - Add an `{ label: 'AI', actions: [those ids] }` group to the `elements` list, or include every id that starts with `cloudleaf-ai-`.
   - Enable `command-palette` in `ol-splitTestVariants`.

   Until then, Mod-K and the floating-menu button open the popup.
2. Optional style polish: `.cl-ai-ghost` is styled with `EditorView.baseTheme` and needs no stylesheet.

## Files

- `shared/*.ts`: pure TS shared with the Worker (protocol types, context detector, context trimming, output cleaning, line diff). The Worker imports these through `worker/src/ai/shared.ts`.
- `api.ts`: fetch client (sends the CSRF header, parses SSE, retries after 429).
- `editor-registry.ts`: the active `EditorView` and docId, used by components outside the editor tree, plus the project macro cache.
