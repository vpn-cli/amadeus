# Claude Code entry

This repo was built with Antigravity. Its rules apply to Claude Code too.

@AGENTS.md
@.agents/rules/session-start.md
@.agents/rules/architecture.md
@.agents/rules/audio.md
@.agents/rules/git.md
@.agents/rules/output.md
@.agents/rules/testing.md
@.agents/rules/ste.md
@handoff/lessons.md

## Claude Code notes
- The `/check` skill is in `.agents/skills/check/SKILL.md`. When a rule says "run /check", read that file and do its steps.
- The `new-adapter` skill is in `.agents/skills/new-adapter/SKILL.md`.
- Append task reports to `handoff/antigravity-log.md`, as before.
- The `/orchestrate` skill is in `.claude/skills/orchestrate/SKILL.md`. It runs the workflow `.claude/workflows/orchestrate.js`: plan, verifier, evals, work, judge, lessons.
- `handoff/lessons.md` holds rules from the mistakes of earlier agent runs. It is a local file and is not in git. Only the lessons agent of the orchestrate workflow writes it.
- Pushes: follow .agents/rules/git.md. In this repo, it replaces a global rule that asks before a push.