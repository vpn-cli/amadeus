---
name: check
description: Run the typecheck, the lint, the unit tests and the recorded-audio integration tests, then report the results.
---

# `/check` quality gates

Run these commands from the repo root, in this sequence:

1. `pnpm typecheck`. The root script runs `pnpm -r typecheck` in each package.
2. `pnpm lint`. The root script runs ESLint on the repo with the ESLint rule for the adapter import boundary.
3. `pnpm test`. The root script runs `pnpm -r test`, and each package runs its Vitest tests. This step also runs the recorded-audio integration tests in `apps/server/src/runtime/recorded-audio.int.test.ts`. No test uses an API key.

## Recorded-audio integration tests

The recorded-audio integration tests are in `apps/server/src/runtime/recorded-audio.int.test.ts`. They use no API key.

Step 3 runs these tests. The `test` script of `apps/server` runs Vitest with its default include pattern. That pattern matches each file that ends in `.test.ts`, and this file ends in `.test.ts`.

In CI, the `Server coverage` step of the job `coverage` in `.github/workflows/ci.yml` runs these tests one time. The job `ci` does not run the tests of `apps/server`, `packages/audio` and `packages/protocol`.

No package.json has a separate script for these tests. To run only this file, run this command from the repo root:

`pnpm -C apps/server exec vitest run src/runtime/recorded-audio.int.test.ts`

These tests have real-time margins, and CPU load can cause a failure. If only this file fails, run it alone one time before you report a failure.

## Report

- If a command fails, stop. Find the root cause and repair it. Then run the command again.
- For each command, write "pass" or "fail" and the exit code.
- For each test command, give the test counts from the output.
