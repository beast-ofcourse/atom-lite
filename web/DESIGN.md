# Web surface design system

Surface mode: **Operate**. The browser client is a task surface for the same
local agent as the terminal. This system is a deliberate replacement of the
earlier compact terminal-translation world: the browser surface now follows the
ChatGPT web interface — an achromatic, conversation-first workspace where the
transcript is the product and the chrome recedes.

The product truth is still Atom-lite: local-first runtime, tool cards,
approvals, workspace sessions, and terminal-configured light/dark. ChatGPT is
the visual and interaction reference, not a content template. No ChatGPT
branding, account surfaces, model picker, attachments, voice, or commercial
claims are copied.

## Research record

Decisions below came from the live `chatgpt.com` document and stylesheet tokens
(extracted 2026-11-16), plus measured community references:

- `chatgpt.com` live DOM and CSS custom properties: `--bg-surface-main`,
  `--bg-surface-sidebar`, `--message-user-surface`, `--composer-border`,
  `--composer-shadow`, `--sidebar-rail-width`, `--header-height`,
  `--label-primary`, `--label-secondary`.
- Refero Styles, "ChatGPT design system" (2026-02-14): `#f9f9f9` sidebar,
  `#ffffff` canvas, `#0d0d0d` ink, `#5d5d5d` secondary, `#8f8f8f` tertiary,
  `rgba(0,0,0,.1)` hairline, 10px control radius, 16px body.
- AI Web Style, "ChatGPT" (updated 2026-11-11): `#212121` dark canvas,
  `#181818` dark sidebar, `#2f2f2f` user bubble, `#ececec` dark text,
  `#b4b4b4` dark secondary, 32pt circular send, 18pt user bubble.
- Reverse-engineered ChatGPT sidebar structure: 260px expanded width, 52px
  rail/header height, 40px menu rows, 10px menu radius, 12px section headers,
  dated history groups (`Today`, `Yesterday`, `Previous 7 days`,
  `Previous 30 days`, then month-year), 6px item gutters.

Measured values from these sources shape the tokens below. Where the
Atom-lite protocol or accessibility forces a change, the fidelity contract
records the adaptation and its reason.

## Fidelity contract

Adopted from ChatGPT:

- 260px left sidebar, 52px header, hairline separators, no main-area border.
- Monochrome palette. Blue appears only on links and focus rings.
- User prompts as right-aligned soft-gray bubbles; assistant replies as
  unframed prose, never a bubble.
- 16px/1.75 prose, 14px UI, 12px metadata, 400/500/600 weights.
- 900px conversation column on desktop with a matching 900px, 16px-radius
  composer and a circular send button.
- Workspace-scoped empty state naming the local working directory.
- Dated, filterable chat history rows with 40px height and 10px radius,
  44px on coarse pointers.
- Opaque tinted-neutral surfaces separated by hairlines, with no backdrop
  blur, aurora washes, or directional edge shadows. This replaces the
  glass-islands rule from 2026-12-15 after the 2026-12-29 unslop audit.

Adapted for Atom-lite truth:

- The model chip opens a real overlay whose live catalog comes from every
  configured provider; the browser never asks for API keys.
- The composer carries the native plus button, effort and plan/yolo chips, and
  the send button. No voice control is shown because the protocol has none.
- Assistant responses keep a working copy action only; thumbs and regenerate
  would be dead controls.
- Tool cards, thinking disclosure, queued steering messages, and the approval
  dialog are first-class in the ChatGPT vocabulary rather than removed.
- Mode starts from the terminal configuration, then offers a three-state
  `System / Light / Dark` control inside the Settings gear with the choice
  persisted locally; the terminal value is only the first default, not a lock.
  Theme is a separate axis: a named palette from the 23-theme family roster,
  each with its own light and dark appearance, also chosen in Settings.
- Söhne is proprietary and is not vendored. The body stack names it first,
  then falls back through Helvetica/Segoe/system grotesques. The mono stack is
  JetBrains Mono, bundled locally at `web/fonts/` (SIL OFL 1.1), so code,
  paths, counts, and the wordmark render the same everywhere without a hosted
  font request. The full brand system lives in `assets/brand/BRAND.md`.

## Brand

The Atom-lite identity is an open orbit around a solid core: a 270-degree ring
with its 90-degree gap at 12 o'clock and a 24-unit square nucleus, on a
96-unit grid with a 16-unit stroke. The full system, asset index, clear space,
whole-pixel sizes, avatar and banner guidance, and do/don't rules live in
`assets/brand/BRAND.md`. The brand sheet is `assets/brand/preview.html`.

In the web client:

- `--brand` is the single accent. The default Atom theme uses Ember (`#f08a55`
  dark, `#b4471a` light). The other 22 theme families map `--brand` to their
  own `--link`, so each theme keeps one accent.
- `--font-brand` is the bundled JetBrains Mono stack. The sidebar renders
  `Atom-lite` with the hyphen in `--brand` and `lite` in `--text-dim`.
- `#i-atom` is the mark on the 96 grid. Its nucleus fills with `var(--brand)`
  and the ring inherits the text color. It appears in the sidebar, the model
  chip, and the favicon.
- Icons remain the authored 24×24 sprite at 1.75 stroke and take their text
  role color. The brand never adds a colored icon.

## Tokens

All values live in `styles.css` and `themes.css` as custom properties. The
base Atom palette is on `:root` (dark) with a `:root[data-theme="light"]`
override. The other 22 theme families add both
`:root[data-theme="dark"][data-theme-name="<id>"]` and
`:root[data-theme="light"][data-theme-name="<id>"]` blocks; the mode attribute
selects the appearance and `data-theme-name` selects the family. Shared derived
tokens in `themes.css` compute borders, syntax, diff, and office values from
each theme's primitives. Components use tokens only.

### Colour

| Token             | Dark                        | Light                        | Use                            |
| ----------------- | --------------------------- | ---------------------------- | ------------------------------ |
| `--bg`            | `#212121`                   | `#ffffff`                    | conversation canvas            |
| `--sidebar-bg`    | `#171717`                   | `#f9f9f9`                    | navigation ground              |
| `--surface`       | `#2f2f2f`                   | `#f4f4f4`                    | chips, tool cards, inline code |
| `--user-bubble`   | `#303030`                   | `#f4f4f4`                    | user prompt bubble             |
| `--composer-bg`   | `#303030`                   | `#ffffff`                    | dialogs, popovers, toasts      |
| `--hover`         | `#2a2a2a`                   | `#ececec`                    | sidebar and control hover      |
| `--active`        | `#2f2f2f`                   | `#e8e8e8`                    | selected history row           |
| `--border`        | `rgba(255,255,255,.12)`     | `rgba(13,13,13,.1)`          | hairlines and card edges       |
| `--border-strong` | `rgba(255,255,255,.24)`     | `rgba(13,13,13,.2)`          | control boundaries, scrollbar  |
| `--text`          | `#ececec`                   | `#0d0d0d`                    | body, headings, icons          |
| `--text-dim`      | `#b4b4b4`                   | `#5d5d5d`                    | secondary copy, metadata       |
| `--text-faint`    | `#9c9c9c`                   | `#676767`                    | group labels, placeholders     |
| `--brand`         | `#f08a55`                   | `#b4471a`                    | brand nucleus, hyphen, accent  |
| `--link`          | `#f08a55`                   | `#b4471a`                    | inline links                   |
| `--focus`         | `#a8c7fa`                   | `#0b57d0`                    | keyboard focus ring            |
| `--send-bg`       | `#ffffff`                   | `#0d0d0d`                    | circular send button           |
| `--send-fg`       | `#0d0d0d`                   | `#ffffff`                    | send glyph                     |
| `--send-disabled` | `#4d4d4d`                   | `#cccccc`                    | send at rest when empty        |
| `--danger`        | `#ff6961`                   | `#c0392b`                    | failures, destructive states   |
| `--warn`          | `#e2b25a`                   | `#8a5a00`                    | running, queued, read-only     |
| `--ok`            | `#58cd78`                   | `#198038`                    | success and controlling state  |
| `--code-bg`       | `#0d0d0d`                   | `#f7f7f7`                    | fenced code ground             |
| `--code-head`     | `#171717`                   | `#efefef`                    | code block header              |
| `--inline-bg`     | `rgba(255,255,255,.08)`     | `rgba(13,13,13,.06)`         | inline code                    |
| `--diff-add-bg`   | `rgba(88,205,120,.10)`      | `rgba(25,128,56,.08)`        | added diff line                |
| `--diff-add-fg`   | `#b7e4c4`                   | `#17603a`                    | added diff text                |
| `--diff-del-bg`   | `rgba(255,105,97,.10)`      | `rgba(192,57,43,.07)`        | removed diff line              |
| `--diff-del-fg`   | `#f0b8b4`                   | `#8f2b22`                    | removed diff text              |
| `--overlay`       | `rgba(0,0,0,.5)`            | `rgba(0,0,0,.4)`             | modal and drawer scrim         |
| `--shadow`        | `0 8px 32px rgba(0,0,0,.4)` | `0 8px 32px rgba(0,0,0,.14)` | floating elevation only        |
| `--selection`     | `rgba(168,199,250,.3)`      | `rgba(2,103,255,.18)`        | text selection                 |
| `--scrollbar`     | `rgba(180,180,180,.35)`     | `rgba(13,13,13,.22)`         | overlay-style scrollbar thumb  |

