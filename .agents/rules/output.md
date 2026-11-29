---
trigger: always_on
---

# Output rules

1. If a command writes more than 30 lines, save the full output to handoff/out/<task>-<step>.txt. In the report, give the exit code and the last 15 lines.
2. Do not paste the pnpm-lock.yaml diff. Use `git diff -- . ":!pnpm-lock.yaml"` and `git diff --stat pnpm-lock.yaml`.
3. For a property-test failure, report only the shrunk events, with event names and key fields. Do not paste the fast-check path.
4. For a check, write "pass" or "fail", and give only the lines that failed.
5. Before each commit, run `pnpm -r typecheck`, `pnpm lint` and the test files that the commit changes. If a check fails, fix it in the same commit.
6. Paste command output as a copy. Do not type it again.
7. Copy command output into a report from the output file, with `Select-String` or `Get-Content`. Never retype output or rebuild it from memory. If you shorten it, write '[shortened]' and give the line range.
