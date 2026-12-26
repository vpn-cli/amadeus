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

## Phone check at 390 x 844

This check examines the page on a phone for 2 defects. Rows S1 and S2 of the `/unslop` audit of pull request #5 gave these defects.

- Row S1: a horizontal overflow of the page.
- Row S2: reveal blocks that are absent from the accessibility tree, so a screen reader cannot read them.

### Command and pass rule

Run `pnpm -C apps/web test:e2e:phone` from the repo root. The command builds apps/web, then runs `apps/web/e2e/phone.e2e.ts`. It prints the 2 results and the status PASS or FAIL.

In CI, `pnpm --filter @amadeus/web test:e2e` runs the same check after the echo check. The exit code is 0 for PASS, 1 for a fail of the pass rule and 2 for an error.

Pass rule: overflow = 0 px in each of the 4 overflow cases, and absent = 0 in each of the 2 reveal cases.

The check needs no API key and makes no live call. The script starts the API server with `VOICE_ADAPTERS=fake` and a vite preview of `apps/web/dist`. Headless Chromium uses a fake microphone.

### What the script measures

- Viewport: 390 x 844.
- Overflow: `scrollWidth` minus `clientWidth` of the root element, in px. There are 4 cases: the landing first screen and the call screen, each with `?orb=webgl` and `?orb=css`.
- The call screen is a call in echo mode, at state LISTENING.
- Reveal blocks: before a scroll, the script examines each `[data-reveal]` block of the landing page. There are 2 cases: reduced motion off and reduced motion on.
- A block is absent if the Playwright function `locator.ariaSnapshot()` gives an empty text for it.
- Controls of the method: a temporary 150vw element gives an overflow of 195 px. A block with `visibility: hidden` is absent, and a block with `opacity: 0` is present.

### Results

"Before" is the page of the base commit f1f6ebf, with no correction. "After" is the page with the 2 corrections. Each value comes from one run.

| Case | Before | After | Sample size |
| --- | --- | --- | --- |
| Overflow, landing, webgl | 61 px | 0 px | n = 1 run |
| Overflow, landing, css | 61 px | 0 px | n = 1 run |
| Overflow, call, webgl | 61 px | 0 px | n = 1 run |
| Overflow, call, css | 61 px | 0 px | n = 1 run |
| Reveal, reduced motion off | 11 of 11 blocks absent | 0 of 11 blocks absent | n = 1 run |
| Reveal, reduced motion on | 0 of 11 blocks absent | 0 of 11 blocks absent | n = 1 run |

Before the corrections, `scrollWidth` was 451 px and `clientWidth` was 390 px in each overflow case (n = 1 run). The elements past the right edge were `.orb-stage` and, with WebGL, the orb canvas.

The status of the script was FAIL before the corrections and PASS after the corrections (n = 1 run each).

### Corrections

1. Overflow (audit row S1): `overflow-x-clip` on the landing hero section and on the call screen, in `apps/web/src/App.tsx`. The orb and its canvas keep their size.
2. Reveal blocks (audit row S2): the reveal tween in `apps/web/src/landing/useLandingMotion.ts` animates only `opacity` and `y`, in place of `autoAlpha`.

`autoAlpha` also sets `visibility: hidden`, and that removes a block from the accessibility tree. With reduced motion on, the hook loads no motion library, so that page does not change.

The unit tests `apps/web/src/App.test.tsx` and `apps/web/src/landing/useLandingMotion.test.tsx` examine the 2 corrections.

### Screenshot comparison at 1440 x 900

The wide mode of the script takes 4 screenshots at 1440 x 900: landing webgl, landing css, call webgl and call css. The flag `--wide-shots` starts the wide mode.

The screenshots use a paused Playwright clock, a seeded `Math.random` and reduced motion. Thus 2 runs of the same page give the same image.

- Control before the change: 2 runs gave the same SHA-256 for 4 of 4 screenshots (n = 2 runs). A third run gave the same result (n = 1 run).
- After the overflow correction: 4 of 4 screenshots had the same SHA-256 as before the change (n = 1 run). Thus the orb looks the same at 1440 x 900.

The reveal correction does not change these screenshots. They use reduced motion, and with reduced motion the hook loads no motion library.

### Licence

The check uses Playwright (Apache-2.0), which apps/web already has as a dependency. The task adds no new library.

### Not corrected

This task corrects only audit rows S1 and S2. Audit rows S3 to S26 and R1 to R10 are not corrected.

### Human steps

1. Open the page on a real phone. Make sure that the page has no horizontal scroll and that the orb looks correct.
2. Do one pass with a screen reader on the landing page. Make sure that it reads each reveal block before a scroll.
