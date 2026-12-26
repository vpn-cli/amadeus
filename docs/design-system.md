# Design system: apps/web

This file records the design references and the design tokens of the web client. The direction is calm and dark: a near-black background, one accent colour, large clean type, and a WebGL orb that reacts to voice.

## References

Research date: 2026-12-18. Source: Awwwards listing pages `websites/webgl/`, `websites/dark/`, `websites/artificial-intelligence/` and `websites/minimal/`. All four pages loaded.

Awwwards gives tags for each site, but no colours and no fonts. The principles below are general principles. They come from the Awwwards tags and descriptions. We do not copy layouts, code, images, text, logos or 3D models.

| # | Site | Awwwards page | Principle that we use |
|---|---|---|---|
| 1 | Instinctor Voice (AI receptionist; tags Minimal, 3D, WebGL) | https://www.awwwards.com/sites/instinctor-voice | Keep the layout sparse. One animated 3D object carries the visual weight. |
| 2 | ARTIS: From the Milky Way to a Microbe (tags Storytelling, Transitions, GSAP, Three.js) | https://www.awwwards.com/sites/artis-from-the-milky-way-to-a-microbe | Tell the story one step at a time on scroll. Each step links to the next. |
| 3 | Immersive Personal Portfolio (tags Minimal, Typography, WebGL) | https://www.awwwards.com/sites/immersive-personal-portfolio | Use few type sizes with large steps between them. |
| 4 | The Shape of Intelligence (AI list, Honorable Mention) | https://www.awwwards.com/sites/the-shape-of-intelligence | Give an abstract shape to an invisible process. The orb shows the state of the agent. |
| 5 | Krause Studio (dark mode) (dark list) | https://www.awwwards.com/sites/krause-studiotm-dark-mode | Use a near-black background with light text. Use colour only for the action and the live state. |
| 6 | Sony Walkman, 2026 (minimal list) | https://www.awwwards.com/sites/sony-walkman-2026 | Give the product wide empty space. Use one strong headline for each screen. |
| 7 | Spur Intelligence (AI list) | https://www.awwwards.com/sites/spur-intelligence | Show measured numbers as large figures with a short label and a unit. |
| 8 | Quynh Folio (minimal list, Site of the Day 2026-12-17) | https://www.awwwards.com/sites/quynh-folio | Use slow, soft motion with long ease-out curves. Do not use fast movement. |

Limits of this research:
- Sites 1 to 3: we read the Awwwards site page (tags and description).
- Sites 4 to 8: we read only the Awwwards listing pages. We did not open their site pages.
- We did not open the live sites. Thus the principles come from the tags, not from the rendered designs.

## Tokens

The tokens are in `apps/web/src/styles/tokens.css`. The `@theme` block makes each token a CSS variable and a Tailwind utility (for example `bg-surface`, `text-muted`, `rounded-md`). Do not use a colour or a spacing value that is not a token.

### Colours

The page uses one near-black background, two surface steps, light text and one accent. The default Tailwind palette is removed (`--color-*: initial`), so only these colours exist.

| Token | Value | Use |
|---|---|---|
| `--color-bg` | `#0b0c0e` | Page background. Also the pupils and the lid lines of the orb eyes. |
| `--color-surface` | `#15171a` | Panels and cards. |
| `--color-raised` | `#1d2024` | Controls and table headers on a surface. |
| `--color-line` | `#2a2e34` | Borders and dividers (not for text). |
| `--color-text` | `#ecedef` | Body text and headings. Also the whites of the orb eyes. |
| `--color-muted` | `#9ca3ad` | Labels and secondary text. |
| `--color-accent` | `#8ed6c4` | The primary action, the live state and focus rings. |
| `--color-accent-ink` | `#062420` | Text on the accent colour. |
| `--color-error` | `#ff8f84` | Error text and error borders. |
| `--color-blush` | `#f2a6b8` | Cheeks of the orb face only. Not for text. |
| `--color-iris` | `#9aa6ff` | Orb iridescence and studio light only. Not for text. |

WCAG contrast (computed with the WCAG 2.x relative luminance formula). All text pairs pass AA (4.5:1 for normal text):

