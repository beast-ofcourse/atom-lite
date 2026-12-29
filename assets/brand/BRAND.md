# Atom-lite brand

The identity of Atom-lite: a local-first, model-agnostic coding agent for the
terminal.

## Name

Write `Atom-lite`. One word, one hyphen, capital `A`, lowercase `lite`.

Use the lowercase form `atom-lite` only for package names, CLI commands, paths,
and code, such as `npm install atom-lite` or `assets/brand/atom-lite-mark.svg`.

Never write `AtomLite`, `Atom Lite`, `Atomlite`, or `Atom-Lite`.

## Idea

The mark is an open orbit around a solid core.

- The ring is one continuous stroke that stops short and does not close. It is
  the agent loop, and the open gap is the room for local models, tools, and
  extensions.
- The core is a square nucleus. It is the small harness: the part that stays
  exact while the surface grows.
- The square geometry and the flat ink match the terminal. No glow, gradient,
  or perspective.

The orbit and the nucleus are the only two shapes in the system. Every asset
reuses them.

## Mark

| Property    | Value                                 |
| ----------- | ------------------------------------- |
| Grid        | `96 × 96`                             |
| Centre      | `48, 48`                              |
| Ring        | radius `32`, stroke `16`, `270°` arc  |
| Gap         | `90°`, centred at 12 o'clock          |
| Nucleus     | `24 × 24` square at `36, 36`          |
| Ring ink    | `#0D0D0D` on light, `#ECECEC` on dark |
| Nucleus ink | `#B4471A` on light, `#F08A55` on dark |

Every edge lands on a multiple of 4 units.

Sizes use whole pixels and scale in steps of 8: `16`, `24`, `32`, `48`, `64`,
`96`. The minimum size is `16px`. Below that, the gap and the nucleus blur
together.

Clear space is one stroke, `16` units on the grid, on every side. Nothing sits
inside that space.

The single-color mark (`atom-lite-mark-simple*.svg`) replaces the ember nucleus
with the ring ink for one-color print and stamps.

## Wordmark

The wordmark is `Atom-lite` in JetBrains Mono Medium, converted to paths. The
letterforms are monospaced and squared to match the mark.

- `Atom` uses the primary ink.
- `-` uses the accent.
- `lite` uses the primary ink at 72% opacity.
- The single-color wordmark (`atom-lite-wordmark-simple*.svg`) uses one ink.

| Background | Ink       | Accent    |
| ---------- | --------- | --------- |
| Light      | `#0D0D0D` | `#B4471A` |
| Dark       | `#ECECEC` | `#F08A55` |

Minimum height is `20px`, which is `134px` wide. Recommended heights are `20`,
`24`, `28`, `32`, `40`, `48`, and `64` px.

Clear space is one seventh of the wordmark height on every side.

JetBrains Mono is Copyright 2020 The JetBrains Mono Project Authors and is
licensed under the SIL Open Font License 1.1. The license text ships at
`assets/brand/OFL.txt` and `web/fonts/OFL.txt`.

## Lockup

`atom-lite-lockup.svg` and `atom-lite-lockup-dark.svg` place the mark on the
left and the wordmark on the right. The mark is `96` units high, the gap is
`32` units, and the wordmark is `80` units high.

Use the lockup when both shapes fit in the space. Use the mark alone for
app icons, avatars, favicons, and narrow chrome. Use the wordmark alone when
the mark already appears nearby.

## Colour

| Role           | Light                    | Dark                        |
| -------------- | ------------------------ | --------------------------- |
| Paper          | `#FFFFFF`                | `#212121`                   |
| Deep paper     | `#FBFBFB`                | `#171717`                   |
| Ink            | `#0D0D0D`                | `#ECECEC`                   |
| Secondary ink  | `#5D5D5D`                | `#B4B4B4`                   |
| Faint ink      | `#676767`                | `#9C9C9C`                   |
| Accent (Ember) | `#B4471A`                | `#F08A55`                   |
| Hairline       | `rgba(13, 13, 13, 0.10)` | `rgba(255, 255, 255, 0.12)` |

Measured WCAG 2.1 contrast:

| Pair                   | Ratio   |
| ---------------------- | ------- |
| `#0D0D0D` on `#FFFFFF` | 19.44:1 |
| `#0D0D0D` on `#FBFBFB` | 18.78:1 |
| `#B4471A` on `#FFFFFF` | 5.44:1  |
| `#B4471A` on `#FBFBFB` | 5.26:1  |
| `#ECECEC` on `#212121` | 13.63:1 |
| `#ECECEC` on `#171717` | 15.18:1 |
| `#F08A55` on `#212121` | 6.50:1  |
| `#F08A55` on `#171717` | 7.23:1  |