Contrast commitments (WCAG 2.1, measured during the finish audit):

| Pair                       | Dark | Light |
| -------------------------- | ---- | ----- |
| `--text` on `--bg`         | 13.6 | 19.4  |
| `--text-dim` on `--bg`     | 7.8  | 6.6   |
| `--text-faint` on `--bg`   | 5.9  | 5.6   |
| `--link` on `--bg`         | 7.7  | 4.8   |
| `--send-fg` on `--send-bg` | 19.4 | 19.4  |
| placeholder on composer    | 6.4  | 6.6   |

Body, secondary, placeholder, and control copy clear 4.5:1. Focus rings are a
2px `--focus` ring offset 2px from the control. Disabled send uses
`--send-disabled` with a visible arrow, not a vanishing control.

### Syntax

`--syntax-comment`, `--syntax-keyword`, `--syntax-string`, `--syntax-number`,
`--syntax-title`, `--syntax-attr`, `--syntax-builtin`, `--syntax-literal`, and
`--syntax-type` are defined per theme. highlight.js emits class names; the
stylesheet owns colour, so there is no vendored highlight theme.

### Type

| Token         | Size | Use                                     |
| ------------- | ---- | --------------------------------------- |
| `--text-xs`   | 12px | group labels, metadata, footnotes       |
| `--text-sm`   | 13px | sidebar meta, tool summary, code header |
| `--text-ui`   | 14px | sidebar rows, buttons, tool names       |
| `--text-base` | 16px | prose, user bubble, composer            |
| `--text-lg`   | 20px | large metadata and empty-state text     |

`--font-sans` is the body stack. `--font-mono` is bundled JetBrains Mono for
code, paths, counts, keycaps, and metadata. `--font-brand` aliases the mono stack
for the `Atom-lite` wordmark.

Weights are 400 for prose, 500 for navigation and emphasis, 600 for headings
and state labels. Body line-height is 1.75 (ChatGPT prose rhythm); UI is 1.4.
Prose measure is capped by the 900px transcript column on desktop, and the
composer uses the same 900px cap. User bubbles cap at 70% of the column.

### Space, radius, motion

`--space-1..8` = 4, 8, 12, 16, 20, 24, 32, 40 px. Radii: `--radius-sm` 6px,
`--radius-md` 10px, `--radius-lg` 12px, `--radius-xl` 16px, `--radius-pill`
999px, `--radius-composer` 16px. Sidebar rows are 40px high with 8px inline
gutters, 44px on coarse pointers. Composer grows to 200px. Motion: 120ms
hover transitions; no width or flex-basis transitions. Dialogs
settle in with a 180ms fade/rise over a 140ms scrim fade, popovers in 120ms,
the toast in 160ms, and tool cards expand/collapse their body over 180ms of
grid-row motion; icon and send buttons press-scale at 120ms. Streamed
text never animates in. Pane switches cross-fade in 140ms; no transition runs
during a resize drag (`body.wb-resizing`, `.files-pane.is-resizing`). Light
and dark mode switches use a View Transitions `clip-path` circle reveal from
the bottom-left corner over 520ms, and skip the reveal when the browser lacks
`document.startViewTransition` or the user has reduced motion enabled. Under
`prefers-reduced-motion: reduce`, all transitions and entrance animations
collapse.

## Layout

```
┌────────────── 260px ──────────────┬──────────────── main ────────────────┐
│ brand            [collapse]       │ header 52px: [toggle] model · role  │
│ New chat                          │                                      │
│ Search chats                      │        transcript 900px max          │
│ Today                             │        (user bubbles right)          │
│   session rows (40px)             │                                      │
│ Yesterday                         │                                      │
│   …                               │   composer 900px, 16px radius        │
│ workspace footer                  │                                      │
└───────────────────────────────────┴──────────────────────────────────────┘
```

- The page is a full-viewport grid, `100dvh`, with the sidebar as its own
  column. Only the transcript scrolls; header and composer never cover content.
- An optional workbench docks to the right of the transcript. It carries tabs
  for files, PDFs, Review, terminals, the goal panel, and a new-tab page. It
  is a user-toggled work pane, not a dashboard column; the transcript keeps its
  single reading column when it is closed.
- On a new conversation the composer sits in the optical center with the
  greeting above it. After the first message it docks to the bottom of the main
  column without moving the transcript.
- At `≤768px` the sidebar becomes an overlay drawer over a scrim; the main
  header gains a menu button and the composer loses its side margin. Overlay
  dialogs dock as bottom sheets (the image lightbox stays centered), and at
  `≤480px` the role chip collapses to its status dot so the model name keeps
  readable width. Code blocks, tables, and tool output scroll inside
  themselves; the page body never scrolls horizontally.

## Components

### Sidebar

- Ground `--sidebar-bg`, right hairline. Brand is the Atom-lite open-orbit
  mark plus the `Atom-lite` wordmark in JetBrains Mono, with the hyphen in
  `--brand` and `lite` in `--text-dim`; a panel toggle sits opposite.
- `New chat` and `Search chats` are menu rows. Search is a real filter over
  the session list, not a decorative field.
- History is grouped by recency, sorted newest first, one line per row with
  ellipsis, tooltip with message count and timestamp. The active row uses
  `--active`; hover uses `--hover`. Each row reveals a three-dot button on
  hover/focus (always on touch) that opens a small menu with **Pin/Unpin**,
  **Rename**, and **Delete**. Pinned chats render in a `Pinned` group above the
  dated groups, sorted by update time; the set persists in `localStorage` under
  `atom-lite.web.pinned` and is cleaned when a chat is deleted.
- Above the footer sits the context window: a `Context` label with a compact
  `used/window` value (`1.5k / 200k`), a 3px fill, and a percentage note. It is
  the web mirror of the TUI status-bar token meter and shows `—` / `no usage
yet` until the runtime reports real usage; a new chat resets it.
- Footer is a workspace/account block: avatar disc, a one-line working-directory
  hint, provider · model, and a theme toggle. Clicking the path opens the host
  OS native folder picker; `Ctrl/Cmd+O` opens the in-app directory explorer.
- Resize: the sidebar's right edge is a drag handle (220–420px, 260px default).
  The separator supports arrows, Shift+arrows, Home, and double-click reset.
  Width persists in `localStorage` under `atom-lite.web.sidebar-width`; the
  handle is hidden while collapsed and on mobile.
- Collapse: the sidebar width animates to 0 and the main header reveals the
  panel toggle. The state persists in `localStorage`. Mobile uses a scrim and
  closes on scrim click or Escape.

### Header

52px, transparent over the canvas, no divider. Left: panel toggle (only when
the sidebar is collapsed or on mobile), the model chip — a real button with a
small atom glyph, `provider · model`, and a chevron that opens the model
picker — and the agent chip, which names the active primary persona. Right:
role chip with a status dot (`controlling` green, `read-only viewer` amber).
The role chip is the only place control state is written.

### Goal panel

A right-docked Goal panel carries the session goal. The header checklist button
and `Ctrl/Cmd+J` open the Goal tab in the workbench. The panel shows the goal
statement, status, criteria, constraints, review state, and review summary from
live `goal_state` events and durable `goal_updated` history. Criteria show an
empty mark until the goal is complete, then a filled check; colour is never the
only signal.

### Transcript and messages

- Single 900px desktop column. Assistant blocks: prose, optional copy action.
  No avatar or role labels.
- User bubble: `--user-bubble`, 18px radius with a 4px bottom-right corner,
  padding 10px 16px, max-width 70%, wraps anywhere.
- Assistant prose: 16px/1.75, headings at 1.5 / 1.25 / 1.125 / 1em, 600 weight,
  generous block spacing. No bubble, border, or card.
- Copy is a 28px icon button under the response, revealed on hover and focus,
  always visible on touch. It copies the raw model text and confirms with a
  check for 1.2s.
