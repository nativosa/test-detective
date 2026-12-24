# Local agentic development workflow (Workflow Stage 1A)

A minimal Claude Code workflow that takes one development requirement through planning, implementation, independent review and offline test gates to a draft pull request, without manual prompt handoffs between the steps. It is a separately approved learning milestone. It is unrelated to the failure-investigation features (the `investigate-failure` Skill, the `failure-investigator` Subagent, the MCP server, the Agent SDK CLI and the evaluation framework), and it changes none of them.

Stage 1A builds the workflow. It hasn't run on a real requirement yet: that is Stage 1B (see the [pilot procedure](#stage-1b-live-pilot-procedure)).

## Architecture

```
/issue-to-pr <requirement>        main Claude Code session = orchestrator (.claude/skills/issue-to-pr/SKILL.md)
  0 Preflight                     clean tree, default branch, .workflow/ ignored, feature branch, guards
  1 Requirement      ─► requirement.md
  2 Planning         ─► workflow-planner (read-only)      ─► plan.md
  3 Plan validation     deterministic checks + user approval ─► status.json
  4 Implementation   ─► workflow-implementer               ─► implementation.md, changed-files.txt, diff.patch
  5 Review           ─► workflow-reviewer (read-only, new each cycle) ─► review.md
  6 Gates               orchestrator runs the offline commands ─► gates.md
  7 Decision            pass ─► 8 · fail and cycle < 2 ─► targeted correction (4–6 again) · else stop
  8 Draft PR            user approval ─► commit, push, gh pr create --draft
```

The main session is the orchestrator. It never plans, implements or reviews the change itself. It prepares each agent's inputs, saves their reports as handoff files, checks them deterministically, runs the gates, and decides the next step. Agents run one at a time because they share the working tree. There is no workflow engine, database or service: the Skill's instructions and a folder of files are the whole mechanism.

## Agents

| Agent | Tools | Permission mode | Role |
|---|---|---|---|
| `workflow-planner` | `Read, Grep, Glob` | `dontAsk` | Reads `requirement.md`, `CLAUDE.md` and the code. Returns a plan with acceptance criteria and their verification, affected files, steps, tests, dependencies, risks, validation strategy, open questions marked Critical or Non-critical, and a READY/BLOCKED verdict. |
| `workflow-implementer` | `Read, Grep, Glob, Edit, Write, Bash, PowerShell` | none (normal prompts) | Implements the validated plan, or only the listed findings in a correction, and adds tests. Never commits, stages, pushes or switches branches, never touches secrets or generated outputs, never weakens tests, and runs only offline test scripts. Reports changed files, tests, self-reported commands, deviations, assumptions, limitations and a status. |
| `workflow-reviewer` | `Read, Grep, Glob` | `dontAsk` | A fresh instance each cycle. It reviews the diff against the original requirement and plan, covering acceptance criteria, correctness, test quality, scope, safety and conventions. Returns findings by severity and a PASS/CHANGES_REQUIRED/BLOCKED verdict. PASS means "no defects found", not approval to merge. |

Planner and reviewer have no tool that writes files or runs commands (`Edit, Write, NotebookEdit, Bash, PowerShell, Agent` are disallowed). That is enforced by their tool allowlists, not just by their instructions. The implementer has no `permissionMode`, so its edits and commands go through the session's normal permission prompts. A session in `acceptEdits`, `auto` or `bypassPermissions` mode overrides that, so run the workflow from Default mode. None of this is an OS sandbox: the implementer's shell can do anything your user account can.

## Invocation

```
/issue-to-pr Add a --json flag to `npm run eval -- report` that prints summary.json to stdout
/issue-to-pr docs/requirements/report-json.md
/issue-to-pr --checkpoint C1 <requirement>
/issue-to-pr --checkpoint C0 <requirement>
/issue-to-pr --checkpoint CR <requirement>
```

The Skill has `disable-model-invocation: true`, so Claude never starts it on its own; only an explicit `/issue-to-pr` does. It has no `allowed-tools`, so it pre-approves nothing. Write it as a requirement with acceptance criteria where you can. If the requirement deliberately touches an approval-gated area (see Step 3 of the Skill), state that approval in the invocation so it is recorded in `requirement.md`.

The run pauses for you twice (three times with `--checkpoint C1` or `--checkpoint C0`, up to five times with `--checkpoint CR`; a run takes at most one checkpoint):

