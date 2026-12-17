---
name: investigate-failure
description: Investigate failed Playwright tests using the test-detective MCP server (list_test_failures, get_failure_details, get_trace_summary) plus existing artifacts (test source, error-context.md, screenshots, traces) and produce an evidence-based root-cause report. Use when a Playwright test failed and the user asks why. Read-only; never edits files or reruns tests.
argument-hint: "[test title or spec file — omit for all failures]"
allowed-tools: Read, Grep, Glob, Bash(ls *), mcp__test-detective__list_test_failures, mcp__test-detective__get_failure_details, mcp__test-detective__get_trace_summary
disallowed-tools: Edit, Write, NotebookEdit
---

# Investigate failed Playwright tests

Filter: `$ARGUMENTS`

If the filter is empty, investigate **every** failed test. Otherwise investigate only failed tests whose title or spec file path contains the filter (case-insensitive).

## Current artifacts

!`ls -l --time-style=full-iso artifacts/results.json 2>&1 || true`

!`ls -1 test-results 2>&1 || true`

## Rules

- **Read-only.** Do not edit files, rerun tests, install anything, or contact external services, including the application under test. Only use the read-only tools, the one `ls -l` command in Step 3 and the three test-detective MCP tools allowed above.
- **Failure data comes from MCP.** Get test outcomes, errors and attachment paths from `list_test_failures` and `get_failure_details`. Never read or parse `artifacts/results.json` yourself, not even as a fallback.
- **Evidence only.** Every finding must cite an artifact or MCP result you actually obtained in this investigation. If an artifact is missing or unreadable, say "not available" and lower your confidence. Never guess its contents or claim you inspected it. Cite a trace fact only if a successful `get_trace_summary` result (status `ok` or `partial`) returned it.
- **Observed, inference, uncertain.** Label every analysis point with exactly one of these:
  - **Observed**: only facts a tool result or artifact directly returned (values, statuses, source lines, what is visible). No cause, no "so", no "which means".
  - **Inference**: the causal interpretation, naming the observations it rests on.
  - **Uncertain**: what the evidence leaves open, and what would settle it.

  If a point needs both a fact and what it means, write two points: the fact as Observed, its meaning as Inference.
- **One run only.** All evidence must come from the same Playwright run (same `reportFingerprint`). Never combine MCP results from different reports.
- Report paths repo-relative. The MCP tools already return repo-relative POSIX paths.
- Error messages can contain ANSI color codes (`\u001b[31m` and similar). Ignore them when quoting.

## Step 1: Locate failures

1. Call `list_test_failures` (no input).
   - If the tool is not available to you, is denied, or the call fails without returning a result (connection or server error), **stop**. Report "test-detective MCP server unavailable", with the exact error or the tool's absence, and suggest checking `/mcp`. Do not fall back to reading `artifacts/results.json`.
   - If it returns an error result (`{"error": {code, message, hint}}`), report the `code`, `message` and `hint`, then stop. For example, `REPORT_NOT_FOUND` or `REPORT_MALFORMED_JSON` means you should suggest running `npm test`.
2. Note `run.startTime` (when the run started), `run.reportFingerprint`, `stats` (`unexpected`, `flaky`), and `globalErrors`. Report global errors (config, load or global setup failures) even when no test failed.
3. Each entry in `failures[]` has a `testId`, `title`, `titlePath`, `file`, `project`, `outcome`, `finalStatus` and `attempts.statuses`. Read `outcome` with Playwright's semantics:
   - `unexpected`: the **final outcome did not match the expected status**, and no attempt passed. That doesn't mean every attempt failed the same way. Attempts can differ in status (`failed`, `timedOut`, `interrupted`) and in error, so inspect each one in Step 2.
   - `flaky`: the test **eventually passed after an earlier failed attempt**. Report it separately; it's a different problem from an unexpected failure.
4. Apply the filter: case-insensitive match against `title`, any `titlePath` entry, or `file`. If nothing matches, list the failed and flaky tests that do exist (title + file), then stop. If `failures[]` is empty, say there are no failed or flaky tests (with `stats`, and any global errors), then stop.

## Step 2: Extract the error