- End of turn adds a `msg-stats` line beside the copy icon: measured wall time
  (`7m 34s`, or `0.4s` for a sub-second turn) and output-token throughput
  (`56 tok/s`). Both come from the server's real timing and provider usage;
  the rate is omitted when the provider reported no output or no call timing,
  so no placeholder number is ever shown. The same formatting ships in the TUI.
- The transcript has `aria-live="polite"`; streaming content is announced but
  never visually animated.

### Markdown and code

File previews use markdown-it with `html: false`. Chat assistant text uses a
second instance with `html: true` whose HTML rules never pass markup through
raw (see inline previews below). Links open in a new tab with
`rel="noreferrer noopener"` and use the blue link colour with a 2px underline
offset. Tables scroll inside themselves with hairline borders.

The file tab's Markdown preview uses the `html: false` renderer with safe
link targets; its `Source` control shows the raw text.

Fenced code is a `.code-block`: 16px radius, 1px hairline, header bar
(`--code-head`) with the language label and a functional `Copy` button, then a
`pre` on `--code-bg` at 14px mono with horizontal scroll. Unknown languages
render as escaped plain text. The copy button copies the rendered code text.

Images render as lazy, async-decoded blocks with a hairline and 12px radius;
relative paths are rewritten through the token-guarded `/image` endpoint, which
serves only workspace images and rejects escapes. Clicking an image opens a
lightbox. A failed image collapses to an accessible "Image unavailable" row.

A `mermaid` fence becomes a `.mermaid-block`: the source stays visible while the
diagram loads, then Mermaid 11 renders a themed SVG above it. The official
bundle is loaded lazily on first use, uses `securityLevel: "strict"`, and is
re-rendered on theme changes. If parsing or loading fails, the original source
and Copy button remain usable with a quiet "preview unavailable" note.

Math renders with KaTeX 0.19.1 through `web/math.js`, installed on both
markdown-it instances so chat messages and Markdown file previews match.
Inline `$...$` and `\(...\)`, display `$$...$$` and `\[...\]`, and fenced
`math`, `latex`, or `tex` blocks render as display math. `trust: false` blocks
link and raw-HTML TeX commands, and `throwOnError: false` leaves malformed TeX
as escaped text. The streaming tail stays plain source until the block settles.
Currency `$`, code spans, escaped `\$`, and unclosed delimiters stay plain text.

Inline HTML and SVG previews: a fenced `html`/`xhtml`/`svg` block, or a
standalone block of raw HTML in the message, becomes an `.html-preview-block`
card reusing the code-head chrome with a Preview/Source toggle and Copy. The
source stays in the card's hidden `pre`; mounting reads it back, so the source
never travels in a data attribute. The preview mounts lazily near the viewport
in a `srcdoc` iframe with `sandbox="allow-scripts"` only. The opaque origin
cannot read the run token, cookies, storage, or the host DOM. The document
carries a deny-by-default CSP meta first in `head` (`default-src 'none'`,
inline script and style allowed, `connect-src 'none'`) and
`referrer no-referrer`. A shell script reports the content height, clamped to
120–720px and validated in the parent by frame source, and accepts theme-token
updates so a theme change does not reload the preview. A second `load` event
means the frame navigated itself; the card tears the frame down and falls back
to Source. Inline prose tags (`b`, `strong`, `em`, `i`, `u`, `s`, `small`,
`sub`, `sup`, `mark`, `kbd`, `details`, `summary`, `span`, `code`, `br`)
render in flow with every attribute stripped. All other raw tags stay escaped
text. Nothing model-authored executes in the host page.

Inline XML previews: a fenced `xml` block, or a standalone well-formed XML
block whose root is not an HTML element, becomes an `.xml-block` card with a
Tree/Source toggle. A small parser in `web/inline-preview.js` builds the tree;
the card renders it with DOM APIs only, so XML text can never become markup.
Element children nest in `<details>`; attributes and leaf text render as text.
Malformed, oversized, or too-deep XML falls back to highlighted source with a
quiet note in the card head.

### Thinking

A borderless disclosure inside the assistant flow: 14px secondary text with a
drawn chevron that rotates on open. Expanded content is 14px/1.65 secondary
copy on the canvas, indented by a quiet hairline rule. It is subordinate to the
answer and never looks like a response bubble. Live thinking lifts the label
into `--warn` and adds a small dot; the body gets a faint wash and a 2s pulsing
rail so progress stays legible now that the separate activity row is gone.
On completion the label becomes `Thought for Ns` and the wash and motion drop
while the disclosure stays expanded. Restored thoughts come from the durable `message.thinking` field in session history and use the quieter
`Thought` label; no client-side cache is involved. Expanding a collapsed block
uses a 180ms opacity/translation settle, with reduced motion keeping only the
state change.

### Tool cards

A 12px-radius card on `--surface` with a hairline border. Header is a button:
drawn tool glyph, tool name at 14px/500 (not accent-coloured), one-line
monospace argument summary at 12px, and a state marker (`Running`, `Done`,
`Failed`) with colour plus text. The body contains a scrollable output tail
(60k chars / 400 lines cap with an "earlier lines" marker) on `--code-bg`.

A `write`/`edit` diff replaces the old plain-text extra with an inline unified
diff: a code-head-style bar carries `diff`, the path, `+N −M`, and Copy; the body
uses one row per line with a sign column, hunk separators, quiet context, and
subtle add/remove background tints from `--diff-*`. Adjacent remove/add runs are
paired so changed words carry a slightly stronger tint. Signs and labels carry
the meaning without colour. The full diff stays in the card's data for Copy;
rendering is capped at 400 lines/60k chars with an explicit more-lines marker.
Tool cards start collapsed to keep long transcripts scannable; the header
stays visible with its status and toggles the body, exposing `aria-expanded`.

### Approval

Centered dialog, max 560px, 16px radius, elevated `--bg` with `--shadow` and no
decorative border. Title 18px/600, tool chip, command block on `--code-bg`,
cwd metadata. Actions: filled primary `Approve` (inverted ink), secondary
`Deny`, quiet `Trust for session`. Focus enters the dialog, Tab is trapped,
Escape denies, and focus returns to the composer. Only the controlling tab can
answer.

### Questions

The `question` tool opens a centered 620px **Questions** dialog on the elevated
`--composer-bg` surface with its single shadow. A hairline under the title
separates the heading from a one-line context. Unlike the terminal's tabbed
prompt, the web form stacks every question in one scrollable column so all
context stays visible. Each question has a 28px numbered step rail; the step
becomes a filled check once that question has an answer. The question text leads
at 16px/600 and the short `header` sits beneath it as quiet context, never as an
uppercase kicker above it.

Choices sit in one grouped list with hairline dividers instead of a stack of
bordered cards. Single answers use round marks; `multiple` uses square marks. A
selected row uses `--active` and a check in the filled mark, never a coloured
fill. A hairline separates the choices from the "Or type your own answer" field.
Arrow keys move focus between choices; Enter in the custom field submits. The
footer keeps a live "N of M answered" count on the left and the quiet **Dismiss
and stop** plus primary **Submit answers** (or **Submit answer** for one
question) on the right. One 180ms translate/fade settles the dialog on open;
reduced motion removes it.

The controlling tab owns the form; a read-only viewer never receives it. If
control moves, the pending form is resent to the new controller. A pending form
owns the screen: other modals are blocked, Escape dismisses, and the composer
cannot be used behind it. Dismissing stops the turn without a fabricated answer.

### Composer

900px shell matching the transcript column, 16px radius,
`--surface`, 1px `--border`, no shadow. Textarea is 16px with 12px/16px
padding; Enter sends, Shift+Enter
breaks; it grows to 200px. The bottom row carries the native file-picker plus
button, effort and plan/yolo chips on the left, a 36px mic button, and a 36px
circular send button on the right, filled `--send-bg` with an up-arrow in
`--send-fg`. While a turn runs, the send button becomes the stop control: the
glyph changes to a square and a quiet 1.8s ring pulse marks the active state.
Clicking it stops the turn, as does Escape and `/stop`; Enter in the textarea
still queues a steering message. Reduced motion keeps a static ring instead of
the pulse.
The bulb button rewrites the draft through the hidden prompt-engineer model.
While it runs, the bulb turns `--warn`, flickers in stepped increments, and four
square pixels chase clockwise around it; the label reads "Rewriting prompt" and
`aria-busy` is set. A successful rewrite flashes `--ok` with a stepped pop for
900ms, and a failure flashes `--danger` with a stepped shake for 1.2s beside the
error toast, before the button returns to idle. Reduced motion keeps the state
colours and static pixels with no chase, flicker, pop, or shake.
Disabled send uses `--send-disabled` and keeps its shape. Queued steering
messages appear above the composer as small `Queued` rows.

