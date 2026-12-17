---
trigger: always_on
---

# Session start (applies to every task)

1. Before doing anything else in a task, read AGENTS.md at the repo root and follow it.
2. Never open, print, or edit .env (or any file containing API keys).
3. Push small commits when the checks pass. See .agents/rules/git.md. If a task file or a ruling says "Do not push", that instruction wins.
4. For any non-trivial task: present a plan and wait for approval before writing code.
5. Paste verification commands with their exit codes. Follow .agents/rules/output.md for the length of the output.
6. After each task, append an entry to handoff/antigravity-log.md.
7. ASD-STE100 for all written output (.agents/rules/ste.md)