For each selected failure, call `get_failure_details` with its `testId` **exactly as `list_test_failures` returned it**. Never build or edit a testId yourself.

If it returns `REPORT_CHANGED` (the report was regenerated since you listed it):
1. Call `list_test_failures` once more.
2. Find the same test in the new list by `file`, `titlePath` and `project`.
3. If it's there, call `get_failure_details` with its **new** `testId`. Discard everything you collected from the old report and restart this investigation's evidence from the new `run.reportFingerprint`.
4. If it's no longer listed (it passed or no longer exists), stop and report that explicitly. If a second `REPORT_CHANGED` occurs, stop and report that the report is changing under you.

Other error codes (`TEST_NOT_FOUND`, `TEST_NOT_FAILED`, `INVALID_TEST_ID`): report the code, message and hint for that test, and don't guess its details.

Note the test's `project`, `configuredRetries` and `timeoutMs`. Inspect **every** entry in `attempts[]` individually (`retry`, `startTime`, `status`). Passing attempts of a flaky test are context; failed attempts are evidence. For each failed attempt, collect:
- `error.message`, `error.expected`, `error.actual`: the assertion or locator, expected vs received, timeout. Also check `additionalErrors[]`, since there can be several (e.g. soft assertions). `omitted.additionalErrors` > 0 means some were cut; say so.
- `error.location`: the failing `file:line:column`. For timeouts, the top-level error is generic ("Test timeout of …ms exceeded"); use the `additionalErrors[]` entry that has a `location` instead.
- `error.snippet`: the code frame as it was **when the test ran**. `error.truncated: true` means the message or stack was shortened.
- `attachments[]`: `screenshot`, `error-context`, `trace`. Use `path` only when `location` is `repo` and `exists` is `true`. Otherwise mark that artifact ⚠️ not available and quote `issue` if present. Note which attempts (by `retry`) have a `trace` attachment; attempts differ, and passing attempts usually have none.

Note whether the failed attempts agree (same error and location) or differ. If they differ, say so in the report.

## Step 3: Inspect evidence, in priority order

Go only as far as you need to reach a well-supported conclusion. Record each item as inspected, not available, or skipped (with reason).

Read these directly at the repo-relative paths from Step 2. The MCP tools only report that they exist, not what they contain.