Ember is the only accent. It marks the nucleus, the wordmark hyphen, links,
focus rings, and text selection in the default Atom web theme. Every other
theme family maps `--brand` to its own `--link` so each theme keeps one accent.

One neutral ramp carries page, panels, borders, and text. Use the light assets
on light grounds and the dark assets on dark grounds. Never place the two-tone
assets on a colored ground where the ink and the suffix opacity stop reading.

## Avatar

- `atom-lite-avatar-ink.svg` and `atom-lite-avatar-ink-1024.png`: `#171717`
  ground, `#ECECEC` ring, `#F08A55` nucleus. Use on light profile surfaces and
  in square or circular crops.
- `atom-lite-avatar-paper.svg` and `atom-lite-avatar-paper-1024.png`: `#FBFBFB`
  ground, `#0D0D0D` ring, `#B4471A` nucleus. Use on dark profile surfaces.

The mark is `520px` on the `1024px` square, centred. Its corners stay inside a
512px-radius circle crop with 144px to spare, so the gap and the nucleus stay
visible after any platform crop.

## Banner

`atom-lite-banner.svg` and `atom-lite-banner-dark.svg` are `1600 × 800`. They
carry the lockup, the tagline, three product facts, the geometry spec, and the
repository path. Text is outlined, so the banner needs no installed fonts.

`atom-lite-banner.png` is the light banner rendered at `1600 × 800`.

## Web application

- `web/favicon.svg` is a `32px` ink tile with the mark: `#171717` ground,
  `#ECECEC` ring, `#F08A55` nucleus.
- `web/index.html` carries the mark as `#i-atom` on the `96` grid. The sidebar
  wordmark renders `Atom` in primary text, `-` in `--brand`, and `lite` in
  `--text-dim`, in the bundled JetBrains Mono.
- `web/styles.css` defines `--font-brand` and `--brand`. Both font weights
  (`400` and `500`–`600`) load from `web/fonts/` through the token-guarded
  same-origin server. No font request leaves the machine.
- The mark's nucleus uses `var(--brand)`. In the default Atom theme that is
  Ember; in the other 22 theme families it follows that theme's `--link`.
- Icons are the authored `24 × 24` SVG sprite at `1.75` stroke. They take the
  color of their text role. They never get their own color.

## Do

- Use the supplied SVG files at whole-pixel sizes.
- Keep one accent per surface.
- Keep clear space free of text and borders.
- Pair the mark with the product name `Atom-lite` in plain text when the context
  does not already name it.

## Do not

- Do not recolor the mark outside the palette above.
- Do not fill the mark with a gradient, glow, shadow, or outline.
- Do not rotate, skew, squash, or crop the mark.
- Do not add a letter `A` inside the nucleus.
- Do not place the two-tone assets on a colored background.
- Do not render the wordmark below `20px` high or the mark below `16px`.
- Do not use emoji as icons or status marks.

## Files

| File                                 | Use                                      |
| ------------------------------------ | ---------------------------------------- |
| `atom-lite-mark.svg`                 | Mark on light backgrounds                |
| `atom-lite-mark-dark.svg`            | Mark on dark backgrounds                 |
| `atom-lite-mark-simple.svg`          | One-color mark on light backgrounds      |
| `atom-lite-mark-simple-dark.svg`     | One-color mark on dark backgrounds       |
| `atom-lite-wordmark.svg`             | Wordmark on light backgrounds            |
| `atom-lite-wordmark-dark.svg`        | Wordmark on dark backgrounds             |
| `atom-lite-wordmark-simple.svg`      | One-color wordmark on light backgrounds  |
| `atom-lite-wordmark-simple-dark.svg` | One-color wordmark on dark backgrounds   |
| `atom-lite-lockup.svg`               | Mark plus wordmark on light backgrounds  |
| `atom-lite-lockup-dark.svg`          | Mark plus wordmark on dark backgrounds   |
| `atom-lite-avatar-ink.svg`           | Square avatar on light surfaces          |
| `atom-lite-avatar-ink-1024.png`      | `1024px` avatar on light surfaces        |
| `atom-lite-avatar-paper.svg`         | Square avatar on dark surfaces           |
| `atom-lite-avatar-paper-1024.png`    | `1024px` avatar on dark surfaces         |
| `atom-lite-banner.svg`               | `1600 × 800` banner on light backgrounds |
| `atom-lite-banner-dark.svg`          | `1600 × 800` banner on dark backgrounds  |
| `atom-lite-banner.png`               | `1600 × 800` rendered light banner       |
| `preview.html`                       | Side-by-side brand sheet                 |
| `OFL.txt`                            | JetBrains Mono license                   |

## Credits

Mark concept and identity: Atom-lite contributors. Wordmark outlines: JetBrains
Mono Medium, Copyright 2020 The JetBrains Mono Project Authors, SIL Open Font
License 1.1.
