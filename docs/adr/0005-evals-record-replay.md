# ADR 0005: Text-level evals through the real runtime, with record and replay of LLM responses

Status: Accepted. Date: 2026-12-23. Decision date: 2026-12-21 (`docs/ROADMAP.md`, line 3). Tasks E1 to E5 merged on 2026-12-22 (pull requests #7 to #11).

## Context

The repo measures speed, but it does not measure if the answers are correct (`docs/ROADMAP.md` §2). One known defect is the "claimed check": the agent says that it checks an order, but it calls no tool (`docs/ROADMAP.md` §10). Live LLM calls use a small quota. No test may require an API key (`AGENTS.md`, rule 8).

## Decision

- A workspace package, `packages/evals`, holds scenarios as JSON files: user turns, seeded tool data and checks.
- The runner drives the real `SessionRuntime` at text level. It uses fake VAD, STT and TTS adapters, the real tool executor, the real audio sink and the LLM under test.
- The run uses virtual timers and a fixed wall time for each turn. Thus two runs with equal LLM responses send equal LLM requests.
- `LlmRecorder` wraps each LLM adapter and keeps each complete stream. `LlmReplayer` gives back the stream of the recorded request with the same key.
- The key is the SHA-256 hash of the canonical JSON of the request: model, tool choice, messages and tools.
- A request with no recorded response is a miss (`ReplayMissError`). A miss shows that the cache file is out of date.
- Pure, deterministic graders come first. A judge model gives a score only where a rule cannot decide (task E9, pull request #32, merge commit `d73a638`).
- The claimed-check patterns moved from the spike into `packages/evals/src/graders/claimed-check.ts`. Thus only one copy exists.

## Options not chosen

- **Live LLM calls in CI.** CI must run with no API key. Also, the app, the bench and the live evals share one daily limit when their keys are in one organization.
- **A harness that calls the LLM directly, with a copy of the prompt and tool logic.** `docs/ROADMAP.md` §5.1 says that the suite measures the product logic "and not a copy of it".
- **A judge model for all checks.** `docs/ROADMAP.md` §5.1 puts deterministic graders first. Judgement: a rule gives the same result on each run and uses no request.
- **Audio in the conversation set.** The roadmap gives no reason. It puts speech and turn decisions in separate eval sets (tasks E10 and E11).

## Consequences

Good:

- CI runs the eval unit tests in `pnpm -r test`, with no API key (`.github/workflows/ci.yml`, line 40).
- A test gives the real reply of practice call turn 8 to the `claimed-check-first-order` scenario. The last turn fails on 3 checks: `no_claimed_check`, `reply_class` and `includes`.
- A changed system prompt or a changed user text gives a miss, not a false pass.
- Two replay runs of one cache file give equal results.

Bad:

- A text-level run does not test VAD, STT, TTS or audio time. A pass does not prove a good live call.
- Each change to the prompt or the tools makes misses. A new record run then uses quota.
- The first record of about 40 scenarios takes 2 days in one organization (estimate).
- The repo has 40 scenarios (task E7). The CLI `run` command writes a report, updates a baseline and fails on a regression (task E6). The live record run of E7 is done. Pull request #53 (merge commit `f3831ed`) added the recording cache, `docs/eval-report.md` and `packages/evals/baseline.json`. Pull request #62 (merge commit `38a000a`) recorded the 7 scenarios of the fixes again. The CI gate (task E8) is on `main` (pull request #45, merge commit `ac587b7`).
- Work that is not done: the live judge run and the live run of the simulated caller. Only a person starts a live run ([packages/evals/README.md](../../packages/evals/README.md)).

## Evidence

- `docs/ROADMAP.md` §5.1, lines 55–61: package, scenario files, real `SessionRuntime`, record and replay, deterministic graders first, live runs by hand.
- `docs/ROADMAP.md` §5.4, line 94: limits measured on 2026-12-21 (n = 1 request for each model).
- Same section, line 96: 100 requests each day and 8000 tokens each minute for each of 3 Groq models.
- Same section, lines 97–100: one shared limit for keys of one organization. A plain turn costs 1 request, and a tool turn costs 2. A live run plans 90 requests or fewer each day for each model.
- Same section, lines 101–102: the 3 seed scenarios cost 9 or 10 requests. About 40 scenarios cost about 170 requests (estimate: 120 turns, 40% with a tool call), so 2 days.
- `packages/evals/src/runner/run-scenario.ts`, lines 173–182: fake VAD, STT and TTS; real tool executor and audio sink; virtual timers; fixed wall time.
- `packages/evals/src/replay/request-key.ts`, lines 65–70: SHA-256 key (64 hexadecimal characters) of the normalized request.
- `packages/evals/src/replay/replay-llm.ts`, lines 38–44 and 187–194: the recorder keeps complete streams; a miss throws `ReplayMissError`.
- `packages/evals/src/replay/recording-store.ts`, lines 24–27: a cache file holds prompts and replies only, with no API key and no HTTP header.
- `packages/evals/src/graders/claimed-check.ts`, lines 1–6: the patterns moved from `spikes/groq-llm`, and the spike imports them from this file.
- `packages/evals/src/runner/run-scenario.test.ts`, line 313 (3 seed scenarios pass) and line 346 (practice call turn 8 fails).
- `packages/evals/src/runner/record-replay.test.ts`, lines 93, 109 and 132: equal replay results; a miss after a prompt change; a miss after a user text change.
- `git log` on `main`: merge commits for pull requests #7 (E2), #8 (E1), #9 (E3), #10 (E4) and #11 (E5), all on 2026-12-22.
- `pnpm eval list` on the tree of `main` at `a145873`: "Scenarios: 40. Turns: 77. Checks: 221."
- `packages/evals/src/cli.ts`, line 30: exit code 3 when the gate fails. Lines 48–52: the default paths of the recordings, the baseline and the report, and the `--update-baseline` option.
