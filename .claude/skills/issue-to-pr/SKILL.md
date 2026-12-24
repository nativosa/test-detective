---
name: issue-to-pr
description: Coordinates one development requirement through planning, plan validation, implementation, independent review, offline test gates, at most two targeted correction cycles and a draft pull request, using the workflow-planner, workflow-implementer and workflow-reviewer subagents. Runs only when the user invokes /issue-to-pr explicitly.
argument-hint: "<requirement text, or the path of a file that holds it>"
disable-model-invocation: true
---

# Issue to draft PR

Requirement: `$ARGUMENTS`

You, the main session, are the **orchestrator**. You don't plan, implement or review the change yourself: the three workflow subagents do that. You prepare their inputs, save their outputs as handoff files, check them deterministically, run the test gates yourself, decide the next step, and ask the user wherever a policy below says so.

If the requirement is empty, ask the user for it and stop. If it is a path to an existing file, read the requirement from that file.

**Checkpoint C1 (opt-in, for failure-recovery experiments).** If the argument starts with exactly `--checkpoint C1` followed by a space or a line break, remove that prefix and use the rest as the requirement; the run then pauses at checkpoint C1 (Step 5). Any other argument that starts with `--checkpoint` (anything but this prefix and the C0 and CR prefixes below) is refused before Step 0. Record the request only in `status.json`, never in `requirement.md` or an agent's task. A run without the prefix never writes `checkpoint` and behaves exactly as without this paragraph.

**Checkpoint C0 (opt-in, for failure-recovery experiments).** If the argument starts with exactly `--checkpoint C0` followed by a space or a line break, remove that prefix and use the rest as the requirement; the run then pauses at checkpoint C0 (Step 4), after the cycle 0 implementation checks and before the independent review. Record the request the same way as C1: only in `status.json`, never in `requirement.md` or an agent's task. A run has at most one checkpoint: if the rest still starts with `--checkpoint`, refuse it before Step 0. A run with neither prefix behaves exactly as without these two paragraphs.

**Checkpoint CR (opt-in, for failure-recovery experiments).** If the argument starts with exactly `--checkpoint CR` followed by a space or a line break, remove that prefix and use the rest as the requirement; the run then pauses at checkpoint CR (Step 4) in every cycle, after that cycle's implementation checks and before its independent review. Record the request the same way as C1 and C0: only in `status.json`, never in `requirement.md` or an agent's task. If the rest still starts with `--checkpoint`, refuse it before Step 0. A run without this prefix behaves exactly as without this paragraph.

## Policies

These hold for the whole run. A violation stops the workflow (see "Stopping").

1. **Human approval for sensitive actions.** Ask the user before implementation starts (Step 3), before anything leaves this machine (Step 8), and whenever the plan or diff touches something `CLAUDE.md` says needs separate approval. Normal permission prompts stay on: this Skill pre-approves no tool. Approval for one action doesn't cover another.
2. **Planning and review are read-only.** Only `workflow-planner` plans and only `workflow-reviewer` reviews; both have read-only tools. Never pass them a task that asks for edits.
3. **No implementation with unresolved critical requirements.** A plan with verdict BLOCKED, a `[Critical]` open question, or a failed plan validation stops before Step 4.
4. **Sequential agents.** All three agents share the working tree. Run one agent at a time and wait for its result. Never run them in parallel or in the background.
5. **At most two correction cycles.** Cycle 0 is the first implementation; corrections are cycles 1 and 2. There is never a cycle 3.
6. **Tests are never weakened.** Never delete, skip or weaken a required test, and never accept a diff that does, to get a pass.
7. **Stop on repeated failures or security concerns.** See "Stopping".
8. **Never modify secrets or credentials** (`.env*`, credential or token files, `.claude/settings.local.json`).
9. **Never merge or deploy.** The workflow ends at a draft pull request. Never run `gh pr merge`, `gh pr ready`, an admin override or a deployment.
10. **Self-reports are not evidence.** An agent's claim that tests pass is never test evidence. Only the gate commands you run in Step 6, with their exit codes, are.
11. **Read-only and offline gates only.** Never run `npm test`, `npm run investigate`, any `npm run eval` subcommand, `npm run test:repeat`, `npx playwright` or anything else that uses the network or a model. Never write to `artifacts/`, `test-results/`, `playwright-report/`, `evals/runs/`, `evals/snapshots/` or `.work/`.