### Voice input

The mic button is present on every platform and enabled only when the browser
exposes `SpeechRecognition` or `webkitSpeechRecognition`. Starting it anchors
recognized text at the caret captured at start: interim results replace only
their own segment there, finals accumulate in place, and text after the anchor
is preserved. Clicking again stops recognition, as do send and session change.
Typing in the composer while listening stops recognition and keeps the typed
text exactly. While listening the glyph becomes a square in `--danger` with a
restrained ring pulse, and reduced motion keeps a static ring. When unsupported,
the button stays visible but disabled with a tooltip explaining why.

### Home state

On a new conversation: the model header stays, the transcript is empty, and a
left-aligned 900px stack above the composer holds the 56px Atom-lite kernel
mark next to one mono line that explains the current mode. Plan reads
`plan mode · writes and edits blocked, shell asks first`; YOLO reads
`yolo mode · writes, edits, and shell run without asking`. The stack is
optically centered between the header and the bottom of the viewport.

The mark is a button. A small Ember electron rests in the orbit gap and
follows the pointer's angle around the mark while the home state is visible,
unless `prefers-reduced-motion: reduce` is set. Pressing the mark, or typing
`atom` as the whole composer value, reveals the hidden kernel line:
`critical mass · small core · strong primitives · 12 tools · 1 loop`. Pressing
the mark again hides it. In the open state the ring turns `--brand`, the
nucleus flips to `--text`, and the ring rotates once per 3.2s.

### Agent overlay

A quiet chip beside the model chip shows the active primary persona (`default`
when none is set). It opens a 620px overlay listing every bundled, global, and
trusted project persona with its description and source; the active row carries
a check. Selecting a row applies the persona to the runtime and broadcasts
`agent_changed` to every tab.

The chip and every row are disabled while a turn runs, and the server refuses
`switch_agent` when `turnRunning`, so role instructions, temperature, and tool
permissions cannot change under an active turn. Read-only viewers can inspect
the list but cannot switch. At `≤900px` the chip collapses to its icon.

### Model overlay

Clicking the header chip or running `/model` opens a centered 620px overlay
with a search field, a **Refresh** action, and a provider-grouped list. The
overlay opens immediately with the last known catalog, then requests
`refresh_models`; the server asks every configured provider for its live model
list (`listModelsForProvider`) and broadcasts the merged result. No model list
is hardcoded in the browser and no API key is requested. The active pair carries
a check; selecting a row switches the live runtime and closes the overlay.
Arrow keys move, Enter switches, Escape closes. A failed switch or refresh
reports the server error in a toast and restores the control.

### Workspace explorer

The sidebar footer path opens the host OS's native folder picker
(Zenity/KDialog, macOS Finder, Windows FolderBrowserDialog, or Android SAF in
Termux) and switches only after a directory is selected. `Ctrl/Cmd+O` or
`/cwd` opens a centered 620px in-app dialog with an editable absolute path, a
parent-folder button, a Go action, and a scrollable directory list. Selecting a folder drills into it; **Use this folder** switches
the server workspace, runtime tools, and approvals together, then opens a new
chat in that workspace. Only directories are accepted, `~` expands to the home
directory, and relative paths resolve against the current workspace. Session
history never crosses workspace boundaries. `/cwd <path>` switches directly
without opening the dialog.

### Session actions and dialogs

The row menu offers **Rename** and **Delete**. Rename opens a 480px dialog with
one labelled title field; Delete names the chat and requires confirmation.
Both use the same 16px-radius elevated surface as Approval, with Cancel and a
primary or destructive action. Deleting the active chat has the server create a
fresh chat first, so no tab is left pointing at a removed log. These actions
also exist as `/rename <title>` and `/delete`.

### Attachments

The plus button in the composer opens the platform's native file chooser via a
visually hidden `<input type="file" multiple>` with no `accept` filter, so
Windows, Linux, macOS, Android, and iOS all offer their normal picker and every
file type is selectable. Selected files appear as removable chips with name and
size. The browser base64-encodes each file and sends `attach_file`; the server
validates the basename, caps each file at 20 MB and each message at 10 files,
and writes it under `<workspace>/.atom-lite/attachments/<session>/`. The next
turn receives a compact `[Attached local files]` list of paths so the agent's
`read`/`bash` tools can inspect them. The marker is stripped from the visible
user bubble. Removing a chip deletes the stored file.

Dragging a workspace tree row into the composer inserts a `@path` reference
(`@path/` for folders) through the same attachment flow. Dropping files from
the operating system inserts one `@name` reference per file and attaches each
through the native picker flow. The drop target shows a striped `Drop files to
add` overlay that Escape clears. A file over the 20 MB cap is referenced only,
with a notice; read-only viewers cannot use either drop. The `@` picker and
both drop paths share one reference helper; the reference stays inline in the
composer and the attached file appears once, as a removable chip above it.
Removing that chip also removes its inline reference.

### Skills and MCP overlays

`/skills` requests `list_skills` and opens a centered overlay listing every
skill from the runtime registry with its description and `project`/`global`
scope. Each skill row is a button: selecting it closes the overlay, inserts
`/<name> ` at the composer caret, and focuses the input so the slash
autocomplete can take over. `/mcp` requests `list_mcp` and lists each server
with a state dot, state label, tool count, tool names, and the last error when
failed. A **Refresh** action re-reads the live manager. Each row carries one
Connect/Disconnect control that enables or closes that server for the running
process without rewriting config; the change is broadcast to every tab.
Connections are frozen while a turn runs, and viewer tabs cannot toggle them.
Both overlays always reflect the live manager rather than a cached browser
list.

`/tools` requests `list_tools` and opens a centered Tools overlay backed by the
same shared tool state as the TUI picker. Rows are grouped by origin (Built-in,
Extension `<id>`, MCP `<server>`) and show a checkbox for toggleable tools or
a locked checkbox plus the reason for tools unavailable for another cause
(disabled/failed MCP server, `--tools` allowlist, inactive or unloaded
extension, `hidden` exposure, client-unavailable). Checkboxes send
`set_tool_enabled { name, enabled }`, and the server broadcasts the updated
`tools { entries, disabledCount }` snapshot to every tab. Changes apply from
the next turn and are frozen while a turn runs; viewer tabs cannot toggle.

### Settings overlay

The sidebar footer gear opens a centered 620px **Settings** overlay on the
shared modal scrim, with the same focus trap, Escape and backdrop close, and
focus return to the gear as the other overlays. It carries three settings:
**Mode** (`System / Light / Dark` segmented control, persisted under
`atom-lite.web.theme`), **Theme** (a responsive grid of all 23 theme cards with
mode-aware swatches and roving-focus arrow keys, persisted under
`atom-lite.web.themeName`), and **Suppressed chat** as a labelled switch row.
Future settings add rows in the same overlay, separated by hairlines, instead
of growing a popover off the gear.

### Slash commands and command palette

Typing `/` in the composer opens an anchored autocomplete list built from one
client registry: `/new`, `/help`, `/stop`, `/model`, `/cwd`, `/rename`,
`/delete`, `/search`, `/export`, `/effort`, `/mode`, `/skills`, `/mcp`,
`/tools`. Arrow keys move, Tab completes, Enter runs, Escape closes.
`Ctrl/Cmd+K` opens the same registry in a centered command palette with a
search field and keyboard navigation. Mutating commands are hidden from a
read-only viewer. Unknown slash commands never reach the agent; they produce a
toast pointing to `/help`. `/search` filters the sidebar, `/stop` cancels the
running turn, and `/export` downloads a Markdown transcript generated in the
browser. There is no `/theme` command in the web client; mode and theme are
changed only from the Settings gear.

### Side questions (`/btw`)

`/btw <question>` asks a side question from the current conversation context and keeps the exchange out of the transcript and durable history. The answer opens in a centered 620px `/btw` dialog using the shared elevated modal surface, with the question as quiet context and the answer rendered by the chat Markdown rules. Bare `/btw` shows a single field to enter the question. While waiting, the dialog reads `thinking… (Esc to cancel)`; Cancel, the header close button, and Escape abort the request. Only the controlling tab can ask; it works while a turn is running.

### Right-hand workbench

The header workbench toggle or `Ctrl/Cmd+Shift+R` opens a right dock;
`Ctrl/Cmd+J` selects its Goal tab. It starts at 520px, resizes by drag or arrow
keys between 280 and 900px, and persists width and tab layout per workspace in
browser storage. At `≤1024px` it becomes a drawer over a scrim. The tab strip
uses the shared 52px header rhythm, hairline separators, 10px radii, and
authored sprite icons — no Unicode glyphs stand in for icons. `+` opens a
new-tab page with Review, Terminal, and Open file actions plus a bounded
Recently closed list; `Ctrl/Cmd+Shift+T` reopens the last closed tab.

