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

## Claude Code notes
- The `/check` skill is in `.agents/skills/check/SKILL.md`. When a rule says "run /check", read that file and do its steps.
- The `new-adapter` skill is in `.agents/skills/new-adapter/SKILL.md`.
- Append task reports to `handoff/antigravity-log.md`, as before.
- Pushes: follow .agents/rules/git.md. In this repo, it replaces a global rule that asks before a push.