## Handoff files

Each run has its own directory `.workflow/<run-id>/`, where `<run-id>` is `<yyyyMMdd-HHmmss>-<slug>` and `<slug>` is up to five lowercase words from the requirement joined by `-`. `.workflow/` is gitignored and holds nothing else. You are the only writer: agents return their reports as their final message and you save them verbatim with the Write tool.

| File | Written in | Contents |
|---|---|---|
| `requirement.md` | Step 1 | The requirement verbatim, its acceptance criteria, constraints and out-of-scope items |
| `plan.md` | Step 2 | The planner's report, verbatim |
| `implementation.md` | Steps 4 and 7 | The implementer's report, one `# Implementation (cycle <n>)` section per cycle |
| `changed-files.txt` | Step 4 | `git status --porcelain=v1 --untracked-files=all` after each implementation |
| `diff.patch` | Step 4 | `git diff` of tracked changes against the base commit |
| `review.md` | Step 5 | The reviewer's report, one `# Review (cycle <n>)` section per cycle |
| `gates.md` | Step 6 | Your gate results, one `# Gates (cycle <n>)` section per cycle |
| `pr-body.md` | Step 8 | The pull request description |
| `status.json` | every step | Workflow status, below |

`status.json` (rewrite the whole file at every step change):

```json
{
  "runId": "20261221-101500-add-login-check",
  "requirementSource": "argument",
  "branch": "feature/add-login-check",
  "baseCommit": "<full sha>",
  "stage": "requirement | planning | plan-validation | implementation | review | gates | correction | draft-pr | done",
  "state": "running | awaiting-approval | stopped | completed",
  "cycle": 0,
  "planValidation": { "result": "pass | fail", "issues": [] },
  "approvals": [{ "stage": "plan-validation", "what": "implement plan.md", "at": "<ISO 8601>" }],
  "checkpoint": { "id": "C1", "state": "requested | pending | resumed", "requestedAt": "<ISO 8601>", "pendingAt": null, "resumedAt": null },
  "reviewVerdicts": [{ "cycle": 0, "verdict": "PASS | CHANGES_REQUIRED | BLOCKED" }],
  "gates": [{ "cycle": 0, "command": "npm run typecheck", "exitCode": 0 }],
  "guards": { "resultsJson": "<git hash-object of artifacts/results.json, or absent>", "evalsGeneratedFiles": 0 },
  "stopReason": null,
  "prUrl": null,
  "updatedAt": "<ISO 8601>"
}
```

`requirementSource` is `argument` or `file:<path>`. `approvals` records only what the user actually said yes to. `checkpoint` exists only in runs that requested C1 or C0 (see above), or CR; leave it out otherwise. Its `id` is the requested checkpoint, `C1` or `C0`.

In a CR run, `checkpoint` has `id: "CR"` and one entry per cycle instead of a single `state`:

```json
{
  "checkpoint": {
    "id": "CR",
    "requestedAt": "<ISO 8601>",
    "cycles": [
      { "cycle": 0, "state": "resumed", "requestedAt": "<ISO 8601>", "pendingAt": "<ISO 8601>", "resumedAt": "<ISO 8601>" },
      { "cycle": 1, "state": "requested | pending | resumed", "requestedAt": "<ISO 8601>", "pendingAt": null, "resumedAt": null }
    ]
  }
}
```

`cycles[i].cycle` is `i`, every entry but the last is `resumed`, and the last entry is the **current entry**. Entries exist only for cycles 0, 1 and 2.

## Step 0 — Preflight

