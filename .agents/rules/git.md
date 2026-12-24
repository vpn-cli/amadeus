---
trigger: always_on
---

# Git Workflow & Small Commits

- **Keep every commit tiny and single-purpose:** One discrete, verified step per commit (e.g., `.gitignore`/config, one module, its tests, one bug fix, or one doc/rule update). Never bundle unrelated changes into a single catch-all commit.
- **Commit immediately after verification:** Run the relevant check (`/check`, `pnpm typecheck`, `pnpm test`, or spike run) and verify it passes before committing.
- **Conventional Commits:** Use clear prefixes (`feat:`, `fix:`, `refactor:`, `test:`, `docs:`, `style:`, `chore:`) with optional scope (e.g., `feat(vad): ...`, `docs(rules): ...`).
- **Never commit untracked local/sensitive artifacts:** Keep `.env*`, local SQLite DBs, downloaded ONNX models/WAVs (`spikes/**/out/`), and `Technical Assignment.pdf` out of git.

## Commits and pushes (2026-12-18)

1. Make small commits. One commit holds one change with one purpose.
2. Before each commit, run the checks for the changed code: pnpm -r typecheck, pnpm lint, and the tests of each changed package. For a docs-only commit, run the encoding check.
3. Push after each commit when all of these are true:
   - All checks in rule 2 pass.
   - No STOP rule is open.
   - No test or assertion was removed, skipped or made weaker to get a pass.
   - The commit contains only the files of this change.
4. Push the current branch only. Change main through a pull request, so that CI runs before the change is on main. Merge the pull request into main with a merge commit, without a question to Vipin, when all of these are true (Vipin, 2026-12-23 and 2026-12-24):
   - CI of the pull request passes.
   - No STOP rule is open for the pull request.
   - The change does not touch a human-owned contract (packages/protocol/** or apps/server/src/adapters/types.ts).
   If one of these is not true, the merge waits for Vipin.
   An open human step (for example a voice test or a live run) does not stop the merge. Vipin wrote on 2026-12-24: "you have the liberty to merge any pull requests".
   After such a merge, keep the step in the list of human steps. Say in the report that the code is on main and that the step is open.
5. Work that waits for a decision or a measurement stays on its own branch. Push that branch, but do not merge it.
6. Never use git push --force, git push -f or git add -f. Never push .env or a file that contains a key.
7. After a push to main, report the commit hash and the CI status when it is available. If CI fails, fix CI first, before other work.
8. If a task file or a ruling says "Do not push", that instruction wins over this rule.