A file tab splits a 200px workspace tree from a read-only preview with a
resizable, keyboard-operable divider. The tree sorts directories first with
natural case-insensitive order, filters by path segment, and shows full paths
on hover. A header toggle collapses it to zero width and hides the divider; a
control in the preview head reopens it at the remembered width, and the choice
persists per workspace. `Ctrl/Cmd+\` toggles the tree. File and folder rows are
draggable with copy semantics and a cloned-row drag image: a drop on the
composer inserts a reference, a drop on the dock opens or focuses the file tab,
and dropping a folder reveals it in the tree. Clicking a row still opens or
expands it. Edit mode is offered for text and code files only; it saves with a
revision guard and is refused for read-only viewers and plan mode.

One dispatch keyed by file kind selects the preview. Text and code use the
vendored highlighter; images and SVG render as `<img>` through the guarded
`/image` path with fit, zoom, pan, and fullscreen controls; video and audio use
native controls with metadata preloading and byte-range seeking through the
guarded `/media` endpoint, and video adds a fullscreen control and double-click
entry. `Ctrl/Cmd+Shift+F` fullscreens the active preview and Escape leaves
fullscreen before it closes the dock. Markdown reuses the shared code-block,
link, and image rules with HTML disabled, highlighted fences, and Mermaid
diagrams, with a `Source` toggle. HTML renders in a sandboxed `srcdoc` frame with scripts
enabled; workspace-local stylesheets are inlined and images and media rewritten
to the guarded routes, while an injected CSP blocks external subresources,
connections, and forms. `Source` shows the highlighted markup, and HTML has no
edit control. PDF previews use the vendored engine loaded on first use.
DOCX, XLSX, and PPTX previews render paged pages, a sheet grid, and slides with
navigation and zoom; pinned engines load lazily from the token-guarded,
same-origin `/engine` route, one worker per format, and the worker ends with
its tab. Engine output is drawn to canvases and text layers built as DOM nodes,
never injected as markup. Spreadsheet headers read the `--office-*` tokens on
each paint and repaint when the mode or theme changes. Corrupt, encrypted, and
legacy Office files fall back
to the no-preview card, which also covers media over the 256 MB streaming cap
and shows name, kind, size, Download, and Copy path.

A container query stacks PDF annotations below the page when the preview is
narrow, so the canvas never collapses to zero width. Controls carry labels and
keyboard focus; annotations persist in browser storage keyed by workspace,
path, and revision.

The Review tab lists capped workspace diffs with expandable hunks and an
open-file action. A terminal tab replaces the earlier ANSI log with a lazily
loaded `ghostty-web` screen-buffer emulator: one shared load from the
same-origin `/engine` route, full-screen programs and alternate screens, 10,000
lines of scrollback, a blinking bar cursor, a 14px mono font, and foreground,
background, and selection colours read from the surface tokens at open and
again when `data-theme` or `data-theme-name` changes, so the pane matches the
active theme and repaints on replay. The chrome is the tab
title alone; there is no
fake prompt row, short identifier, or status badge. Loading, refused, failed,
and exited states occupy the pane, with Retry where recovery is possible. When
the native PTY is unavailable the pane falls back to a pipe-backed shell without
full-screen programs or resizing.

Shell ownership sits in a bounded server registry, not in the tab. Closing a tab
or the socket detaches; the process keeps its canonical size and retained
output. A reconnecting tab attaches with its identity and last-seen cursor,
replays the retained tail, and holds input until an explicit replay-complete
signal. The first attachment controls, later attachments observe, and a takeover
revokes the previous controller and announces the change to every attachment.
Only the controller resizes, and the server owns the canonical dimensions.
Closing a tab never frees a slot; the tab menu's **Close shell** action and
server shutdown do. At most four shells run at once, output and replay rings are
capped, and stale or oversized input frames are refused. Approval, persona,
and read-only checks apply at shell creation in plan and yolo mode alike;
read-only viewers observe without input or resize.

`Ctrl/Cmd+Alt+T` opens a terminal, `Ctrl/Cmd+\` focuses it, double-clicking the
tab title renames it, `Ctrl+Shift+C` copies a selection, and paste goes through
the emulator for bracketed paste. Modifier-click on an OSC 8 link validates the
target and asks for confirmation before opening only `http`, `https`, or
`mailto` URLs. A floating **Quote** action follows a settled selection, is
bounded at 20,000 characters, and inserts `> ` lines at the composer caret.
Focus follows the emulator textarea with a retry after render, pointer-down
takes control before focus, blur stops cursor blink, and reduced motion
suppresses tab cross-fades and overlay transitions. Typing `@` in the composer
opens a path picker backed by the same tree contract, inserts a `@path`
reference, and uses the existing attachment flow.

Secondary copy in the tab strip and action cards uses `--text-dim`, not
`--text-faint`, because raised surfaces reduce contrast.

### Favicon

`favicon.svg` is a 32px ink tile with the Atom-lite mark: `#171717` ground,
a `#ECECEC` 270-degree ring with its 90-degree gap centred at 12 o'clock, and a
`#F08A55` square nucleus. The same geometry is the `#i-atom` sprite symbol on
the 96-unit brand grid.

### Browser surfaces

Selection, caret, scrollbars, focus rings, link underlines, and native form
controls are themed from the palette. Scrollbars are overlay-style: an 8px
transparent gutter with a 4px `--scrollbar` thumb that darkens on hover, and
`scrollbar-width: thin` in Firefox. Focus rings are 2px `--focus` with a 2px
offset; disabled controls dim but retain their shape.

## Theme mapping

Two independent client axes:

- **Mode** (`system | light | dark`): resolved into `<html data-theme="light"
| "dark">`, with `color-scheme` following the resolved value. The server
  seeds the default from the configured terminal theme: `light`, `solarized`,
  `ansi`, or `--no-color` / `NO_COLOR` → **light**; every other theme →
  **dark**. `System` follows `prefers-color-scheme` live.
- **Theme** (`data-theme-name`): one of 23 families covering all 36 TUI theme
  names. The server seeds a matching family with `webThemeNameFor()`: `dark`,
  `light`, and `ansi` map to `atom`; TUI light/dark pairs collapse into one
  family (for example `nord` + `nord-light` → `nord`, `catppuccin-mocha` +
  `catppuccin-latte` → `catppuccin`); unknown ids fall back to `atom`.

`web/index.html` receives `<html data-theme="__ATOM_LITE_THEME__"
data-theme-name="__ATOM_LITE_THEME_NAME__">` from `src/web/server.ts`. An
inline head script restores stored values before first paint. Both choices are
changed only in the Settings gear: mode persists under
`localStorage["atom-lite.web.theme"]` and theme under
`localStorage["atom-lite.web.themeName"]`. Mode changes reinitialize Mermaid and
push tokens to inline previews; theme changes do the same and also repaint open
terminals through the `data-theme-name` mutation observer.

The 23 families are Atom (default), Nord, Dracula, Monokai, Solarized, Tokyo
Night, Catppuccin, Gruvbox, Rosé Pine, Kanagawa, Everforest, One, GitHub, Ayu,
Flexoki, Material, Vitesse, Zenburn, Night Owl, Synthwave 84, Min, PaperColor,
and High Contrast.

## Session history

The durable JSONL log stores messages and tool results. Transient detail —
thinking deltas and live tool output — lives in the in-flight replay buffer
only. A reconnect during a turn restores the turn exactly, including its
thinking and tool tails; a turn that finished while the page was away comes
back as its messages and tool results. The sidebar's groups and search are
derived from the same workspace session listing, so the browser never invents
history. A rename appends a `session_renamed` event to the durable log; a delete
removes the log through the store's lock-guarded delete, and deleting the active
chat opens a replacement before the old log is removed.

## Vendored assets

- `vendor/markdown-it.min.js` — markdown-it 15.0.3, MIT
  (`vendor/LICENSE.markdown-it.txt`)
- `vendor/highlight.min.js` — highlight.js 11.12.0 (cdn-assets build), BSD-3
  (`vendor/LICENSE.highlight.js.txt`)
- `vendor/mermaid.min.js` — Mermaid 11.12.0, MIT
  (`vendor/LICENSE.mermaid.txt`), loaded lazily only when a mermaid fence exists