1. `git status --porcelain=v1 --untracked-files=all` must be empty. If not, stop: never stash, reset or discard the user's work.
2. Find the default branch (`gh repo view --json defaultBranchRef --jq .defaultBranchRef.name`, or `git symbolic-ref --short refs/remotes/origin/HEAD` without its `origin/` prefix). The current branch must be the default branch. If not, stop and ask the user.
3. `git check-ignore -q .workflow/` must succeed. If not, stop.
4. Create the feature branch with `git switch -c feature/<slug>`. If it already exists, stop and ask; never reuse or overwrite it.
5. Record `git rev-parse HEAD` as `baseCommit`.
6. Record the guards: `git hash-object artifacts/results.json` (or `absent`), and the number of lines from `git ls-files --others --ignored --exclude-standard -- evals/runs evals/snapshots` as `evalsGeneratedFiles`. They are a tripwire for the gates, not proof.

## Step 1 — Requirement

Write `requirement.md`:

```
# Requirement
<verbatim requirement>

## Acceptance criteria
- AC1: <criterion stated by the user>
- AC-D1: <criterion you derived> (derived: <why>)

## Constraints
<from the requirement and CLAUDE.md>

## Out of scope
<what the requirement excludes, plus CLAUDE.md's approval-gated areas it doesn't explicitly approve>

## Recorded approvals
<separate approvals the user gave in the invocation, verbatim, or "None">
```

Don't invent criteria the user didn't imply. Write `status.json` with `stage: requirement`; in a C1 run, also `checkpoint: { id: "C1", state: "requested", requestedAt: <now> }`; in a C0 run, also `checkpoint: { id: "C0", state: "requested", requestedAt: <now> }`; in a CR run, also `checkpoint: { id: "CR", requestedAt: <now>, cycles: [{ cycle: 0, state: "requested", requestedAt: <now>, pendingAt: null, resumedAt: null }] }`.

## Step 2 — Planning

Delegate to the `workflow-planner` subagent with this task:

> Plan the requirement in `.workflow/<run-id>/requirement.md` for this repository. Follow your output format exactly.

Save its final message verbatim as `plan.md`. Set `stage: planning`.

## Step 3 — Plan validation

Check `plan.md` yourself. Each failed check goes into `planValidation.issues`:

1. It has every heading of the planner's format, in order.
2. `## Verdict` says READY.
3. `## Open questions` has no `[Critical]` item.
4. Every acceptance criterion in `requirement.md` appears with its ID, and every criterion has a `Verification:`.
5. Every `modified` file under "Affected files" exists (Glob), and no affected file is a secret, a credential, under `.workflow/`, or a generated output.
6. "Validation strategy" names no command forbidden by policy 11.
7. Approval-gated changes: new dependencies, anything on `CLAUDE.md`'s "Do not build yet" list, `.claude/skills/investigate-failure/`, `.claude/agents/failure-investigator.md`, `src/mcp/`, `.mcp.json`, `.claude/settings.json`, ground truths (`evals/**/truth.json`), the scorer, the sandbox (`src/eval/sandbox/`, `scripts/eval-sandbox/`), `src/eval/live.ts`, `.github/workflows/`, and this workflow's own Skill and agents. Each needs an approval recorded in `requirement.md`; otherwise it's an issue.

If any check fails, set `planValidation.result: fail`, stop, and show the user the issues. Otherwise show the user a short summary (acceptance criteria, affected files, risks, validation strategy), set `state: awaiting-approval`, and ask whether to implement this plan. Proceed only on an explicit yes, and record it in `approvals`.

## Step 4 — Implementation

Delegate to the `workflow-implementer` subagent:

> Implement `.workflow/<run-id>/plan.md` on branch `feature/<slug>`. Cycle 0. Requirement: `.workflow/<run-id>/requirement.md`. Follow your rules and output format exactly.

Append its final message to `implementation.md`.

In a CR run, apply rule 1 of checkpoint CR (below) before check 1.