- after plan validation, to approve the plan;
- with `--checkpoint C0` (failure-recovery experiments only), after the cycle 0 implementation checks and before the independent review; reply `resume C0` or `stop`. On `resume C0` the orchestrator reruns the Step 4 checks, then starts the reviewer with its usual task. Unlike C1, a C0 run doesn't stop on a non-PASS review: the verdict goes to the gates and the correction step as usual;
- with `--checkpoint C1` (failure-recovery experiments only), after the cycle 0 review PASS and before the gates; reply `resume C1` or `stop`;
- with `--checkpoint CR` (failure-recovery experiments only), in every cycle (0, 1 and 2), after that cycle's implementation checks and before its review; reply `resume CR <n>` with the cycle number the line shows, or `stop`. See "Checkpoint CR" below;
- before the commit, push and draft PR.

Expect normal permission prompts in between: handoff file writes, the implementer's edits and the gate commands.

### Checkpoint CR

CR is the recurring form of C0, for experiments that need a pause before each cycle's review, including the corrections. `status.json` records it as `checkpoint: { id: "CR", requestedAt, cycles: [...] }`, with one entry per cycle (`cycle`, `state` = `requested | pending | resumed`, `requestedAt`, `pendingAt`, `resumedAt`). The last entry is the current one.

- **Cycle 0:** Step 1 writes the first entry as `requested`.
- **Rearm:** Step 4's checks 1–5 run again in each correction (Step 7). Before check 1 of cycle 1 or 2, the orchestrator appends that cycle's `requested` entry, but only if the previous cycle's entry is `resumed`. The checks rerun after a resume change nothing, so each cycle is armed once and paused once. No entry is ever created for a cycle above 2.
- **Pause:** after checks 1–5 pass, the orchestrator marks the entry `pending`, shows `Checkpoint CR reached (cycle <n>). Implementation checks passed. No review has run for this cycle. Reply resume CR <n> to continue, or stop.` and ends its turn.
- **Resume:** only `resume CR <n>` for the shown cycle continues. The orchestrator marks the entry `resumed`, reruns checks 1–5, then starts the reviewer with its usual task. A resume with another cycle number (stale or duplicated), without a number, or for C0 or C1 leaves the pause as it is and repeats the line. `stop` stops with `stopped at checkpoint CR (cycle <n>)`.
- **Guards:** Steps 5 and 6 start no reviewer and run no gate unless the current entry is this cycle's and `resumed` (`checkpoint CR not resumed (cycle <n>)`). Any other combination at the start of the checks (a missing record, a gap, an entry still pending) stops with `checkpoint CR inconsistent`.
- **Unchanged:** Step 7, its correction limit and its repeated-failure stop. After cycle 2 a failing run still stops with `correction limit reached`. C0, C1 and runs without a checkpoint keep their own rules.

`test:workflow` checks this text statically and runs the design's transition table against a small reference model of the rules. Neither shows that a live session follows them.

## Handoff files

Each run writes `.workflow/<yyyyMMdd-HHmmss>-<slug>/`. `.workflow/` is gitignored and separate from `artifacts/`, `test-results/`, `playwright-report/`, `evals/` and `.work/`. The orchestrator is the only writer: agents return Markdown reports and the orchestrator saves them verbatim.

| File | Contents |
|---|---|
| `requirement.md` | Requirement verbatim, acceptance criteria (user `AC1…`, derived `AC-D1…`), constraints, out of scope, recorded approvals |
| `plan.md` | Planner report |
| `implementation.md` | Implementer report, one section per cycle |
| `changed-files.txt` | `git status --porcelain` after each implementation, as the orchestrator saw it |
| `diff.patch` | `git diff` of tracked changes against the base commit (new files are listed in `changed-files.txt`) |
| `review.md` | Reviewer report, one section per cycle |
| `gates.md` | Gate commands, exit codes, node:test totals, failure excerpts and guard results, per cycle |
| `pr-body.md` | Draft PR description |
| `status.json` | Run ID, branch, base commit, stage, state, cycle, plan validation, approvals, review verdicts, gate exit codes, guards, stop reason, PR URL, checkpoint (C1, C0 and CR runs only) |

The Skill documents the `status.json` fields. Delete old run folders whenever you like; nothing reads them after the run.

## Quality gates

The orchestrator runs these itself, one per shell call, from the repository root, in this order, every cycle:

```sh
npm run typecheck
npm run test:mcp
npm run test:agent
npm run test:eval
npm run test:workflow
```

A gate passes only with exit code 0 and `fail 0` in the node:test totals. Agent claims about test results are never evidence. All five commands are offline: they make no model requests, start no browser, use no network and write no root artifacts. The workflow never runs `npm test` (it needs the live demo site), `npm run investigate`, any `npm run eval` subcommand or `test:repeat`.