- `vendor/pdf.min.js` and `vendor/pdf.worker.min.js` — PDF.js 6.5.438, Apache-2.0
  (`vendor/LICENSE.pdf.js.txt`), loaded lazily only when a PDF tab opens
- `vendor/katex.min.js`, `vendor/katex.min.css`, and
  `vendor/katex-KaTeX_*.woff2` — KaTeX 0.19.1, MIT
  (`vendor/LICENSE.katex.txt`); CSS font URLs point at the flat
  `/vendor/katex-*.woff2` files
- `fonts/JetBrainsMono-Regular.woff2` and `fonts/JetBrainsMono-Medium.woff2` —
  JetBrains Mono (Latin subset), SIL OFL 1.1 (`fonts/OFL.txt`), loaded from the
  same origin by `@font-face` in `styles.css`

All of these are served by the local server with the same per-run token as
every other asset. There is no build step. Model text never executes in the host page:
chat HTML renders in an opaque sandboxed frame or as attribute-stripped
allowlist tags, and file previews keep HTML disabled. Icons are
authored inline SVG (24×24 viewBox, 1.75 stroke) in the page's sprite.

Office viewers use pinned `@betteroffice/docx`, `@betteroffice/xlsx`,
`@betteroffice/pptx`, and `@betteroffice/fonts` packages as runtime dependencies,
served through the token-guarded same-origin `/engine` route. Full Office
coverage was a deliberate user decision; the pinned engines are accepted runtime
dependencies, installed with the package and loaded lazily per format, not
optional development tools.

`ghostty-web` 0.4.0 is likewise an accepted pinned runtime dependency for terminal
parity. Its published ESM build embeds the WASM as a data URL, so it provides a
real screen-buffer emulator without a separate asset or build step.

## Decisions

- One visual world: an achromatic, workmanlike conversation shell grounded in
  the local workspace. Surfaces come from one tinted-neutral ramp with
  `--border` hairlines; no backdrop blur, aurora washes, or separation
  shadows. The workspace path in mono is the recurring signature detail, and
  the composer drop overlay's repeating stripes are a functional drop-state
  signal, not decoration.
- Blue is a link/focus colour, never a primary button fill. The primary send
  and dialog actions are inverted ink.
- Assistant prose is unframed; containers appear only for user prompts, tools,
  code, and floating UI.
- Tool output stays monospace and unwrapped from markdown: logs are data.
- Status is text plus colour, never colour alone.
- The transcript is one reading column at every width; the only side pane is
  the user-toggled goal panel on the right, never a dashboard grid.
- Client-owned preferences (mode, theme, sidebar state, goal-panel state and
  width) live in `localStorage`; server-owned state (model, agent profile,
  workspace, sessions, approvals, goal) is remote and broadcast to every tab.
- Scrolling and streaming rendering are coalesced into one animation frame;
  the sidebar is rebuilt only on session data changes, never on control
  changes or every keystroke.
- Static assets are delivered compressed with content-ETag revalidation
  (repeat loads are 304s; the token-bearing index page stays `no-store`),
  and the workbench bundle plus the `@` picker load on demand: a chat-only
  session downloads and parses none of the file, office, PDF, review, or
  terminal pane code until the dock or a shortcut first asks for it. A dock
  left open in a previous visit still loads at boot. Saved layouts are not
  persisted until the async restore settles, so synchronous tab registration
  during boot cannot clobber them with an empty tab list.
- Assistant and thinking deltas are presented from a bounded queue. Arrival is
  never delayed or dropped, but the visible tail advances at a readable pace;
  a finalizing turn drains faster so `turn_end` still settles promptly.
  Assistant text renders as Markdown while it streams: the answer is parsed
  each paint, but completed top-level blocks stay in the DOM and only the
  changed tail is replaced, throttled to 80ms (180ms past 20k characters). A
  quiet inline caret marks the tail until the final paint.
- History is windowed to the latest 80 events with an explicit `Load earlier
messages` boundary. Loading more preserves scroll position. Markdown HTML and
  tool-card lookups are cached, Mermaid diagrams render only near the viewport,
  and live blocks opt out of `content-visibility` containment.
- Motion explains state: the stream caret, the live thinking rail, the send
  and mic ring pulses, the rewrite button's stepped pixel chase, and the
  user-triggered disclosure settle are the whole vocabulary. No section reveals,
  stagger, bounce, or parallax. The rewrite chase is the one stepped timing in
  the system: square pixels and `steps()` cuts carry its 8-bit character
  instead of smooth easing.
- New surfaces add a token before adding a one-off value.

## Audit record

Audited 2026-11-16 in Chromium and Brave (Playwright) against the real server
and the fake provider, dark and light, 1440×900 and 390×844.

- **Rendered:** sidebar, home state, conversation with markdown/code/table/tool
  card, local image, Mermaid SVG, thinking block, approval dialog, read-only
  viewer, collapsed sidebar, mobile drawer, live model overlay, slash
  autocomplete, command palette, attachment chips, skills overlay, MCP overlay,
  session row menu, rename/delete dialogs, theme menu, and workspace explorer,
  in dark and light at 1440×900 and 390×844.
- **Contrast:** token pairs measured; body, secondary, link, and placeholder
  copy meet 4.5:1. Focus rings meet 3:1 against the canvas. Hairline card and
  control boundaries stay deliberately quiet, matching ChatGPT; controls are
  also identified by surface and text.
- **Responsive:** no horizontal overflow at 1440, 390, or 320; the drawer and
  scrim behave; long session titles and workspace paths ellipsize; the desktop
  composer measures 768px and the mobile composer fills the 390px column with
  its 16px radius intact; inline diffs scroll inside their own body rather than
  widening the page; safe-area padding keeps the composer and header usable on
  notched devices, and coarse pointers get larger primary controls.
- **Interaction:** new chat, session resume, search filter, rename, delete of
  an active session (fresh chat opened), live model refresh from four provider
  models, model switch, local attachment upload and removal, skills and MCP
  overlays, workspace explorer navigation and switch, theme overrides, sidebar
  collapse, approval approve, the read-only viewer state, and stopping a live
  turn with the send button, Escape, and `/stop` were driven in the real page;
  the send button swapped to its square stop glyph and settled back after the
  turn. Switching away from a thinking turn and back restored Markdown, the
  Mermaid diagram, and the thinking block; reconnecting mid-thought produced
  exactly one live block. `Load earlier messages` added history without losing
  scroll position. The full suite passes 490 tests.
- **Keyboard:** focus rings visible; approval traps focus and returns it; Enter
  sends and Shift+Enter breaks; slash autocomplete and command palette support
  arrows, Tab, Enter and Escape; the model overlay supports search, arrows,
  Enter and Escape; `Ctrl/Cmd+K` and `Ctrl/Cmd+O` open the palette and explorer;
  Escape denies, closes dialogs, stops a running turn, and closes the mobile
  drawer.
- **Performance (Chromium, local server):** page load to network idle ~1.1s;
  live model overlay open ~198ms; skills overlay ~37ms. A seeded 300-turn
  transcript with code, images, tools, and thinking rendered ~1,600 DOM nodes
  in the initial window instead of ~10,500 when the same history was built in
  full; the observed session switch after load was ~23ms. Mermaid diagrams
  render on approach to the viewport. 0 console errors in an isolated page.
- **Streaming:** a provider that emits 200 thinking and 200 text deltas in one
  burst presented them in 18 and 9 visible steps respectively. Assistant text
  stays rendered Markdown throughout: headings, lists, tables, quotes and code
  blocks are already in the DOM while the caret is live, and later paints only
  replace blocks that changed. The stream caret disappears when the final
  render settles. No entrance animation is attached to streamed text. Scroll
  updates are coalesced to one frame, and content growth never cancels
  follow-the-tail; only an upward scroll does. A `Latest` pill returns to the
  tail after the reader scrolls away, and a pinned view re-settles when lazy
  blocks finish measuring.

- **Turn stats and context window (2026-11-18):** with a timed provider that
  reported 240 output tokens over one 420ms call, the finished reply showed
  `0.4s · 571 tok/s` beside the copy icon and the sidebar showed `1.5k / 200k`
  at `1% used`. A new chat reset the meter to `—` / `no usage yet`. The copy
  button remained functional alongside the stats, dark and light themes both
  cleared 4.5:1 for the faint stat text, a 760px viewport auto-collapsed the
  sidebar without overflow, and the browser logged 0 errors.
- **Native workspace picker (2026-11-17):** the footer path triggered the host
  picker bridge and switched to the selected directory with a workspace toast;
  the cancel path is covered by the protocol test. The GTK, macOS, and Windows
  dialogs themselves are not launchable in the headless audit host.