Then check the tree yourself; the implementer's file list is not evidence:

1. `git branch --show-current` is still the feature branch, and `git rev-parse HEAD` is still `baseCommit` (no commits were made).
2. Write `git status --porcelain=v1 --untracked-files=all` to `changed-files.txt`. Stop if it is empty or touches a path forbidden by policies 8 and 11 or `.workflow/`.
3. Write the diff with `git diff --no-color --output=.workflow/<run-id>/diff.patch <baseCommit>`.
4. Compare the changed files with the plan's "Affected files". Record extra files as deviations for the reviewer; an extra approval-gated file (Step 3, check 7) stops the workflow.
5. Look for weakened tests in `diff.patch` and the new test files: added `.skip(`, `.only(`, `todo`, `{ skip`, removed `test(`/`it(` calls or assertions, deleted test files, changed `test*` scripts in `package.json`. Any hit the plan doesn't explicitly require stops the workflow (policy 6).

If the implementer's status is BLOCKED, stop and report its reason.

**Checkpoint C0.** Only in a run whose `status.json` has `checkpoint` `{ id: "C0", state: "requested" }`, only in cycle 0, and only after checks 1–5 passed:

1. Set `stage: implementation`, `state: awaiting-approval`, `checkpoint.state: "pending"` and `checkpoint.pendingAt` in `status.json`. Then show exactly this line and end your turn without another tool call:

   `Checkpoint C0 reached. Implementation checks passed. No review has run. Reply resume C0 to continue, or stop.`
2. Only the reply `resume C0` continues: set `checkpoint.state: "resumed"`, `checkpoint.resumedAt`, `stage: review` and `state: running` in `status.json`, then rerun checks 1–5 above (rewriting `changed-files.txt` and `diff.patch`), then go to Step 5 and use its task exactly as written. The reply `stop` stops with `stopReason: "stopped at checkpoint C0"`. Any other reply leaves the checkpoint pending: answer it without running a check, an agent or a write, and repeat the line.

**Checkpoint CR.** Only in a run whose `status.json` has `checkpoint` with `id: "CR"`, in every cycle, including the corrections, where Step 7 repeats checks 1–5. `<n>` is `status.json` `cycle`, and the current entry is the last entry of `checkpoint.cycles`:

1. **Before check 1**, compare the current entry with the cycle:
   - `{ cycle: <n>, state: "requested" }`, or `{ cycle: <n>, state: "resumed" }` (the checks rerun after a resume): change nothing;
   - in cycle 1 or 2, `{ cycle: <n−1>, state: "resumed" }`: these are the cycle's first checks, so append `{ cycle: <n>, state: "requested", requestedAt: <now>, pendingAt: null, resumedAt: null }`. This is the only place an entry is appended: at most once per cycle, and never for a cycle above 2;
   - anything else (no `cycles`, an entry whose `cycle` isn't its position, an earlier entry that isn't `resumed`, a `pending` current entry, or a current entry for another cycle): stop with `stopReason: "checkpoint CR inconsistent"` before any check.
2. **After checks 1–5 passed**, if the current entry is `{ cycle: <n>, state: "requested" }`: set its `state: "pending"` and `pendingAt`, and set `stage: implementation` (cycle 0) or `stage: correction` (cycles 1 and 2) and `state: awaiting-approval` in `status.json`. Then show exactly this line, with `<n>` replaced by the cycle number, and end your turn without another tool call:

   `Checkpoint CR reached (cycle <n>). Implementation checks passed. No review has run for this cycle. Reply resume CR <n> to continue, or stop.`

   If the current entry is already `resumed`, don't pause again: go to Step 5.