| Text | Background | Ratio |
|---|---|---|
| text | bg / surface / raised | 16.70 / 15.33 / 13.96 |
| muted | bg / surface / raised | 7.69 / 7.06 / 6.43 |
| accent | bg / surface | 11.71 / 10.75 |
| accent-ink | accent | 9.81 |
| error | bg / surface | 8.87 / 8.14 |

### Type

The type scale uses a ratio of 1.25 from 16 px, with few sizes and large steps. `--text-3xl` and `--text-display` are fluid (`clamp`), for section headings and the hero name.

- `--font-sans`: Hanken Grotesk Variable (SIL OFL 1.1, `@fontsource-variable/hanken-grotesk`).
- `--font-mono`: JetBrains Mono Variable (SIL OFL 1.1, `@fontsource-variable/jetbrains-mono`), for numbers and telemetry.
- Sizes: `xs` 12 px, `sm` 14 px, `base` 16 px, `lg` 20 px, `xl` 25 px, `2xl` 31 px, `3xl` 39 to 61 px, `display` 56 to 144 px.

### Spacing

Spacing uses a 4 px base unit (`--spacing`). Two fluid tokens give the page gutter (`--spacing-gutter`, 20 to 48 px) and the space between landing sections (`--spacing-section`, 96 to 192 px).

### Radii

Radii are small on controls and larger on panels: `--radius-sm` 6 px, `--radius-md` 12 px, `--radius-lg` 20 px, `--radius-pill` for buttons and status chips.

### Shadows

Shadows are soft and dark. `--shadow-raised` lifts a panel from the background. `--shadow-accent` gives a quiet glow to the primary action only.

### Motion

Motion is slow and soft. Use `--ease-out-soft` for elements that enter and `--ease-in-out-calm` for state changes. Durations: `--duration-fast` 160 ms, `--duration-base` 280 ms, `--duration-slow` 600 ms, `--duration-scene` 1200 ms. If `prefers-reduced-motion` is set, all durations become 0 ms.

### Focus

Each focusable element shows a 2 px accent outline with a 3 px offset on `:focus-visible`.

## Locked items

A locked item is a decision of the owner. A design pass, a lint fix or an audit must not remove or change a locked item. Only the owner can change a locked item.

### Film grain overlay (decision ui5-1)

The owner made this decision on 2026-12-24. The rule is `body::after` in `apps/web/src/index.css`. A comment at the rule says that the overlay is locked.

| Property | Locked value |
| --- | --- |
| `z-index` | `9999` |
| `pointer-events` | `none` |
| `background-size` | `200px` |
| `background-image` | SVG feTurbulence data URI |
| Dark theme | `mix-blend-mode: screen`, `opacity: 0.09` |
| Light theme | `mix-blend-mode: multiply`, `opacity: 0.06` |

The overlay has `position: fixed` and `inset: 0`. Thus it covers the viewport and does not move in a scroll. It adds no scroll width and no scroll height. It takes no pointer event, so each control works as before.

Only the selector `html[data-theme="light"]` applies the light values. Today the app sets no `data-theme` and has only a dark theme. Thus each page uses the dark values. The rule does not use `prefers-color-scheme`.

The texture is a data URI in the CSS. It adds no image file, no network request and no npm dependency.

| feTurbulence attribute | Value |
| --- | --- |
| `type` | `fractalNoise` |
| `baseFrequency` | `0.8` |
| `numOctaves` | `3` |
| `stitchTiles` | `stitch` |

These are the final feTurbulence parameters of this task. The owner has not approved them yet.

Checks:

- `pnpm -C apps/web test:e2e:grain` compares the computed style of `body::after` with the locked values at 1440 x 900 and at 390 x 844.
- The unit test `apps/web/src/styles/film-grain.test.ts` reads the rule in the CSS. `pnpm -C apps/web test` runs it.

The barge-in measurements before and after the change are in [film-grain.md](film-grain.md).

### Orb face (decision ui5-2)

The orb face has 2 eyes and no mouth. The cheek blush stays (`--color-blush`). This section records the decision only. It proposes no change to the orb.
