# ADR 0003: Functional core and imperative shell for the session

Status: Accepted. Date: 2026-12-23. Decision date: 2026-11-28 (`docs/DESIGN.md`, line 3).

## Context

One call has many concurrent event sources: mic frames, VAD, STT, LLM tokens, tool results, TTS audio, client interrupts and timers. A late event from an aborted turn must not change a newer turn. The design must make these races testable without real time and without providers.

## Decision

- `apps/server/src/session/reducer.ts` is a pure function: `(state, event) => { state, effects }`.
- Each event carries `at`, a monotonic time in ms from the runtime. The reducer never reads `Date.now()`, `performance.now()` or a clock object.
- Timers are effects (`schedule_timeout`, `cancel_timeout`). The turn abort is an effect too (`create_turn_abort`, `abort_turn`).
- An event with a stale turn ID, request generation or timer generation leaves the state unchanged.
- The runtime, `apps/server/src/runtime/session-runtime.ts`, does all side effects: sockets, timers, adapters and the database. It gets its clock by injection: `SystemClock` in production, `VirtualClock` in tests.
- `apps/server/src/vad/segmenter.ts` and `apps/server/src/pipeline/chunker.ts` follow the same rule. Neither file has an import statement.
- ESLint enforces the rule in `apps/server/src/session/**`. It forbids timers, `performance`, `fetch`, `process`, `crypto`, `Date.now()`, `Math.random()` and `new Date()`.

## Options not chosen

- **An injectable clock inside the reducer.** `docs/DESIGN.md` §3 forbids it, and each event brings its own time. Judgement: thus the same event list always gives the same result. The property test checks this.
- **State logic inside the runtime, with real timers and direct I/O.** The repo records no explicit comparison. Judgement: each of the 44 table rows would then need async tests with fake timers or mocks.

## Consequences

Good:

- Tests drive each row of the transition table with plain data. The files follow the 44 rows: `reducer.rows-01-13.test.ts`, `reducer.rows-14-27.test.ts` and `reducer.rows-28-44.test.ts`.
- `reducer.property.test.ts` uses `fast-check` to run random event sequences. It checks 16 invariants, for example determinism, no mutation and no exit from `ENDED`.
- `reducer.regressions.test.ts` keeps known defects as fixed tests.
- `segmenter.test.ts` uses synthetic probability sequences, with no ONNX runtime.
- The eval runner drives the real runtime on virtual time (ADR 0005).

Bad:

- The reducer is large. `reducer.ts` has 2868 lines. The three row test files have 1425, 1731 and 1856 lines (`wc -l`, 2026-12-23).
- Each new event type needs a result in all 5 state columns of the table.
- The ESLint purity rules cover `session/` only. `vad/` and `pipeline/` get the adapter boundary rules, but not the clock and timer rules. Thus only review and tests keep the segmenter and the chunker pure.
- Some docs are out of date. `docs/ARCHITECTURE.md` §3 names `session/runtime.ts`, but the runtime is in `src/runtime/` (`docs/DESIGN.md` §3, note H1).

## Evidence

- `docs/DESIGN.md` §3, lines 338–343: pure signature, `at` from the runtime, no clock in the reducer, timer and abort effects.
- `docs/DESIGN.md` §3, lines 346–357: 11 reducer invariants. Line 350: a stale event leaves the state unchanged.
- `docs/DESIGN.md` §3.3, lines 626–673: each cell transitions or is explicitly ignored. Rows 1 to 44, with 5 state columns.
- `apps/server/src/session/reducer.property.test.ts`, lines 27–28: default seed 20261128 and 2000 runs.
- Same file, line 1019: "holds all 16 reducer invariants across state-aware random runs".
- `eslint.config.mjs`, lines 20–108: adapter boundary rules for `apps/server/src/**`, and for `session/`, `pipeline/` and `vad/`.
- `eslint.config.mjs`, lines 110–274: purity rules for `apps/server/src/session/**` only.
- `apps/server/src/runtime/clock.ts`, lines 13 and 26: `SystemClock` and `VirtualClock`.
- `.agents/rules/testing.md`, lines 10 and 12: table-driven reducer tests; segmenter tests on synthetic probability sequences.
- `docs/ARCHITECTURE.md` §3, line 97: principle 1 names `session/runtime.ts`.
