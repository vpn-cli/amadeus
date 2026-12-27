---
name: orchestrate
description: Run a task through the orchestrate workflow. An orchestrator divides the task into small subtasks, a verifier writes the checks before code and checks each worker, a judge runs evals on the final solution, and a lessons agent records the mistakes. Use for "/orchestrate <task>", or when Vipin asks to orchestrate a task or to run it with the agent workflow.
---

# /orchestrate <task>

This skill starts one run of the workflow `.claude/workflows/orchestrate.js`.
You are the session that starts the run. The workflow does the work. You prepare the run, and you report the result.

## What one run does

| # | Stage | Agent | Result |
|---|---|---|---|
| 1 | Plan | orchestrator (Opus, xhigh) | Small subtasks. Each has files, interfaces, acceptance criteria. |
| 2 | Evals | orchestrator | Evals for the full task, written from the task text before code exists. |
| 3 | Verifier | verifier (Opus, xhigh) | Checks for each subtask, written from the plan and the evals before code exists. Test files of the verifier are locked. A worker sees the checks, not the evals. |
| 4 | Work | worker (Opus, high), then verifier | One subtask at a time. The verifier commits and pushes a subtask that passes. A failure goes to a new worker. |
| 5 | Judge | judge (Opus, xhigh) | Each eval and the `/check` gates on the final solution. A failure starts a fix round. |
| 6 | Lessons | lessons agent (Opus, high) | The cause of each failure becomes a rule in `handoff/lessons.md`. |

The script fixes this sequence. No agent can skip the verifier, the judge or the lessons agent.

## Steps

1. Read the task text from the arguments. If there is no task text, ask for it.
2. Make sure that no other session does the same work. Look at `gh pr list`, `git worktree list` and ListAgents. If a different session owns the work, tell Vipin and stop.
3. Select the names:
   - `tag`: a short name for the task (a to z, 0 to 9, `-`).
   - `branch`: `<type>/<slug>` with a Conventional Commit type, for example `feat/latency-gate`.
   - `runId`: `<yyyyMMdd-HHmm>-<tag>`.
4. Make the work tree from `origin/main`. Do not use the main tree: Antigravity or a different session can have changes there.
   ```
   git fetch origin
   git worktree add --no-track -b <branch> D:/wt/<tag> origin/main
   pnpm -C D:/wt/<tag> install --frozen-lockfile
   ```
   If Vipin gives an existing branch, make the work tree from that branch.
5. Make the run folder `handoff/runs/<runId>/` in the main tree. If `handoff/lessons.md` does not exist in the main tree, create it with the title line `# Lessons from agent runs`.
6. Start the workflow with the Workflow tool, name `orchestrate`. The tool finds that name only when the branch of the main tree has the script. If the tool does not find the name, copy `D:/wt/<tag>/.claude/workflows/orchestrate.js` to `<runDir>/orchestrate.js` and use that copy as `scriptPath`. The tool accepts a script path only inside the working directory.
   ```
   args: {
     task: "<the task text of Vipin, complete>",
     cwd: "D:/wt/<tag>",
     branch: "<branch>",
     runDir: "<main tree>/handoff/runs/<runId>",
     lessonsPath: "<main tree>/handoff/lessons.md",
     heavyLock: "D:/wt/_tools/heavy.mjs"    // only if that file exists
   }
   ```
7. Do not stop for an approval of the plan. Vipin approved this on 2026-12-23. Use `planOnly: true` only when Vipin asks to see the plan first. Then save the result to `<runDir>/approved.json`, show the plan, and give it back as `args.approved` after the approval.
8. When the workflow returns, save its result to `<runDir>/result.json`.
9. Do the step for the status:
   - `pass`: open a pull request to `main` and wait for CI. If git.md rule 4 permits the merge (CI passes, no open STOP, no open human step, no change to a human-owned contract), merge the pull request with a merge commit and wait for the CI run of `main`. Report the commit hashes and the CI results. If rule 4 does not permit the merge, report why.
   - `fail`, `blocked` or `needs-human`: if the branch has commits, open a draft pull request. Report what is not done and why.
10. Ping Vipin only when `humanSteps` is not empty or the status is not `pass`. Send one message that contains the full list of human steps. Use the PushNotification tool if the session has it. If the run passes and has no human step, the final report is sufficient.
11. Append the report to `handoff/antigravity-log.md` (the workflow agents do not write it).
12. Keep the work tree until the pull request is merged.

## Human steps

A human step is a step that only a human can do:
- listen to a voice or to audio quality;
- a live call to a provider that needs the keys;
- a decision about a human-owned contract (`packages/protocol/**`, `apps/server/src/adapters/types.ts`);
- an approval of a visual design;
- a ruling on a STOP rule that is open.

A merge into `main` is not a human step. The session that starts the run does the merge when git.md rule 4 permits it.

The agents do not do these steps and do not guess their results. They do all other work without a stop, and the workflow returns the human steps as one list.

## Arguments of the workflow

| Argument | Default | Function |
|---|---|---|
| `task`, `cwd`, `branch`, `runDir`, `lessonsPath` | necessary | See step 6. `branch` cannot be `main`. |
| `heavyLock` | none | Path of the shared lock for heavy checks. |
| `push` | `true` | `false`: the verifier commits but does not push. |
| `planOnly` | `false` | `true`: stop after the plan, the checks and the evals. |
| `approved` | none | `{plan, checks, evals}` from a plan-only run. The plan stages do not run again. |
| `maxSubtasks` | 8 | Maximum number of subtasks in the plan. |
| `maxRetries` | 2 | Retries of one subtask after a verifier failure. |
| `maxFixRounds` | 1 | Fix rounds after a judge failure. |
| `roles` | see the script | Model or effort of a role, for example `{worker: {model: "sonnet"}}`. |

## Status of the result

| Status | Meaning |
|---|---|
| `pass` | Each subtask is done and the judge passed the evals. `humanSteps` can still have entries. |
| `fail` | Each subtask is done, but the judge did not pass the evals after the fix rounds. |
| `blocked` | A subtask did not pass its verifier, or the work tree was not clean. |
| `needs-human` | A human step stopped a subtask. |

## Rules of the roles

- A worker never stages, commits or pushes. The verifier commits a subtask only after it passes.
- The verifier and the judge do not repair product code.
- The verifier cannot amend a check only because the code fails it.
- Only the lessons agent writes `handoff/lessons.md`.

## Change and test the workflow

- The table `ROLES` at the top of the script sets the model and the effort of each role.
- The tests use fake agents: `pnpm test:workflow`. Run them after each change to the script.
