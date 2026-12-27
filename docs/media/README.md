# Screenshots of the web client

This folder holds 14 screenshots of the web client. A script makes them in one keyless call, with the demo adapters and a fake microphone.

## Commands

Run each command from the repo root. Neither command needs an API key.

- `pnpm -C apps/web shots` builds the client and writes the 14 PNG files to docs/media.
- `pnpm -C apps/web shots:check` does the same run, but it writes the files to a new temp folder.
- The check mode checks each file and prints `SHOTS-CHECK PASS files=14`. After a pass, it removes the temp folder.
- After a failure, the check mode keeps the temp folder for a review.

The server runs with `VOICE_ADAPTERS=demo`. Thus the agent voice is a tone, and the call summary is a fixed fake text.

## Files

The shots show main at commit 9a9cb0f. The work of this task started at d8f0dc3. Then main got PR #100, which fixed a stuck tool turn of the demo call. The shots branch changed no file of apps/web/src. Later, the fix of the phone waterfall made waterfall-390x844.png again.

| File | Viewport | State that the file shows | Named state that the runner waits for |
|---|---|---|---|
| first-screen-1440x900.png | 1440 x 900 | The first screen before a call | `[data-testid="orb"][data-renderer="webgl"]` and `[data-testid="start-call-btn"]:not([disabled])` |
| first-screen-390x844.png | 390 x 844 | The first screen before a call | `[data-testid="orb"][data-renderer="webgl"]` and `[data-testid="start-call-btn"]:not([disabled])` |
| call-speaking-1440x900.png | 1440 x 900 | The agent speaks in turn 1 | `[data-testid="server-state"][data-state="SPEAKING"]` and 1 caption of each side |
| call-speaking-390x844.png | 390 x 844 | The agent speaks in turn 1 | `[data-testid="server-state"][data-state="SPEAKING"]` and 1 caption of each side |
| call-tool-turn-1440x900.png | 1440 x 900 | The answer of the order tool in turn 2 | 2 agent captions, the 2nd with 1042 and BlueDart, and `data-state="LISTENING"` |
| call-tool-turn-390x844.png | 390 x 844 | The answer of the order tool in turn 2 | 2 agent captions, the 2nd with 1042 and BlueDart, and `data-state="LISTENING"` |
| waterfall-1440x900.png | 1440 x 900 | The latency waterfall of the 2 turns | 2 `[data-testid="waterfall-turn"]` items, each section open |
| waterfall-390x844.png | 390 x 844 | The latency waterfall of the 2 turns | 2 `[data-testid="waterfall-turn"]` items, each section open |
| transcript-1440x900.png | 1440 x 900 | The saved transcript after the end of the call | 4 `[data-testid="session-transcript-item"]` items |
| transcript-390x844.png | 390 x 844 | The saved transcript after the end of the call | 4 `[data-testid="session-transcript-item"]` items |
| summary-1440x900.png | 1440 x 900 | The call summary | `[data-testid="call-summary"][data-status="ok"]` |
| summary-390x844.png | 390 x 844 | The call summary | `[data-testid="call-summary"][data-status="ok"]` |
| inspector-1440x900.png | 1440 x 900 | The call inspector with the call audio | `[data-testid="inspector-page"][data-state="loaded"]`, 2 turns and the audio metadata |
| inspector-390x844.png | 390 x 844 | The call inspector with the call audio | `[data-testid="inspector-page"][data-state="loaded"]`, 2 turns and the audio metadata |

## Motion and waits

- The browser context uses `reducedMotion: "reduce"`, the time zone UTC and the locale en-US.
- Each screenshot uses `animations: "disabled"` and shows only the viewport.
- The page URL has `?orb=webgl`. Headless Chromium draws the orb with software WebGL.
- Each shot waits for the named state in the table, not only for a fixed time. Each wait has a time limit, and a time-out stops the run.
- Before each shot, the runner finds each scroll box in the subject. If a box hides more than 1 px of content to the side, the run fails.
- The runner scrolls the subject of each shot into view. Then it waits for a stable scroll position: 2 reads of `window.scrollY`, 100 ms apart, must agree.
- The fake microphone plays 2 clips of `fixtures/audio/speech-normal.wav`, with 10000 ms of silence between them. The demo reply of turn 1 ends in this gap, so no barge-in occurs.

## Film grain

The film grain overlay of `body::after` stays on in each shot. The runner does not hide or change it.

Before each shot, the runner reads the computed style of `body::after`. If the opacity is not 0.09, the blend mode is not screen, or the background image has no feTurbulence, the runner stops.

## File size

Each file has a limit of 400000 bytes. If a screenshot is larger, the runner makes a palette PNG of it. The palette PNG has 256 colours. The runner selects them with a median cut, with no dithering.

The code is in `apps/web/e2e/png-shrink.ts`. It uses only node:zlib, so it adds no dependency.

The reason: the film grain adds noise to each pixel. Thus a lossless PNG of a large page area gets larger than 400000 bytes. In this run, 12 of the 14 files used the palette method.

| File | Bytes | Method |
|---|---|---|
| first-screen-1440x900.png | 188733 | palette |
| first-screen-390x844.png | 397020 | original |
| call-speaking-1440x900.png | 201024 | palette |
| call-speaking-390x844.png | 125709 | palette |
| call-tool-turn-1440x900.png | 206030 | palette |
| call-tool-turn-390x844.png | 122797 | palette |
| waterfall-1440x900.png | 379426 | palette |
| waterfall-390x844.png | 187790 | palette |
| transcript-1440x900.png | 355505 | palette |
| transcript-390x844.png | 198018 | palette |
| summary-1440x900.png | 289329 | palette |
| summary-390x844.png | 186015 | palette |
| inspector-1440x900.png | 233247 | palette |
| inspector-390x844.png | 361493 | original |

The total of the 14 files is 3432136 bytes.

## CI

CI does not run the check. Each run builds the client and does one call for each viewport. One run of `pnpm -C apps/web shots:check` took 95.9 s (n = 1 run).

The file `.github/workflows/ci.yml` did not change. Vipin decides if the e2e job of CI runs the check.

Task readme2 corrects the 2 names "fake adapters" in the container job of ci.yml: a comment and a step name.

## Licences

The runner uses Playwright (Apache-2.0) and its Chromium build. Both were already in the repo. The PNG code uses only node:zlib and adds no npm dependency.

## Findings

Each of the 14 files was examined. These items need attention:

- waterfall-390x844.png had a defect, which is now fixed. The table was 35 px wider than its scroll box, so the last bars were out of view.
- The fix: on a phone, the stage label can wrap, the track is narrower, and the axis shows only its end value.
- summary-1440x900.png: the fixed page header cuts the orb with a hard horizontal edge.
- The call summary in the summary and transcript shots is the fixed fake summary of the demo adapters. No model wrote it.
- The agent voice of the demo is a tone, not speech. A screenshot does not show this, but a video with sound does.

## Human steps

- Vipin looks at the 14 shots before task readme2 puts them in README.md.
- Vipin decides if CI runs `pnpm -C apps/web shots:check`.
- The WebM video is not made. It was an optional item of this task.
