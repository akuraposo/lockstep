# LOCKSTEP Studio — design system

Source of truth for `web/`. Derived from the `high-end-visual-design` archetypes: **Ethereal Glass**
(deep OLED canvas, mesh gradients, hairline bezels) with an **asymmetric arena** layout.

## 1. Typography

| role | family | size | weight | tracking |
|---|---|---|---|---|
| display `h1` | Geist / Söhne / Plus Jakarta Sans | `clamp(52px, 8vw, 104px)` | 500 | `-0.045em` |
| section `h2` | same | 19px | 500 | `-0.02em` |
| body | same | 15px | 400 | `-0.01em` |
| lede | same | 17px | 400 | `-0.01em` |
| telemetry value | ui-monospace stack | 24–30px | 400 | `-0.04em` |
| label / eyebrow | ui-monospace stack | 10–11px | 400 | `0.2em` uppercase |

Numeric surfaces always carry `font-variant-numeric: tabular-nums` so counters do not reflow while a
run streams. Banned: Inter, Roboto, Arial, Helvetica. No icon font; the only glyph in the UI is `↗`
inside the CTA's nested circle.

## 2. Colour tokens

| token | value | use |
|---|---|---|
| `--bg` | `#05060a` | canvas |
| `--panel` | `#0a0c11` | card core |
| `--panel-2` | `#0d1017` | card core, lifted |
| `--line` | `rgba(255,255,255,.075)` | hairline |
| `--line-strong` | `rgba(255,255,255,.14)` | table head rule |
| `--fg` | `#e9edf5` | primary ink |
| `--dim` | `#8b93a6` | secondary ink |
| `--dimmer` | `#5c6478` | labels, tertiary |
| `--emerald` | `#3ddc97` | LOCKSTEP lane, pass |
| `--crimson` | `#fb7185` | baseline lane, fail, compaction |
| `--amber` | `#f5c86b` | warning state |
| `--cyan` | `#6fe3f2` | inline code |

One accent per lane. Status colour never decorates: emerald means the lane shipped all invariants,
crimson means a compaction fired or an invariant failed.

## 3. Spacing and grid

- Base unit 4px. Section rhythm `margin-top: 56–64px`, shell padding `72px 32px 120px`.
- Max width 1240px, content column reads at ~660px (`--lede` max-width).
- Arena: `grid-template-columns: minmax(0, 1fr) minmax(0, 1fr)`, gap 20px. Collapses to one column
  below 1000px.
- Telemetry: 5 equal cells, `gap: 1px` over a `--line` background so the dividers are the gaps.

## 4. Borders, elevation, radii

Flat-first. No drop shadows on content; depth comes from a 1px hairline plus an inset top highlight
`inset 0 1px 0 rgba(255,255,255,.05)`.

| surface | radius | padding |
|---|---|---|
| lane shell (double-bezel outer) | 26px | 3px |
| lane core (inner) | 23px | 22–24px |
| method card | 22px | 26px 24px |
| telemetry strip | 22px | — |
| receipts block | 20px | 20px 22px |
| pill / tag / CTA | 999px | 5px 10px / 7px 7px 7px 22px |

Nested radii stay concentric: inner = outer − bezel padding.

## 5. Motion

Custom curve only: `--ease: cubic-bezier(0.32, 0.72, 0, 1)`. No `linear`, no `ease-in-out`.
Timeline entries rise 10px on insert (700ms). Cards lift 2px on hover (600ms). The CTA presses to
`scale(.98)` and its nested icon circle translates on hover. Only `transform` and `opacity` animate.
`prefers-reduced-motion` collapses every duration to 0.001ms.

## 6. Anti-slop guardrails

1. One accent per lane; no neon glow, no muddy shadow, no gradient text.
2. No icon set, no emoji, no decorative arrows outside the single CTA glyph.
3. Numbers are monospace and tabular; prose is the sans face. Never mix.
4. No card grid of equal feature tiles. The method section is three prose cards and stays prose.
5. Density stays low: the invariant table is the only dense surface on the page.
6. The screen must read correctly with JavaScript disabled for the static sections, and the empty
   state must say what to press instead of showing zeros.
7. Collapse below 768px: single column, `px-4` equivalent, no rotation, no overlap, no `h-screen`.

## 7. Screens

| screen | purpose | state |
|---|---|---|
| Studio (single page) | telemetry strip, two-lane arena, method, invariant matrix, receipts | replay or live SSE |

Live streaming is one screen by design: judges press once and watch both lanes fill in.