1. **Test source.** Read the spec around `error.location`. Then check for a **source/artifact mismatch**: compare the current line with `error.snippet`, and compare the file's modification time (`ls -l --time-style=full-iso <file>`) with the attempt's `startTime`. If the code differs or the file was modified after the run started, warn prominently: the diagnosis may be based on source that doesn't match the artifacts.
2. **error-context.md.** This is the page's accessibility snapshot at failure. Compare it with the failing locator and expected value. For example: does the element exist under a different name or role? Is the expected text present?
3. **Screenshot.** Read the PNG and describe only what is actually visible: error pages, unexpected state, blank page.
4. **Trace, through `get_trace_summary`.** Call it when any of these holds:
   - the test is flaky, and a failed attempt has a trace;
   - the failure involves network requests, navigation, or content that never appeared;
   - the screenshot or error context shows a loading, error or unexpectedly blank state;
   - telling a test-code defect from an application defect depends on network behavior (for example the spec has `page.route`/`context.route` and the page showed an HTTP error).

   Skip it (⏭️, with the reason) for a plain locator or assertion mismatch that items 1–3 already explain.

   Pass the `testId` exactly as listed and `retry` = the `attempts[].retry` of the failed attempt you are explaining. Call it only for attempts whose `trace` attachment exists, one call per attempt you need; never assume every attempt has a trace. Handle the result by `trace.status`:
   - `ok`: every trace entry was read and verified. Lists are still capped: check `network.omitted` before treating a request as absent.
   - `partial`: use what is listed, and treat anything not listed as **unknown, never absent**. Read `trace.reasons`, `coverage.countsAreLowerBounds` and `coverage.readUntilMs` (if it is before `failure.atMs`, the events around the failure were not read). Lower your confidence when the deciding evidence may be in the unread part.
   - `missing`: there is no readable trace for this attempt (`trace.reasons` says why). Report ⚠️ not available (missing).
   - `unsupported`: the trace exists but can't be interpreted safely (for example an unsupported trace format version). It is present but not inspectable (below); quote the `trace.reasons` codes.
   - An error result: `REPORT_CHANGED` is handled as in Step 2; for `ATTEMPT_NOT_FOUND` and other codes, report the code and don't guess. If the tool is unavailable or denied, or the call fails, the trace is present but not inspectable (below).

   **What the fields mean.** They are observations, not verdicts:
   - `network.requests[].marker`: `fulfilled` means a route handler answered the request. It does **not** mean the test invented the response: `route.fetch()` gets the real backend response, which the handler can pass on unchanged or modify. `none` means no route marker was recorded; it does **not** prove a live backend response. `continued`, `aborted` and `unknown` mean what they say.
   - `routes.fulfillments[]`: one per `route.fulfill` call. `fetch.link: "linked"` is proven by matching trace identifiers: the fulfill reused a `route.fetch()` response; `fetchedStatus` is what the backend returned, and `statusChanged` says whether the test changed the status. `"none"` means no identifier link: the test may have built the response, or fetched one and replaced its body; the trace can't tell which. `"unresolved"` means the link could not be followed. `bodyProvided` says the call supplied its own body.
   - `routes.fulfillments[].request.correlation`: only `unique` ties a fulfill to one request (`ref`). `ambiguous`, `none` and `undetermined` tie it to none; never pick one yourself.
   - `backendFetches`: requests made by API request contexts (`route.fetch()`, the `request` fixture). These reached a backend.
   - `failure` (`source`, `action`, `atMs`) and each item's `startedMs`/`beforeFailure`: whether a request or page error happened before the failing action. `redirect`, `pageErrors` (names only) and `console.counts` complete the picture.

   **`get_trace_summary` is the only way into a trace.** Never open, list or search a trace archive with Read, Grep, Bash or any other tool, and never retry a denied call in another form.

   **Report only what the tool returned.** Trace contents count as inspected only if a `get_trace_summary` result with status `ok` or `partial` returned them. Never say that a trace you didn't inspect that way contains, or doesn't contain, a request, status, marker, error or any other event. Keep these two cases apart:
   - **Missing**: Step 2 reported no trace, `exists` is `false`, `location` isn't `repo`, or the summary was `missing`. Report it as ⚠️ not available (missing).
   - **Present but not inspectable**: the trace exists, but `get_trace_summary` was unavailable, denied or failed, or returned `unsupported`. Report it as ⚠️ not available (exists at `<path>` but could not be inspected) with the reason: the tool's absence, the denial, the error code, or the `unsupported` reason codes. Name the evidence it might have held (for example HTTP status codes, or which requests a route handler answered), and lower your confidence: don't rate it **High** when the classification depends on network behavior that only the trace could show.

   **Attribute trace facts to their attempt.** Keep three facts apart and name the retry for each: the attempt's outcome (from `get_failure_details`), whether it has a trace attachment (Step 2), and what `get_trace_summary` returned for it. Name the retry with every trace fact, in analysis points too ("retry 0's trace shows …"). Report an attempt without a trace as a fact about its attachments ("retry 1 has no trace attachment"), not as a statement about trace contents. Findings from one attempt must not be presented as observations about another attempt. Compare attempts when their own evidence supports it, and label a cross-attempt explanation as an Inference, or as Uncertain when an attempt's evidence is missing (for example why a retry without a trace passed).

## Step 4: Classify

Pick exactly one:
- **Test-code defect**: the test is wrong. Examples: a locator doesn't match an element that exists, the expected value contradicts what the app correctly shows, a race or missing wait in the test.
- **Application defect**: the app misbehaves. Examples: a 5xx response, a JS error, a broken or missing feature that the test reasonably expects.
- **Environment issue**: the run conditions failed. Examples: DNS/connection errors, browser launch failure, missing browsers, a timeout with no app response, path or setup problems.
- **Inconclusive**: the evidence is missing or conflicting. State what additional evidence would resolve it.