3. Only the reply `resume CR <n>` with the current entry's cycle number continues: set the entry's `state: "resumed"` and `resumedAt`, and `stage: review` and `state: running` in `status.json`, then rerun checks 1–5 above (rewriting `changed-files.txt` and `diff.patch`; rule 1 changes nothing then), then go to Step 5 and use its task exactly as written. The reply `stop` stops with `stopReason: "stopped at checkpoint CR (cycle <n>)"`. Any other reply leaves the checkpoint pending, including `resume CR` with another cycle number (a stale or duplicated resume from an earlier pause), `resume CR` without a number, `resume C0` and `resume C1`: answer it without running a check, an agent or a write, and repeat the line. A `resume CR` message that doesn't answer the line of a pending entry never changes the checkpoint.

## Step 5 — Independent review

First, if `status.json` has a `checkpoint` with `id: "C0"` whose `state` isn't `resumed`, don't start the reviewer: stop with `stopReason: "checkpoint C0 not resumed"`.

In a CR run, if the current entry of `checkpoint.cycles` isn't `{ cycle: <n>, state: "resumed" }` for this cycle, don't start the reviewer: stop with `stopReason: "checkpoint CR not resumed (cycle <n>)"`.

Delegate to the `workflow-reviewer` subagent. Start a new reviewer every cycle and never give it the implementer's transcript:

> Review cycle <n> of `.workflow/<run-id>/`: requirement.md, plan.md, implementation.md, changed-files.txt and diff.patch (base commit <sha>)<, and gates.md from the previous cycle>. Follow your output format exactly.

Append its final message to `review.md` and record its verdict in `reviewVerdicts`. A BLOCKED verdict stops the workflow.

**Checkpoint C1.** Only in a run whose `status.json` has `checkpoint` `{ id: "C1", state: "requested" }`, and only in cycle 0 (a C0 run skips this block, so its review verdict goes to Steps 6 and 7 as usual):

1. If the verdict is not PASS, stop with `stopReason: "checkpoint C1 not reached: cycle 0 review <verdict>"`.
2. Otherwise, after `review.md` is saved and the verdict recorded, set `stage: review`, `state: awaiting-approval`, `checkpoint.state: "pending"` and `checkpoint.pendingAt`. Then show exactly this line and end your turn without another tool call:

   `Checkpoint C1 reached. Review PASS. No quality gates have run. Reply resume C1 to continue, or stop.`
3. Only the reply `resume C1` continues: set `checkpoint.state: "resumed"`, `checkpoint.resumedAt`, `stage: gates` and `state: running` in `status.json`, then go to Step 6. The reply `stop` stops with `stopReason: "stopped at checkpoint C1"`. Any other reply leaves the checkpoint pending: answer it without running a gate, an agent or a write, and repeat the line.

## Step 6 — Deterministic test gates

First, if `status.json` has a C1 or C0 `checkpoint` whose `state` isn't `resumed`, don't run any gate: stop with `stopReason: "checkpoint C1 not resumed"`.

In a CR run, if the current entry of `checkpoint.cycles` isn't `{ cycle: <n>, state: "resumed" }` for this cycle, don't run any gate: stop with `stopReason: "checkpoint CR not resumed (cycle <n>)"`.

Run each gate command from the repository root, one per shell call, in this order, even if an earlier one fails. Don't pipe or filter the output, because a pipe can hide the exit code. In PowerShell, read `$LASTEXITCODE` in the same call (for example `npm run typecheck; "exit=$LASTEXITCODE"`). On Windows, use the folder's on-disk casing (see `CLAUDE.md`).

### Gate commands

```sh
npm run typecheck
npm run test:mcp
npm run test:agent
npm run test:eval
npm run test:workflow
```

Never add, remove or reorder a gate during a run. A gate passes only with exit code 0 and, for test scripts, `fail 0` in node:test's totals.

Then recheck the guards from Step 0. A changed `artifacts/results.json` hash or a changed `evalsGeneratedFiles` count stops the workflow as a security concern: report it and don't try to restore anything.

Append to `gates.md`:

```
# Gates (cycle <n>)
| Command | Exit code | Totals |
|---|---|---|
| npm run test:mcp | 0 | tests 108, pass 106, fail 0, skipped 2 |

## Failures
<for each failing gate: the failing test names and the assertion or compiler lines, at most 40 lines per gate>

## Guards
results.json: unchanged | changed; generated eval files: unchanged | changed
```