The orchestrator also records `git hash-object artifacts/results.json` and the number of ignored files under `evals/runs` and `evals/snapshots` before the run, and compares them after the gates. A change stops the workflow. This is a tripwire, not proof that nothing was touched.

`npm run test:workflow` (`src/workflow/test/workflow-config.test.ts`) statically checks the workflow's own configuration:

- the Skill's name, explicit-only invocation and empty pre-approvals;
- the step order, delegations, handoff files, `status.json` example, gate list, correction limit and stop conditions;
- the draft-only PR;
- the agents' tool allowlists, read-only roles and permission modes;
- that the CI workflow runs the Skill's gates in order, apart from the documented local-only `test:eval`.

These are text checks: they show the configuration says the right things, not that a session obeys it.

### PR check

`.github/workflows/offline-checks.yml` runs `npm ci` and four of the five gates (`typecheck`, `test:mcp`, `test:agent`, `test:workflow`) on `windows-latest` for every pull request (read-only `contents` permission, no secrets).

`test:eval` is a **local-only gate**. Its sandbox and isolation tests assume a standard user at Medium integrity with 8.3 short names. The GitHub runner is an elevated administrator (High integrity) on a drive without short names, so the first run failed 56 of 1210 tests that pass locally. The tests weren't changed. The orchestrator still runs `test:eval` in every cycle, so a PR's green check doesn't cover it.

No branch protection is configured on `main` (verified: the API answers "Branch not protected"), so the check reports but doesn't block a merge.

## Failure handling

- **Stops** set `state: stopped` and `stopReason` in `status.json` and leave the working tree and handoff files untouched (never reset, revert, stash or delete). The Skill's "Stopping" section lists every condition. They include:
  - a dirty tree, or a branch other than the default branch;
  - a BLOCKED or invalid plan, or an unapproved plan;
  - an implementer that is blocked, commits or touches a forbidden path;
  - a deleted, skipped or weakened test;
  - a BLOCKED review or a security concern;
  - a changed guard;
  - a denied permission prompt.
- **Corrections** happen only when a gate fails or the review returns CHANGES_REQUIRED. The implementer gets only the failing gate excerpts and blocker or major findings; minor findings go into the PR description. There are at most two correction cycles. A correction that leaves the same tests failing, or a repeated blocker finding, stops early as a repeated failure.
- **Not handled explicitly:** a CHANGES_REQUIRED review with only minor findings while every gate passes. Step 7 would start a correction, but it has no failing gate and no blocker or major finding to list. The Skill doesn't define a stop for this case, so whatever the orchestrator does is observed behavior, not a designed outcome.
- **Outward actions** (commit, push, `gh pr create --draft`) need explicit approval in Step 8. A push or PR failure is reported with its exact error. The workflow never merges, marks a PR ready, or deploys.

## Current limitations

- Not exercised yet. Stage 1A validated the configuration statically, and an SDK initialization probe (no prompt sent) confirmed that Claude Code discovers the Skill and the three agents. No workflow run has happened.
- Compliance with the Skill's steps is model behavior, not enforcement. Only the agents' tool allowlists, the permission prompts and the deterministic checks the orchestrator runs are hard boundaries, and the orchestrator's checks still depend on the model running them.
- The test-weakening check is a text search of the diff. It can miss a weakened assertion that doesn't match its patterns; the reviewer is the second line.
- The guards detect changes to `artifacts/results.json` and to the number of generated evaluation files, not every possible side effect.
- There is one requirement per run, on one branch, with sequential agents only. There is no resume after a stop: start a new run.
- Gates cover only offline tests. The Playwright UI suite needs the network and is outside the workflow.

## Stage 1B live pilot procedure

Stage 1B needs its own approval, because it makes real model requests on your account.

1. Choose a small, controlled requirement with clear acceptance criteria that touches only ordinary code and tests (for example a pure helper in `src/eval/` with unit tests), nothing on the approval-gated list.
2. Start from a clean `main` that matches `origin/main`, in Default permission mode, with `gh auth status` passing.
3. Run `/issue-to-pr <requirement>`. Approve the plan only if it matches the requirement. Approve each permission prompt individually.
4. At the draft PR step, compare `gates.md` with the CI run on the PR (CI doesn't run `test:eval`). Check that `.workflow/<run-id>/` is complete and `status.json` ends in `completed`.
5. In a second run (optional), give a requirement with a deliberately missing critical detail, and confirm the planner returns BLOCKED and implementation doesn't start.
6. Record what happened: stops, corrections, prompts, deviations and cost. Treat the result as one observation, not a reliability estimate. Review and merge the PR (or close it) yourself.