- **Pinned chats (2026-11-17):** the row menu showed **Pin**, moved the chat
  into a `Pinned` group above `Today`, and kept it there after reload; the menu
  then showed **Unpin** and returned the row to its dated group.
- **Contrast (2026-11-17):** selected question descriptions and tool-card
  summaries now use `--text-dim` on their raised surfaces, measuring 6.5:1 dark
  and 5.4:1 light. Detector is clean at 1440; the only mobile finding is a
  content-dependent line-wrap advisory.
- **Transcript width (2026-11-17):** at 1920×1080 with both sidebars open, the
  first transcript block measured 900px inside a 1360px main column while the
  composer stayed 768px. No horizontal overflow at 1440, 1920, or 390.
- **Question form (2026-11-17):** a two-question request rendered as a stacked
  form with single-select options, a multi-select group, custom-answer fields,
  and fixed Dismiss/Submit actions. Selecting `Web and runtime`, `Typecheck`,
  and `Docs` submitted the exact answer arrays and the turn continued; the tool
  card summarized the question instead of printing raw JSON.
- **Favicon (2026-11-17):** rendered at 16, 32, 48, 64, and 128px on light and
  dark chrome. The `A` is legible at 16px; the orbit and ringed nucleus resolve
  at 32px and above.
- **Agent and MCP overlays (2026-11-17):** the agent chip opened the profile
  list, switching to `reviewer` updated the chip and toast; the MCP overlay
  refreshed, connected `github`, and disconnected `filesystem`, with state and
  tool counts updating in place. The 390px header fits the icon-only agent chip
  without overflow.
- **Side panels (2026-11-17):** the goal panel rendered in dark and light at
  1440×900 and as a right drawer at 390×844 with no horizontal overflow. The
  header toggle and `Ctrl/Cmd+J` opened and closed it; arrow-key resizing moved
  it from 300px to 332px and persisted the width. The left sidebar resized from
  260px to 276px with the same keyboard contract and persisted width. Goal
  state seeded from durable history on load and from live events during a turn.
  The detector returned no primary findings at 1440×900 or 390×844; composer
  placeholder contrast is 6.4:1 dark and 6.6:1 light, and goal metadata is 12px.
- **Composer cleanup (2026-11-18):** the four suggestion chips and the
  `Atom-lite can make mistakes` line were removed from markup, styles, and event
  wiring. In the browser the home state is just the heading above the composer,
  a finished turn still reports its measured stats, and the DOM has no
  `.suggestion` or `.disclaimer` nodes in either state. No console errors.
- **Question dialog (2026-11-18):** the rebuilt dialog renders in dark and light
  at 1440×900 and dark at 390×844 with answered and unanswered questions,
  grouped choices, numbered steps, and a live `1 of 2 answered` count. Computed
  values confirm the 28px step column, zero-radius option rows with hairline
  dividers, and no inter-row gap; no horizontal overflow appeared at either
  width. Option groups carry ArrowUp/ArrowDown focus movement; the full suite
  passes 873 tests.

- **Right-hand workbench (2026-11-27):** the dock was audited in Chromium at
  1440×900, 1024×768, 390×844, and 320×700 with the new-tab page, file tree,
  PDF preview, Review, and terminal tabs open. No horizontal overflow, no
  undersized interactive targets, a visible 3px focus ring, and zero page or
  console errors. The detector returned no findings on the served page at
  1440 and 390; a source scan produced one false positive for the hidden
  lightbox `<img>` that is populated before display. Dark-theme secondary copy
  on raised dock surfaces measured 4.14:1 and was moved from `--text-faint` to
  `--text-dim`, now 6.46:1; light measures 5.37–5.99:1. The PDF canvas was 0px
  wide in the 380px dock; a container query now stacks annotations below the
  page and the default dock is 520px, giving a 282px canvas at 1440. Tab and
  action icons use authored sprite SVGs after Unicode glyphs were found in the
  rendered tabs.

- **Web terminal (2026-11-29):** the ghostty pane was driven against the real
  server at 1440×900, 1024×768, and 390×844 in both themes. A full-screen
  `top` session rendered its alternate screen and redrew after the divider
  widened the dock from 520px to 642px; `Ctrl+C` then ended it. Selection copy,
  paste through the emulator, a settled-selection **Quote** action inserting
  `> T05_SECOND` at the composer caret, modifier-click confirmation for an
  OSC 8 `https://example.com` link, refusal of a `file://` target, double-click
  rename with Enter saving and Escape cancelling, `Ctrl/Cmd+Alt+T` and
  `Ctrl/Cmd+\` focus, and replay under the light theme were exercised. A reload
  reattached three restored tabs as controllers with retained output; a second
  authenticated attachment observed and then took over, flipping the page role
  to observer. Closing a tab left its shell alive while the tab menu's
  **Close shell** ended it. Reduced motion gave the terminal overlays a 0s
  transition. Page width matched viewport width at every size, and the mobile
  canvas measured 297px inside its 343px surface. One limitation was seen:
  after `Ctrl+C` ended the full-screen program the pane kept its last rendered
  screen until replay.

- **Glass islands (2026-12-15):** the V2 direction from the `temp/` depth
  playground was promoted into `web/styles.css` and `web/workbench.css`:
  aurora page ground, frosted sidebar/main/goal/dock shells, glass
  composer, tool cards, user bubbles, role chip, and attachment chips,
  with directional separation shadows on flush panel edges. Verified in
  Chromium against the real server at 1440×900 (dark and light) and
  390×844: home state, conversation, tool-card surface, terminal in the
  workbench dock, composer focus ring, and the mobile sidebar drawer all
  read correctly with no horizontal overflow. The model overlay stayed
  centered (fixed layers are siblings of the panels, not descendants, so
  `backdrop-filter` containing blocks do not move them). Scrolling a
  25-card transcript measured the same frame rate with the blur on and
  forced off in headless Chromium (31 fps both). Reduced-transparency
  users get the opaque fallback tokens with no blur.

- **Delivery, lazy panes, and entrance motion (2026-12-15):** measured in
  Chromium (Playwright) against the real server before/after. Cold chat load:
  38 requests / 683KB transferred → 20 requests / 155KB (gzip with memoized
  compression; `styles.css` 72,102 → 12,427 bytes on the wire),
  DOMContentLoaded 297ms → 130ms. Repeat reload: 683KB → 6KB via ETag
  revalidation (the index page remains `no-store`). The workbench bundle and
  mention picker now load on first use (toggle, `Ctrl+Shift+R/T/J`,
  `Ctrl+Alt+P/T/R`, the first `@`); a persisted-open dock still loads at
  boot. Verified live: a terminal tab through approval to a working shell,
  Files tab, mention picker, boot-with-open-dock restore, and tab layouts
  surviving consecutive reloads — after fixing a restore race where
  synchronous tab registration persisted an empty layout over the saved one
  during the async probe window (a pruned layout also re-persists once, so
  tabs for deleted files stop re-probing a 404 on every boot). Modals, the
  approval dialog, popovers, and the toast gained short ease-out entrances
  and tool cards animate expand/collapse over 180ms of grid-row motion
  (verified by computed-transition sampling; headless screenshots catch
  mid-fade frames), all collapsing under `prefers-reduced-motion`. Dark
  `--text-faint` rose `#8f8f8f` → `#9c9c9c` so faint text on raised
  surface/glass grounds clears 4.5:1 (4.8–5.2 measured; was 4.1–4.4). Glass
  blur trimmed where the aurora is near-flat (shells 16px/1.4 → 12px/1.25,
  composer 18px/1.4 → 14px/1.25). Noted, pre-existing and unchanged: with a
  terminal focused, `Ctrl/Cmd+R` reaches readline reverse-search before the
  workbench toggle shortcut.

- **Composer column width (2026-12-22):** the V2 direction from
  `temp/composer-width-variants.html` was promoted for desktop only:
  `--thread-max` (768px) and `--transcript-max` (900px) were merged into one
  `--column-max: 900px` used by `.transcript > *` and `.composer-wrap`. In
  Chromium against the real server, the transcript block and composer both
  measured 900px with identical edges (400–1300 at 1440×900) at 1920, 1440,
  1280, and 1200; both filled identically at 1100 (808px), 1024 (732px), and
  900 (608px), and the home title stayed centered over the composer. Mobile is
  unchanged: at 768, 390, and 320 the transcript keeps its 12px gutters and the
  composer keeps its 10px gutters (744/748, 366/370, 296/300). History after
  reload stayed aligned; dark and light themes rendered correctly, no
  horizontal overflow at any tested width, no console errors.