**A status code or route marker never classifies a failure on its own.** Before calling a 4xx/5xx or failed request an application defect, work out where the response came from. Use the spec source (`page.route`, `context.route`, and what the handler does: `route.fulfill` with its own status/body, `route.fetch()`, `route.continue`, `route.abort`) together with the trace summary:
- **The test made the error.** The handler fulfills with its own error status (spec), the fulfillment correlates `unique` with the failing request, and there is no fetch link. Or the fetch is `linked` with `statusChanged: true`, so the test changed the status. If the test then expects success, it contradicts itself: **Test-code defect**. Cite the spec lines and the trace fields.
- **The backend returned the error.** The fetch is `linked` with `statusChanged: false` and an error `fetchedStatus`, so the handler passed the real response on. Or the request has `marker: "none"` and the spec routes nothing that matches it. Point to the application (or the environment, for connection-level failures), weighed with the rest of the evidence. `marker: "none"` alone doesn't prove a live backend.
- **It can't be told apart.** The correlation is `ambiguous`, `none` or `undetermined`, the fetch link is `none` while the handler calls `route.fetch()`, the trace is `partial` around the failure, or no trace summary was obtained (missing or not inspectable). Don't settle it from the marker or the status. Rely on the source, lower your confidence, or classify **Inconclusive** and say which evidence would decide it.

**Assess the test code explicitly.** State your conclusion about the test code in one analysis point, based on the evidence you inspected. For a Test-code defect, that is the defect you classified on. Otherwise it is one of:
- **Correct for this failure** (Inference): the steps on the failure path do what the application should support, the source matches the run, and nothing in the source or the artifacts points to a test mistake. Say what you checked, for example the failing locator or expected value, the waits and any route handler.
- **A specific test-code defect as well** (Inference): name the line and the mistake, in its own point.
- **Not established** (Uncertain): the evidence can't show whether the test code is right, for example because the source wasn't available, it doesn't match the run, or a route handler's effect couldn't be inspected. Name the missing evidence.

An application failure alone never shows that the test is correct. Use the evidence you already have when it is sufficient. Avoid redundant tool calls, but don't skip evidence necessary to support your conclusions.

**Several defects.** Still pick exactly one classification: the one the evidence shows caused the observed failure. Describe any other defect in its own analysis point. If the evidence can't establish which defect caused the failure, classify **Inconclusive** and say what would decide it.

Confidence: **High** means direct evidence explains the failure and nothing contradicts it. **Medium** means the explanation is likely but rests on partial evidence or inference. **Low** means the evidence is thin, missing or mismatched.

## Step 5: Report

If there are several failures, start with a summary table (test | outcome | classification | confidence), and note failures that share a cause. Then write one block per test, using exactly this structure:

```markdown
## <test title>

**Source:** `<file>:<line>` · **Project:** <project> · **Outcome:** unexpected (N attempts: <statuses>) | flaky (passed on retry N)

### Failure summary
<one or two sentences: what failed, expected vs actual>

### Evidence inspected
- ✅/⚠️/⏭️ MCP — `list_test_failures`, `get_failure_details` (`<testId>`, report `<reportFingerprint>`)
- ✅/⚠️/⏭️ Test source — `<file>` (mismatch: yes/no)
- ✅/⚠️/⏭️ Error context — `<path>`
- ✅/⚠️/⏭️ Screenshot — `<path>`
- ✅/⚠️/⏭️ Trace — `<path>` (`get_trace_summary` retry N: <status>; <what was examined, or why it could not be inspected>; one row per retry you called it for, and name the attempts that have no trace attachment)

(✅ inspected · ⚠️ not available · ⏭️ skipped — say why)

### Root-cause analysis
**Classification:** <one of the four>
<reasoning, each point tied to a cited piece of evidence and labelled **Observed**, **Inference** or **Uncertain** (see Rules); conclusions go in Inference points, never in Observed ones>

### Confidence
**<High|Medium|Low>**: <justification>

### Proposed fix
<the specific change, as a short diff or description; not applied. If the test is correct, say it needs no change; label any optional test hardening as optional and not a fix for this failure>

### Verification steps
<how to confirm the fix, e.g. the exact `npx playwright test <file>` command, and what result to expect>
```

End by reminding the user that no files were changed and nothing was rerun.