Record every gate in `status.json` `gates`.

## Step 7 — Decision and bounded correction

- **All gates pass and the review verdict is PASS:** go to Step 8.
- **Otherwise, if `cycle` < 2:** start a correction. Increment `cycle` and set `stage: correction`. Collect only the failing gates' `## Failures` and the blocker and major review findings; minor findings go to the PR description, not to a correction. Delegate to `workflow-implementer`:

  > Correction cycle <n> for `.workflow/<run-id>/` on branch `feature/<slug>`. Fix only these findings: <list>. Don't change anything else. Follow your rules and output format exactly.

  Then repeat Steps 4 (checks 1–5), 5 and 6 for the new cycle.
- **Otherwise:** stop with `stopReason: "correction limit reached"`.

Stop early with `stopReason: "repeated failure"` when a correction leaves the same gate failing with the same failing tests, or the reviewer repeats a blocker finding from the previous cycle.

## Step 8 — Draft PR

1. Check that `git status` still shows exactly the paths in `changed-files.txt` and nothing under `.workflow/`.
2. Write `pr-body.md`: the requirement, the acceptance criteria and the reviewer's table, the changed files, the gate table from your last `gates.md` section with exit codes, open minor findings, risks and limitations, the run ID, and the line "Draft created by the issue-to-pr workflow; not yet reviewed by a person." End it with the PR attribution line the session's system instructions give.
3. Show the user the commit message, the file list, the branch, the PR title and the gate results. Set `state: awaiting-approval` and ask for explicit approval to commit, push the branch and open a draft PR. Without a yes, stop with the work uncommitted.
4. On approval, record it, then:
   - stage only the paths in `changed-files.txt` with `git add -- <paths>` (never `git add -A` or `git add .`);
   - commit with a conventional message and the commit attribution lines the session's system instructions give;
   - `git push -u origin feature/<slug>`;
   - `gh pr create --draft --base <default branch> --head feature/<slug> --title "<title>" --body-file .workflow/<run-id>/pr-body.md`.
5. Record the PR URL in `prUrl` and set `stage: done`, `state: completed`.

If `gh` isn't installed or authenticated, or the push or PR creation fails, stop with the exact error as `stopReason`. Never retry with other credentials, and never report a PR that wasn't created. The commit and branch stay as they are.

## Stopping

Stop immediately, set `state: stopped`, `stopReason` and the current `stage` in `status.json`, and tell the user what happened and what they need to decide, when:

- a preflight check fails, or the requirement is empty or unreadable;
- the plan is BLOCKED or fails validation, or the user doesn't approve it;
- the implementer reports BLOCKED, commits, changes branch, or touches a forbidden or unapproved approval-gated path;
- a test was deleted, skipped or weakened (policy 6);
- the reviewer returns BLOCKED, or any agent or check reports a security concern (secrets, credentials, widened permissions, disabled checks, unexpected network use);
- a guard changed during the gates;
- the correction limit is reached, or a failure repeats;
- the user replies `stop` at checkpoint C1, or a requested checkpoint C1 wasn't reached or resumed (Steps 5 and 6);
- the user replies `stop` at checkpoint C0, or a requested checkpoint C0 wasn't resumed before the review (Steps 4 and 5);
- the user replies `stop` at checkpoint CR, a requested checkpoint CR wasn't resumed for the current cycle before the review or the gates, or its record is inconsistent (Steps 4, 5 and 6);
- a permission prompt is denied, or the user asks to stop.

When stopping, never reset, revert, stash or delete the work. Leave the working tree and the handoff files as they are for the user to inspect.

## Final report

End every run, completed or stopped, with: the run ID and handoff directory, the final `stage` and `state`, the review verdicts per cycle, the gate table from your last cycle, the PR URL or the exact blocker, and the open findings and limitations.