- **Assistant avatar removal (2026-12-22):** the 24px round atom mark beside
  assistant replies was removed (`web/app.js`, `.msg-avatar` CSS, and the
  40/36/30px avatar-left offsets on thinking and suppressed-chat rows).
  Verified in Chromium against the real server at 1440×900 and 390×844, dark
  and light: no `.msg-avatar` or atom mark in live or history replies; prose,
  code block, inline preview, copy/stats row, thinking block, suppressed line,
  and suppressed summary all share the transcript column edges (400–1300 at
  1440; 12–378 at 390); no horizontal overflow, no console errors.

- **Web themes (2026-12-27):** the Settings gear now owns both independent
  axes: Mode (`System / Light / Dark`) and a 23-family Theme grid covering all
  36 TUI theme names, each family with dark and light CSS token blocks in
  `web/themes.css`. The sidebar footer theme toggle and the `/theme` slash
  command were removed, and `office-view.js` repaints spreadsheet previews on
  theme changes. Verified in headless Chromium (Playwright) against the real
  server at 1440×900 and 390×844: 23 cards and 3 mode segments render, Nord
  dark/light and High Contrast dark switch computed tokens, arrow/Home/End keys
  move selection, choices persist across reload, the mobile grid is two columns
  with no overflow, the slash menu has no `/theme`, and there are zero
  console/page errors or failed requests. Live refresh with all three surfaces
  open verified across Atom dark → Nord dark → Nord light → Dracula light →
  Dracula dark: inline iframe `--bg` followed every change; the terminal canvas
  was recreated and its background pixel followed (`[33,33,33]` →
  `[46,52,64]` → `[236,239,244]` → `[255,251,235]` → `[40,42,54]`); the XLSX
  header pixel followed (`[47,47,47]` → `[63,69,81]` → `[226,229,234]` →
  `[243,239,224]` → `[61,63,73]`); zero console/page errors. `tests/web/themes.test.mjs`
  checks token completeness, swatch parity, WCAG AA contrast (≥4.5:1) for
  text/status tokens, TUI-to-family mapping, and the removed controls;
  `tests/web/*` pass (174 tests).

Accepted limitation: `aria-live="polite"` on the transcript means a screen
reader may announce streamed updates; this is deliberate for a streaming
surface.

- **Unslop audit (2026-12-29):** ran the `unslop`, `design-taste-frontend`,
  `impeccable`, `taste-copywriting`, and `technical-writing` skills against the
  live server at 1440×900 and 390×844 in dark and light.

  Direction:

  - Product. Atom-lite is a local-first, model-agnostic coding agent for the
    terminal; the browser controls that same workspace runtime.
  - Character. Exact, workmanlike, a little warm.
  - World. A developer's workbench: workspace paths, file tabs, tool logs,
    keycaps, and terminal ink.
  - Moments. Tool cards, diffs, and the 23 user-selected theme palettes carry
    the color. The chrome stays quiet.
  - Signature. The live workspace path set in mono wherever the workspace is
    named.

  Audit, one line per sign from `unslop/references/signs.md`:

  - Surfaces and color: two radial aurora washes on `body`; frosted-glass
    panels with `backdrop-filter`, `--glass-shadow`, and directional
    `--separation-*` shadows in `styles.css` and `workbench.css`. No purple
    gradients, gradient text, colored glows, neon borders, or five-shade text
    tints.
  - Type: uppercase tracked labels in `.goal-title`, `.tool-group`,
    `files-state-kind`, `.sa-summary`; negative letter spacing on 12–24px text;
    `font-weight: 700` in `subagents.css`; mixed `--font-sans` stack with no
    hosted font request. Weights 400/500/600 and tabular figures stay.
  - Icons: authored one-set SVG sprite at 20px/1.75 stroke kept; `💭` emoji
    alongside an authored thought icon in `app.js`; `✓` text mark in the
    provider overlay in `app.js`.
  - Spacing: off-grid `7px` brand gap, `26px` mark, `19px` glyph, `14px/6px`
    group labels, `9px/10px/5px` chrome values; sidebar rows lacked a uniform
    token scale.
  - Copy: `What can I help with?` and `Ask anything` in `index.html`;
    `Pick where to go next.` in `workbench.js`; uppercase `PLAN` chip from
    `currentMode.toUpperCase()` in `app.js`; no exclamation marks, greetings,
    hype words, or fake claims.
  - Components: `28px` composer radius; `3px` blockquote side border;
    uppercase tracked tool-group header; real context meter and keycaps kept.
  - Layout: centered generic home headline with no workspace identity;
    900px transcript and composer columns kept.
  - Visuals: no generated images, blobs, or orbs; workspace content is the
    visual.
  - Motion: width/flex-basis transitions on `.sidebar`, `.wb-dock`,
    `.context-fill`, and `.files-tree-pane`; infinite `goal-review-pulse` on a
    static warning. Live-state loops (stream caret, thinking rail, mic and
    send pulses, rewrite chase) kept.
  - RTL/CJK: English-only UI, no RTL or CJK rules required.
  - Accessibility: duplicate `id="mode-label"` in `index.html` broke the
    Settings radiogroup `aria-labelledby`.

  Passes:

  1. Spacing. 4px token scale on brand, sidebar actions, group titles,
     context panel, composer, and tool-group header; uniform 40px sidebar rows
     (44px on coarse pointers).
  2. Color. Opaque tinted-neutral surfaces and `--border` hairlines replace
     aurora, glass, shadows, and reduced-transparency overrides; all 23 theme
     families keep their own ramps.
  3. Icons. Removed `💭` and `✓` text marks in favor of authored sprite icons.
  4. Copy. Home kernel names the active mode in plain words (replacing the
     earlier workspace headline at user request), composer says
     `Describe a coding task`, mode chip uses `modeText()`, workbench new tab
     names its three real actions.
  5. Type. Zero negative tracking under 24px, sentence-case labels, 500/600
     weights, bundled JetBrains Mono for code, paths, metadata, and wordmark.
  6. Layout. Left-aligned 900px kernel stack above the composer, 16px
     composer radius, 40px sidebar rows.
  7. Details. Fixed duplicate `id`, `1px` blockquote hairline, no width
     transitions on panel collapse or context fill.
  8. Visuals. No generated images for an Operate surface; no empty slots.
  9. Motion. `transform` replaces `width` on context fill; static goal-review
     notice no longer pulses; only state-driven motion remains.

  Verified in Chromium: dark/light at 1440×900, workbench open, Settings
  modal, Nord and Dracula theme families, and 390×844 with no horizontal
  overflow and 0 console errors. Text/status pairs measure 4.88:1 or higher in
  both modes, including `--brand` at 6.5:1 dark and 5.44:1 light on `--bg`.
  `impeccable detect` on the live URL returns `[]`; `look.mjs` reports no
  findings. All 199 `tests/web/*` tests pass. `npm run typecheck`,
  `npm run build`, `npm run docs:check`, `npm run packaging:lua:check`, and
  Prettier on all changed files pass. The full `npm test` run ran 3,169 tests:
  3,165 passed, 3 skipped, and 1 failed on a timing-sensitive subagent e2e
  assertion; that test file passed when rerun in isolation. Earlier full runs
  also failed only on the same load-sensitive LSP and subagent e2e assertions,
  which passed 4/4 in isolation.

- **Brand identity (2026-12-29):** built a new Atom-lite identity from scratch
  after replacing the old pink radial-gradient logo. The mark is an open orbit
  around a square nucleus on a 96-unit grid (ring radius 32, stroke 16, 270°
  arc with a 90° gap at 12 o'clock, 24×24 nucleus), drawn flat with no
  gradients, glows, or shadows. Assets live under `assets/brand/` with
  `BRAND.md` and `preview.html`: mark and wordmark in light, dark, and
  one-color variants, a lockup, square ink and paper avatars at 1024px, and
  1600×800 banners. The wordmark is JetBrains Mono Medium converted to paths,
  with the hyphen in Ember and `lite` at 72% ink. `web/favicon.svg`, the
  `#i-atom` sprite symbol, the sidebar wordmark, the model chip, and the
  default Atom theme accent were updated: `--brand` is `#F08A55` in dark and
  `#B4471A` in light, with `--link` and `--focus` aligned to it and the other
  22 theme families mapping `--brand` to their own `--link`. JetBrains Mono
  Regular and Medium were subset to Latin and bundled at `web/fonts/`
  (SIL OFL 1.1), served same-origin through the token-guarded static route.
  `tests/web/brand.test.mjs` covers asset completeness, geometry, absence of
  gradients, markup, and server MIME; `tests/web/home-surface.test.mjs` covers
  the home copy, unique ids, opaque surfaces, emoji removal, and motion rules.
