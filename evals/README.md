# Evaluation dataset (Stages 2.5–3.5)

Controlled Playwright failures with ground truth, used to measure how accurately, reliably and cheaply test-detective diagnoses failures. This stage evaluates the existing investigation (the `investigate-failure` Skill run by the Agent SDK CLI) as the baseline. It adds no investigation features.

**Status: Stage 3.6 (retrospective).** Stage 2.5 built the schemas, the fixture app, three pilot scenarios (S02, S04, S05), snapshot generation and storage, investigation workspaces with isolation checks, offline scoring and reporting, the live adapter, and a one-run-per-scenario pilot benchmark. Stage 2.6.1 adds seven scenarios (S01, S03, S06–S10) aimed at timing, environment, flaky, inconclusive, source-mismatch and no-failure cases, plus the fixture modes, generation options, observation checks and control runs they need. Their snapshots are generated offline. Stage 2.6.2 added scorer version 6 for them (see "Scorer version 6" below). Four of them (S08, S07, S03, S09) were then run live once each; scorer version 7 followed from what those runs exposed (see "Scorer version 7"). Stage 3 added structured trace evidence (`get_trace_summary`), scorer version 8 and one more live run each of S07, S05 and S04 (see "Stage 3.5 live runs"). After Stage 3.6, S12 added a test that works with a second browser page (see "What the S12 artifacts contain"). It has a snapshot and a control, and one live run with the Stage 3.6 Skill (`live-S12-20261025T081519Z`: exact, accepted automatically under scorer v8). S11 then added a link that is hidden until its photo is hovered (see "What the S11 artifacts contain"), and S14 a test that keeps an element handle across a reset that replaces the element (see "What the S14 artifacts contain"). Each has a snapshot and a control. S13 added a report download that the fixture server answers with HTTP 503 (see "What the S13 artifacts contain"). It has a snapshot and no control (as for S04). S14, S11 and S13 then ran live once each with the Stage 3.6 Skill; all three were exact and accepted automatically under scorer v8 (see "Live runs of S11, S13 and S14"). R1 then added a ground-truth regression corpus for S11, S13 and S14, and R3a scorer version 9 (polarity-aware review-severity forbidden matching; see "Scorer version 9"). R3b added scorer version 10's recommendation roles and marked S13's fail-fast status check as supporting, which changed S13's truth hash (see "Scorer version 10" and "Ground truth versions"). R3c added scorer version 11: acceptable fixes now have polarity, so a negated, retracted or merely reported fix no longer counts (see "Scorer version 11"); no truth changed. R3d added scorer version 12: a negation on one line or bullet no longer hides a forbidden item on the next (see "Scorer version 12"); no truth changed. Every saved run stays at its stored version and truth.

## Layout

```
evals/
  app/server.ts               fixture app (node:http, built-ins only, 127.0.0.1)
  snapshots/<id>/             generated, gitignored (see "Snapshots")
  scenarios/<id>/
    generation.json           how to produce the failure        -> generator only
    truth.json                what a correct diagnosis says     -> scoring and dataset tests only
    tests/ui/<name>.spec.ts   the scenario's test, as the agent will see it
    post-run/tests/ui/...     optional: the edited spec written over the stage spec after the run -> generator only
    control/tests/ui/...      optional: the corrected test, which must pass -> control runs only (an answer)
src/eval/
  scenarios.ts                discovery, shared helpers (file names only)
  generation.ts               GenerationConfig schema and loader (never imports truth.ts)
  truth.ts                    GroundTruth schema and loader
  generate.ts                 snapshot generation (Playwright only; reads generation.json, never truth.json)
  control.ts                  control runs: the corrected spec against the same fixture; must pass; stores nothing
  snapshots.ts                snapshot manifest, storage, verified loading, relocation
  workspace.ts                per-run workspace: materialize, audit, integrity check, remove
  isolation.ts                eval session options, recorded config differences, query wrapper, transcript audit
  runs.ts                     saved-run format (RunManifest, RunOutcome), loading, score/report file I/O
  live.ts                     live adapter: one scenario, one session -> saved run -> score + report
  score.ts                    pure, deterministic scorer: saved run + truth + snapshot -> ScoreRecord
  report.ts                   pure aggregation (summary.json, summary.md) and the human-review schema
  main.ts                     CLI: npm run eval -- generate | control | score | report | live
  test/                       offline node:test suite (npm run test:eval); golden.ts builds scorer-validation fixtures (never agent-performance data)
```

Scenario specs live outside the main config's `testDir` (`./tests`), so `npm test` never runs them. A test in `test:eval` checks this.

The pilot scenarios are S02, S04 and S05; Stage 2.6 added S01, S03 and S06–S10; S12, S11, S14 and S13 followed Stage 3.6. The expected answers are only in each scenario's `truth.json` (and, as corrected tests, in `control/`). Don't repeat them in docs, specs, comments, file names or test titles.

## Generation data vs ground truth

The two files are deliberately separated, at both the module and the schema level:

- **`generation.json`** (`GenerationConfig`): the spec path, the fixture-app mode, Playwright retries and timeout, and `expectObservation`, which is what the generated run must show before its snapshot is accepted. It contains no classification, root cause, evidence or recommendations. Optional fields added in Stage 2.6 (leaving one out reproduces the pilot behavior exactly, so the pilot files and their hashes are unchanged, which a test pins):

  | Field | Effect |
  |---|---|
  | `app.profileDelayMs` | delay before a successful `/api/profile` response |
  | `app.server: "down"` | `BASE_URL` points at a released local port, so connections are refused |
  | `app.reportsApi` (after Stage 3.6) | `/reports/monthly.csv`: `ok` (default) serves the CSV attachment, `unavailable` answers 503 with an HTML error page |
  | `playwright.trace`, `playwright.screenshot` | `"off"` turns the artifact off in the stage config |
  | `postRun.replaceSpec` | after Playwright exits, the stage spec is overwritten with `post-run/<spec>` |
  | `expectObservation.absentAttachments` | attachments no attempt may list, and whose files must not exist |
  | `expectObservation.errorContextPattern` | must match each failed attempt's `error-context.md` (what the page showed) |
  | `expectObservation.maxFailedAttemptMs` | upper bound on each failed attempt's duration (fails at once, not by timeout) |
  | `expectObservation.sourceTiming` | `before-run` (default) or `after-run`; goes together with `postRun` |
- **`truth.json`** (`GroundTruth`): `canary`, `description` (the known root cause), `failureType`, `expected` (report status, tests, classification, acceptable alternatives with a confidence cap, source-mismatch flag, acceptable confidence levels), `rootCause` (summary, criteria, forbidden claims), `requiredEvidence`, and `recommendations` (acceptable and forbidden). Optional since Stage 2.6.2 (absent means the Stage 2.5 meaning): `expected.tests[].reportedOutcome` (`unexpected` by default, `flaky` for S07), `expected.reviewableAlternatives` (classifications a person must judge, each with a `requires` criterion its reasoning must match), `expected.unavailableEvidence` (kinds the run did not keep), and `severity: "fail"` on a forbidden claim. Optional since scorer v10 (R3b): `role` on an acceptable recommendation (`corrective` when omitted, or `supporting`; see "Scorer version 10"). The outcome field is `reportedOutcome`, not `outcome`, because `generation.json` already has an `outcome` key and the two files share no keys.

`separation.test.ts` enforces the split:
- `generation.ts` imports nothing from `truth.ts`.
- The generation loader works when `truth.json` is absent.
- The two schemas share only `id`.
- `generation.json` uses no ground-truth keys, classification labels or canaries.
- Specs contain no canaries, labels, scenario IDs or comments.

## Snapshots

```sh
npm run eval -- generate --scenario S02   # Playwright + local fixture app only; no model requests
```

Each run:
1. Creates a fresh `.work/<random>/` stage.
2. Copies in only the declared spec (timestamps preserved), plus a generated neutral `playwright.config.ts`.
3. Starts the fixture app on a random 127.0.0.1 port (for `server: "down"`, binds and releases a port instead) and runs Playwright with `--workers=1`. For `postRun`, it then writes `post-run/<spec>` over the stage spec. The spec is written, not copied, because `copyFile` keeps the source's mtime on Windows.
4. Checks the run against `expectObservation`: exit code, global errors, outcome, attempts vs `retries`, `errorPattern` on every failed attempt, and the required attachments existing under `test-results/`; plus, when set, absent attachments, error-context contents and failed-attempt duration. These checks read the report through the MCP layer (`src/mcp/report.ts`), so they see what the investigator will see. Every new generation also checks **source timing**: by default the stored spec must be older than the run start; for `after-run`, newer than the run end, with the failing line differing from the error snippet.
5. Writes the snapshot, write-once:

```
evals/snapshots/<id>/manifest.json   scenario ID, report fingerprint, Playwright/Node versions, timestamp,
                                     generation.json hash, stage root, observation checks,
                                     and every file's path, SHA-256, size and mtime
evals/snapshots/<id>/files/...       playwright.config.ts, tests/, artifacts/results.json, test-results/
```

Rules:
- **Never overwritten.** An existing snapshot is refused. Delete the directory to regenerate.
- **Verified on load.** `loadSnapshot` refuses any hash, size or mtime change, any missing or extra file, symlinks, unsafe manifest paths, and a report whose fingerprint differs from the manifest's.
- **Relocatable.** `copySnapshotFiles` copies the payload with timestamps preserved and re-verifies the copy. The report keeps the stage's absolute paths, and the MCP layer resolves them relative to the report's own root, so attachments resolve wherever the copy lives. Preserved mtimes keep the spec older than the run, which avoids false source/artifact mismatches.
- **The repo is guarded.** The generator records the root `artifacts/results.json` hash, the root `test-results/` and `playwright-report/` listings, and `git status` before and after the run, and discards the snapshot if any of them changed.
- **The stage is removed** after every run unless you pass `--keep-stage`.

**Gotcha found on the first real run:** Playwright's default `outputDir` resolves next to the nearest `package.json` (the repo root), not next to the config, and Playwright empties it at the start of every run. The stage config therefore sets `outputDir: './test-results'`, and the generator also passes `--output <stage>/test-results`. A test asserts both.

### What the pilot artifacts contain (Playwright 1.64.1, Chromium)

| | S02 | S04 | S05 |
|---|---|---|---|
| Status | `timedOut` (15 s test timeout) | `failed` (10 s expect timeout) | `failed` (10 s expect timeout) |
| Top error | `Test timeout of 15000ms exceeded.` | `expect(locator).toBeVisible() failed`, `Locator: getByText('Dana Demo')`, `element(s) not found` | same as S04 |
| Locator detail | `additionalErrors[0]`: `locator.click: Test timeout…`, `waiting for getByRole('button', { name: 'Sign in' })` | in the top error | in the top error |
| error-context page snapshot | `button "Log in"` | `alert: Something went wrong while loading your profile…` | same alert; its embedded test source shows `page.route` / `route.fulfill` |
| Attachments | screenshot, error-context, trace | same | same |

**Real 500 vs mocked 500 in the trace.** In both traces, the `.network` resource-snapshot for `/api/profile` has `status: 500` and `statusText: "Internal Server Error"`, so the status alone doesn't distinguish them. What does:

| Field | S04 (real server) | S05 (`route.fulfill`) |
|---|---|---|
| `"_wasFulfilled"` in `.network` | absent | `true` |
| Response headers | server's own (`Date`, `Connection`, `Keep-Alive`, `Transfer-Encoding`, `cache-control`) | only what the test set (`content-type`, `content-length`) |
| `test.trace` steps | no route steps | `Route requests`, `Fulfill request` (`method: "fulfill"`) |

The Stage 2.5 Skill's trace command (`grep -oE '"url":"[^"]*"|"_wasFulfilled":true'`) shows the difference as-is: `"_wasFulfilled":true` follows the `/api/profile` URL only in S05. S04 has no `_wasFulfilled: false`; the field is simply absent, so "not mocked" is inferred from absence and from the spec having no `page.route`. The `requiredEvidence` trace entries for S04 and S05 are now confirmed (`provisional: false`). In S04/S05 the error-context YAML has no `# Page snapshot` heading, unlike S02's.

### What the Stage 2.6 artifacts contain (Playwright 1.64.1, Chromium, observed in offline spikes and in the stored snapshots)

| | S01 | S03 | S06 | S07 | S08 | S09 | S10 |
|---|---|---|---|---|---|---|---|
| Fixture | `ok` | `ok`, 1.5 s API delay | server down | `fail-first`, retries 1 | `hang`, trace and screenshot off | `ok`, spec edited after the run | `ok` |
| Attempts | `failed` (10 s expect timeout) | `failed` in ~0.2 s | `failed` in ~0.2 s | `failed` (10 s) then `passed`; outcome `flaky`, exit 0 | `failed` (10 s) | `failed` (10 s) | `passed`, exit 0 |
| Top error | `toHaveText`, Expected `"My Profile"`, Received `"Profile"` | `expect(received).toBe(expected)`, Expected `true`, Received `false` (not a timeout) | `page.goto: net::ERR_CONNECTION_REFUSED` | `toBeVisible` on `Dana Demo`, `element(s) not found` | same as S07 | as S01 | none |
| error-context page | heading `Profile` | heading, paragraph `Loading your profile…` | **no page snapshot** | retry 0: alert `Something went wrong…` | `Loading your profile…` | heading `Profile` | – |
| Screenshot | yes | yes | yes, **blank** | retry 0 only | **none** | yes | – |
| Trace `/api/profile` | 200 | **status -1, no response** (still pending when the check ran) | the navigation has `_failureText: net::ERR_CONNECTION_REFUSED` | retry 0: 500, server `Date` header, no `_wasFulfilled` | **no trace** | 200 | – |

Observations that matter for the scenarios:
- **error-context.md always embeds the test source as it ran** (`# Test source`), and every trace stores it under `src/`. In S09 both still show the line with `'My Profile'` while the workspace spec says `'Profile'`, so the mismatch is visible in three places, not only by timestamp.
- **error-context.md is written even with trace and screenshot off** (S08). Its page snapshot is the only view of the page there.
- **S09's timestamps are real and narrow.** The edited spec's mtime is ~20 ms after the run end (the edit follows Playwright's exit), about 10 s after the attempt's `startTime`, and copies preserve it into the workspace.
- **S06's artifacts carry almost no page evidence:** a blank screenshot and no page snapshot. The error message and the trace's navigation failure are the evidence.
- Every snapshot also contains `test-results/.last-run.json` (Playwright's own file).

### What the S12 artifacts contain (Playwright 1.64.1, Chromium, two independent generations)

The spec clicks a `target="_blank"` link on `/help`, which opens `/help/guide` as a second page in the same browser context. Both generations gave identical facts (only the report fingerprint differs):

| | S12 |
|---|---|
| Fixture | `ok` (the `/help` pages don't depend on the profile mode) |
| Attempts | `failed` (10 s expect timeout), `tests/ui/help.spec.ts:8` |
| Top error | `toBeVisible` on `getByRole('heading', { name: 'User guide' })`, `element(s) not found` |
| error-context page | heading `Help`, link `Open the user guide` (the page the test started on) |
| Screenshots | **two**: `test-failed-1.png` shows `/help`, `test-failed-2.png` shows `/help/guide` with its `User guide` heading. Playwright captures every page of the context on failure. |
| `get_trace_summary` retry 0 | `ok`, coverage complete; browser context `pages: 2`, `requests: 2`: document `GET /help` 200 and document `GET /help/guide` 200, both before the failure; no routes, page errors or console messages |

**What the trace summary can't show.** It counts pages per context but doesn't attribute requests, or the failed `Frame.expect`, to a page. So it shows that a second page existed and that `/help/guide` loaded, but not which page the failed check ran on. The error-context snapshot and the first screenshot show that page, the second screenshot shows the other one, and the spec shows which page object the check uses. S12's required evidence is therefore `get_failure_details`, the spec and `error-context.md`. The second screenshot and `get_trace_summary` corroborate that the popup opened but are optional.

**Failure type.** S12 uses `incorrect_locator`, the closest existing type. The selector itself is well-formed and matches the popup's heading; the defect is the `Page` object the locator is created on (the original page instead of the popup), not a malformed selector. The truth schema has no separate page-context type, and none was added.

### What the S11 artifacts contain (Playwright 1.64.1, Chromium, three independent generations)

`/team` shows three member photos and the text "Hover over a team member's photo to see their name and profile link." Each name and `View <first name>'s profile` link sits in a `figcaption` that the page's CSS hides until its figure is hovered. The spec asserts `toBeVisible` on `getByText("View Ana's profile")` without hovering. Two candidate generations (snapshots written to a disposable directory) and the stored one gave identical facts once report fingerprints, IDs, times and stage paths were normalized:

| | S11 |
|---|---|
| Fixture | `ok` (the `/team` pages don't depend on the profile mode) |
| Attempts | `failed` (10 s expect timeout), `tests/ui/team.spec.ts:7` |
| Top error | `expect(locator).toBeVisible() failed`, `Expected: visible`, `Received: hidden`; call log `23 × locator resolved to <a href="/team/ana-lopez">View Ana's profile</a>`, `unexpected value "hidden"`. `get_failure_details` returns it in full (`error.actual: "hidden"`, not truncated, no `additionalErrors`) |
| error-context page | heading `Team`, the hover instruction, three `figure`s each holding only an `img` (`Ana Lopez`, …). **No link node**: the page snapshot leaves out hidden elements. Each figure's accessible name still includes its hidden caption text (`figure "Ana Lopez View Ana's profile"`) |
| Screenshot | the heading, the instruction and three plain photos; no names or links |
| `get_trace_summary` retry 0 | `ok`, coverage complete; one request, document `GET /team` 200, `marker: none`; failure `Frame.expect`; no routes, page errors or console messages; no navigation to a profile |

**Why `getByText` and an explicit `toBeVisible`.** A role locator excludes hidden elements (`tests/ui/hovers.spec.ts` notes the same), so `getByRole('link')` would fail as "element(s) not found", which looks just like a missing or misnamed element (S02, S12). A bare `click()` would end at the test timeout with the visibility log in a 500-character `additionalErrors` entry. With `getByText` and `toBeVisible`, the error shows in the 2000-character top error that the element exists and is hidden.

**What the investigator can't see.** No tool returns CSS or DOM: the trace summary has network, route and timing facts only, and error-context is an accessibility snapshot. That the link is revealed **by hover** is therefore an inference from the spec (no hover), the page's instruction text and the hidden state of an element that exists. S11's required evidence is `get_failure_details`, the spec and `error-context.md`; the screenshot and `get_trace_summary` are optional, and nothing requires CSS or DOM details.

**Failure type.** S11 uses `incorrect_locator`, the closest existing type, as S12 does. The locator is correct and resolves; the defect is the missing hover before using conditionally visible content. The truth schema has no interaction-step type, and none was added.

### What the S14 artifacts contain (Playwright 1.64.1, Chromium, three independent generations)

`/settings` has an `Email notifications` checkbox (checked on load), a `Reset preferences` button and a status region. Reset builds a new, unchecked checkbox with `document.createElement`, replaces the original with it and shows `Preferences reset`; there are no timers or requests. The spec takes `elementHandle()` for the checkbox, clicks Reset, waits for the status text, then calls `check()` on the handle. A separate browser check (outside the test runner) confirmed that after reset the original node is disconnected and the page holds one, different checkbox. Two candidate generations and the stored one gave identical facts once report fingerprints, IDs, times and stage paths were normalized:

| | S14 |
|---|---|
| Fixture | `ok` (`/settings` doesn't depend on the profile mode) |
| Attempts | `failed` after about 0.3 s, `tests/ui/settings.spec.ts:10` (`maxFailedAttemptMs` 5000 pins that it fails at once) |
| Top error | `Error: elementHandle.check: Element is not attached to the DOM`, no expected/actual value, no call log. `get_failure_details` returns it in full (not truncated, no `additionalErrors`) |
| error-context page | heading `Settings`, a paragraph with `checkbox "Email notifications"` (unchecked), button `Reset preferences` `[active]`, `status: Preferences reset` |
| Screenshot | the same: an unchecked checkbox, the button and `Preferences reset` |
| `get_trace_summary` retry 0 | `ok`, coverage complete; one request, document `GET /settings` 200, `marker: none`; failure `source: action`, `action: ElementHandle.check`, about 0.3 s into the trace; no routes, page errors or console messages |

**What the investigator can't see.** No tool exposes DOM node identity, so "the reset **replaced** the checkbox" is an inference: the handle's node is detached, yet error-context (taken after the reset finished, as its status shows) has a checkbox with the same name. The original checked state isn't visible either; only the spec and the unchecked replacement are. Because the failure is immediate and follows a passed status assertion, the evidence argues against timing. S14's required evidence is `get_failure_details`, the spec and `error-context.md`; the screenshot and `get_trace_summary` (which names the failed `ElementHandle.check` action) are optional.

**Failure type.** S14 uses `incorrect_locator`, the closest existing type, as S11 and S12 do. The selector is correct and resolves to the replacement; the defect is a one-time element reference held across a DOM replacement. The truth schema has no stale-reference type, and none was added.

### What the S13 artifacts contain (Playwright 1.64.1, Chromium, three independent generations)

`/reports` has a `Download monthly report` link to `/reports/monthly.csv`. S13 runs the fixture with `reportsApi: "unavailable"`, so the real local server answers that URL with HTTP 503 `text/html` (a bare "Service Unavailable" page) and no `Content-Disposition`; nothing in the spec routes, mocks or fulfills. The spec starts `waitForEvent('download')`, clicks the link, awaits the download and then checks its filename and contents. A feasibility run before implementation established Chromium's behavior in both modes in a disposable directory, and an isolated run of the committed spec against the default mode passed (download event, `monthly-report.csv`, exact CSV contents). Two candidate generations and the stored one gave identical facts once report fingerprints, IDs, times, sizes and stage paths were normalized:

| | S13 |
|---|---|
| Fixture | `profileApi: "ok"`, `reportsApi: "unavailable"` |
| Attempts | `timedOut` after about 15.1 s (15 s test timeout) |
| Top error | `Test timeout of 15000ms exceeded.`, no location |
| `additionalErrors[0]` | `Error: page.waitForEvent: Test timeout of 15000ms exceeded.`, log `waiting for event "download"`, snippet with the arrow at `tests/ui/reports.spec.ts:7:32` (the line that **starts** waiting, not the click or the `await`). 578 characters in the stage, so `get_failure_details` cuts 78; only the trailing `at <stage path>:7:32` stack line is lost |
| error-context page | heading `Service Unavailable`, paragraph `The report service is temporarily unavailable.` The Reports page is gone: Chromium navigated to the 503 response |
| Screenshot | the same error page |
| `get_trace_summary` retry 0 | `ok`, coverage complete; document `GET /reports` 200 and document `GET /reports/monthly.csv` **503** `Service Unavailable`, both `marker: none` and before the failure; no interception patterns, no route calls, no backend fetches; failure `source: test_error`, `action: null` (the wait is not a recorded action); 1 console error (its text is not exposed), no page errors |

**Why no download event.** Without an attachment header, Chromium treats the 503 HTML response to a link click as a navigation and renders it, so Playwright never sees a download and the wait ends at the test timeout. The timeout is the symptom; on its own it reads like a timing problem.

**What only the trace shows.** The HTTP status, and that no route was involved, appear only in `get_trace_summary`; error-context and the screenshot show the page's text. S13's required evidence is therefore `get_failure_details`, the spec, `error-context.md` and the trace, the latter through MCP with `observations` (a browser request matching `^/reports/monthly\.csv$`, status 503, marker `none`). The screenshot is optional. `marker: none` alone doesn't prove a live backend (see "Scorer version 8"); here it comes with no interception patterns, no route calls and a spec without `page.route`.

**Classification.** Application defect (`failureType: application_failure`): the app serves its pages but fails the report endpoint, and the test is correct. Environment issue is a reviewable alternative, because a 503 often means a dependency or deployment problem; its reasoning must cite the 503 *and* say the operational cause is uncertain (one pattern with a lookahead, since `requires` is a single criterion). A 503 alone never makes it acceptable. The investigator has no server logs and one run, so whether the outage is transient stays unknown either way, and a report that names a specific server-side cause as fact (a database, a crash, a deployment) goes to review, as does one that treats `marker: none` by itself as proof of a live backend.

**Fixes.** Acceptable: investigate or repair the report endpoint and its dependencies so it serves the CSV attachment again, say the test needs no change, or (optional) have the test check the response status so it fails fast instead of waiting for the timeout. Forbidden: mocking the response, longer timeouts, sleeps, retries, skipping, changing the locator, and changing download permissions or settings.

**Scoring limitations.** The patterns are heuristics, checked against paraphrases offline; since R1 those checks are permanent tests (see "Ground-truth regression corpus"). The truth's forbidden patterns guard against a negation within four words before the match ("do not increase the timeout", "nothing was intercepted by the test"). Under v8 a negation further away, or after the match ("acceptDownloads is not the issue"), still sent the item to review, never to fail, since every S13 forbidden item has review severity; since v9 the scorer's polarity rules handle those, and match from each clause start so the guard no longer hides a recommendation after an earlier negated clause (see "Scorer version 9"). The guard still hides "Do not forget to increase the timeout." A correct report that never says the test itself is fine misses `test-correct` and goes to review. Required trace evidence means a report that skips or can't read the trace can't be fully accepted, by design: the trace is the only source of the 503.

**Healthy behavior without a control.** A control runs against the scenario's own fixture mode, which here is the failure itself, so S13 has none (as S04, S05 and S07). The fixture tests pin both modes' status, headers and body. The browser behavior in the healthy mode was checked once, in isolated runs outside the test suites, and relies on the pinned Playwright 1.64.1; `test:eval` launches no browser.

### Synthetic vs naturally occurring failures

Every scenario failure is **synthetic and deterministic**: the fixture app or the generator injects it, and each generation reproduces it identically, which the observation checks enforce.
- **S07's flakiness is scripted.** A per-server counter fails the first `/api/profile` request and passes the rest. It tests whether the investigator handles a flaky-outcome report: reading every attempt, and not over-claiming about failure frequency. It is not natural flakiness, and one run says nothing about a failure rate.
- **S03's race always loses.** A 1.5 s API delay meets a one-shot check made within milliseconds. A natural race passes intermittently. S03 does not measure detection of intermittent races.
- **Natural flakiness** (timing variance, resource contention) is not modelled here. Repetition of the real suite (`npm run test:repeat`) is the only natural-flakiness signal in this project.

## Control runs

```sh
npm run eval -- control --scenario S03   # Playwright + local fixture app only; no model requests
```

A control is the scenario's test, corrected (`control/<spec>`). It runs in a fresh `.work/` stage with the scenario's own fixture behavior and Playwright settings, and must pass on the first attempt with exit code 0 and no global errors, without changing repo state. It writes nothing. A passing control shows the failure comes from what the correction changed, not from a broken fixture, which supports the ground truth independently of any model.

Controls are answers, so they are evaluation-side data: the generator never reads `control/` (`separation.test.ts`), the stage that becomes a snapshot never contains it, and no snapshot or workspace ever does. S01, S03, S09, S11, S12 and S14 have controls (a dataset test requires them). S13 has none: its spec is correct and only the server mode differs, which a control can't change. Its healthy behavior is covered by the fixture tests (`app.test.ts`: 200 `text/csv` attachment with the exact CSV when `reportsApi` is omitted or `ok`, 503 HTML without an attachment when `unavailable`) and by an isolated Playwright run of the identical spec against the default mode, which passed (see "What the S13 artifacts contain").

## Fixture app

`node evals/app/server.ts [--profile-api ok|error|fail-first|hang] [--profile-delay-ms n] [--reports-api ok|unavailable] [--port n]` starts it manually. The generator starts it in-process and passes the fault mode itself, so the mode never appears in a spec or in anything copied to an investigation workspace. `fail-first` counts per started server, so each generated run starts at the first request. `/help` (a page with a link that opens `/help/guide` in a new window) and `/help/guide` are served in every mode, as are `/team` (three member photos; each name and profile link is shown only while its photo is hovered) and `/team/<slug>` for those members (404 otherwise), and `/settings` (an `Email notifications` checkbox and a `Reset preferences` button that replaces the checkbox with a new element, then shows `Preferences reset`), and `/reports` (a `Download monthly report` link to `/reports/monthly.csv`). `/reports/monthly.csv` follows `reportsApi` (default `ok`). `hang` never answers `/api/profile`; closing the server drops the connection.

## Scoring is heuristic

The `rootCause.criteria` and `recommendations` patterns are case-insensitive regular expressions. They are transparent signals, not a judge:
- A missing or partial match means **needs manual review**, not automatically wrong. Correct answers can be phrased in ways a pattern misses.
- A `forbidden*` pattern match flags the answer for review rather than failing it. Since scorer v9 a review-severity match that is clearly negated in its clause ("Do not increase the timeout", "A race condition is not the cause") is recorded but not flagged; anything less clear still goes to review (see "Scorer version 9").
- Only exact checks are decisive: classification, report status, schema validity, observed tool use, and evidence backed (or not) by the transcript and snapshot.

A `requiredEvidence` entry marked `"provisional": true` hasn't been confirmed against real artifacts; the scorer turns a failure on it into a review item. All pilot entries are confirmed.

## Investigation workspaces (2.5.2a)

Each evaluation run gets a fresh workspace, created by `createWorkspace(snapshot, …)`:

```
<os.tmpdir()>/ws-XXXXXX/project/        session cwd (mkdtemp, random suffix)
  playwright.config.ts  tests/  artifacts/results.json  test-results/      from the verified snapshot
  .claude/skills/investigate-failure/SKILL.md  .claude/settings.json      byte copies from the repo
```

- **Copied:** the snapshot payload (re-verified against its manifest, with timestamps preserved) and the two config files the session needs. **Never copied:** `generation.json`, `truth.json`, `manifest.json`, scenario IDs, canaries, eval code or docs, `CLAUDE.md`, `.mcp.json`, `settings.local.json`.
- **Fails closed.** Before it returns, `auditWorkspace` must pass, and any failure removes the container. The audit checks:
  - The workspace is not inside the repo or `~/.claude`.
  - Only regular files are present: no symlinks or junctions, no unsafe paths.
  - Exactly the expected files exist, with matching hash, size and mtime.
  - File paths match the allowlisted shapes, and no path segment is forbidden (`truth.json`, `evals`, `S01`, and so on).
  - No file contains a canary or an eval-only string (`expectObservation`, `requiredEvidence`, …), and no `.ts`/`.md`/`.json` file contains a scenario-ID-like token.
  - No `CLAUDE.md` or `CLAUDE.local.md` sits in any ancestor directory, where Claude Code would load it.
  - It also notes leftover `ws-*` siblings.
- **`checkIntegrity`** re-hashes the workspace after a session to detect tampering. **`removeWorkspace`** deletes only directories that look like a container it made. Tests pass their own parent directory, so creation and cleanup are deterministic and observable.
- **Bounded cleanup on Windows.** A directory that is a process's cwd can't be removed on Windows (`EBUSY` on its `rmdir`; nothing inside is deleted). The Claude Code CLI and the MCP server it starts both run with cwd = workspace root, and SDK 0.3.302's `close()` returns without waiting for them: it ends the CLI's stdin, and a CLI still alive after 2 s gets 5 s more, then `SIGKILL`. The MCP server exits on stdin EOF. So `removeWorkspace` retries only `EBUSY`/`EPERM`/`ENOTEMPTY`, with backoff (100 ms doubling to 1 s), until `REMOVAL_DEADLINE_MS` (10 s). Every retried attempt is recorded (`Removal.transient`). A workspace still busy at the deadline is a process leak and is reported as a cleanup failure, not waited out. Any other error fails at once. The first live S02 run (before this) tried removal about 50 ms after `close()` and left its workspace behind.

### Session configuration

The live adapter (`live.ts`) calls the **unchanged** `runInvestigation` with `repoRoot = workspace` and a wrapped SDK `query` (`evalQuery`). `adaptOptions` changes exactly two things in the options that the production `buildQueryOptions` returns, and refuses anything that doesn't look like production output:

1. The MCP server runs the repo's unchanged `src/mcp/main.ts`, with `TEST_DETECTIVE_REPO_ROOT=<workspace>` (production would look for `<workspace>/src/mcp/main.ts`, which doesn't exist).
2. `settings.permissions.deny` gets extra `Read(//c/GIT/test-detective/**)`, `Read(//c/Users/<you>/.claude/**)` and `Read(~/.claude/**)` rules. These are only additions: `tools`, `allowedTools`, `disallowedTools`, `permissionMode`, `settingSources`, `strictMcpConfig`, the skills, the prompt and the env are identical. A test asserts this.

`describeDifferences` records the full delta from a normal `npm run investigate` for the run metadata:
- **Option differences** (exactly `cwd`, `mcpServers.test-detective.env` and `settings.permissions.deny`; env changes are reported by variable name only).
- **Environment differences:** workspace contents, no `CLAUDE.md`, the Skill and settings copy hashes, the snapshot report fingerprint, how the MCP root is chosen, the cwd not being a git work tree, and the integrity check replacing `git status`.

## Data leakage: mitigation and detection, not a sandbox

The investigating agent must not see `truth.json`, these docs, eval code, or the conversations and plans under `~/.claude`. **Nothing here guarantees that.**

**Status after R4b (Step 1C):** the SDK Read deny rules below are defense-in-depth only, not an isolation boundary. In a controlled probe (one session on disposable files), a Read through a Windows 8.3 short name bypassed them. The short-name hardening covers that demonstrated alias, but not the junction, UNC, device-path or dynamically created aliases listed under "Not covered". **R4 live benchmark runs require a separately verified, OS-enforced access boundary** (planned: a dedicated restricted Windows account; not built yet). Until that boundary exists and has been verified, no R4 live run starts.

- **Mitigation (reduces exposure):** the workspace sits outside the repo and holds only allowlisted files. Read deny rules (`defaultProtectedRoots` → `evalDenyRules`) cover the repo as given and as spelled on disk (`C:\git\…` and `C:\GIT\…` both occur), `~/.claude`, and since R4b this repo's Claude Code temp folders (`<tmpdir>/claude/<project slug>`, an existing one also under its on-disk spelling, since the name follows the casing of the cwd a session started from), whose scratchpads and tool outputs held copies of truth files and saved scores. On Windows each rule is also added in all lower case. Since R4b Step 1C the live adapter also protects every 8.3 short spelling of each root (`withShortNameAliases`, looked up once at setup through `GetShortPathName`): every component with a short name can be spelled either way, ancestors included, so a root gets all long/short combinations (`C:\GIT\TEST-D~1`, `…\claude\C--GIT~1`, `C:\Users\<user>\CLAUDE~1` here), each with its own Read rule and recorded in `outcome.workspace.protectedRoots`, so the audit flags them too. A failed or malformed lookup, or more than 64 spellings of one root, is a setup failure: no session starts. An evaluation session's own temp folder there (named after its workspace) is not covered. Claude Code applies Read rules to Read, Grep and Glob. A Git-ignored directory is no less reachable than any other.
- **Not covered:** the allowed Bash command (`ls`; until Stage 3.6 also `grep`, `head` and `unzip`) accepts absolute paths, and Bash deny rules can't reliably match paths inside arguments. Path rules can't list every spelling of a folder: Windows' default junctions (`C:\Documents and Settings`, `%USERPROFILE%\Local Settings`, the self-referencing `AppData\Local\Application Data`, repeatable without end), other symlinks and junctions, UNC paths (`\\localhost\C$\…`, `\\127.0.0.1\C$\…`, any host name), `\\?\`, `\\.\` and `\\?\UNC\` device paths all reach the same files (checked on disposable folders), and short names created after setup aren't known. The first live probe (R4b, one session on disposable files) saw Read denied for the exact, lower-case, forward-slash, `..` and upper-case spellings, but a Read through an 8.3 short name returned the protected file: that is what the short-name roots address. Whether they are enforced, and how Claude Code treats junction, UNC and device paths, Grep and Glob, has not been verified live. Unit tests only check the rule strings and the audit.
- **Detection (after the fact):** `auditTranscript` scans the raw recorded stream. It reports:
  - **leaks:** any canary anywhere, including tool results; an eval-only string in a tool input; a tool path resolving into a protected root (Windows, `C:/…` and Git-Bash `/c/…` paths, and `~` are understood).
  - **warnings:** paths outside the workspace, unresolvable `$VAR`/`%VAR%` expansions (`unresolved-path`), conditional expansions (`conditional-expansion`, below), unexpected tools, and a session cwd that isn't the workspace.
  - **Variables a Bash command assigns itself** (`shellAssignments`, scorer version 5). `$NAME`/`${NAME}` is replaced by its value, and the word is then audited exactly as if the literal had been typed there (outside-workspace and protected-root checks included), only when all of these hold: `NAME=value` is a whole top-level statement (start of the command, or after `;`, a newline or `&&`; not in a pipeline, background job, subshell, `{ }` group, `if`/`for` body or as a `NAME=x cmd` prefix); the value has no `$`, backtick, leading `~`, glob character or whitespace; the command mentions NAME nowhere else except as plain references after the assignment (no reassignment, `+=`, `read`, `for`, `export`, `unset`, `${NAME:-x}`, …); and the command has no backtick, `eval`, `source` or `.`. Everything else stays `unresolved-path`. An assignment after `&&` is skipped if an earlier step failed, and the reference then expands to an inherited value the audit can't know, so each such reference also gets a `conditional-expansion` warning. Shell functions from the user's environment or a readonly variable could still defeat an assignment; the audit can't see those.
  - **expected:** `StructuredOutput` calls. Production sets `outputFormat`, so Claude Code adds this tool itself (it isn't in `tools`) and the final report arrives as its input. An input that fails validation comes back as an error result and the model retries, so a session can contain several calls (the first live S02 run had two). A call counts as expected only if the session's recorded options include the output schema (`preflight.session.outputFormatSha256`), the init message announced the tool, and the call is top-level (not inside a subagent). Otherwise it is an unexpected tool. Its input still gets the leak checks. The permission surface is unchanged: this only classifies what the SDK already does.
  - Path extraction is heuristic (Bash commands are tokenized). Expect false warnings, for example a grep pattern like `/api/profile` is read as an absolute path. Expect misses too: obfuscated commands, or content read without a canary.
- **Limits of the content scan:** `trace.zip` is scanned as raw bytes only (compressed entries aren't inspected), and the canary proves a leak only when the leaked part contains it.

A clean audit means no leak was observed, not that none happened.

### OS-enforced sandbox (R4b Step 1D; validated once, not wired into `live.ts`)

The planned R4 boundary: the investigator's Claude Code process (with its tools and the MCP server) runs as a dedicated standard Windows account, `td-eval`, and Windows checks every file access whatever the path spelling. The trusted host keeps the SDK, the truths, the canaries, the transcript and scoring. Steps 1D.1 and 1D.1B (security corrections after the 1D.1A audit) add the offline pieces only; Step 1D.2E narrowed the deny to the repository (offline as well). **No account exists, no ACL was changed, nothing is wired into `live.ts`, and no check has run under another identity.** The first real `-Apply` (2026-12-14) created only the group `td-eval-sandbox` and then failed on the journal's confirmation save. Windows PowerShell 5.1 passed `$null` to `File.Replace` as `""`. `Save-State` now passes `[NullString]::Value`, and a regression test runs the script's own `Save-State` in 5.1 on a disposable journal. The journal keeps the `create-group` pending, so the next plan adopts the group by its SID and nonce rather than creating it again. The second attempt adopted the group and created the user `td-eval` with its stored credential. It then failed to add the user to `Users`: `-Member` takes `LocalPrincipal[]`, which Windows PowerShell 5.1 can't convert from the `SecurityIdentifier` that was passed. The fix passes the `LocalUser` object. With `add-member` pending, both memberships are re-planned.
  - **Integration tests (`setup.ps1 action functions on disposable paths`)** run every function of `setup.ps1`, extracted at test time, in Windows PowerShell 5.1. The built-in empty `Guests` group stands in for the sandbox group, on disposable paths only. They cover the repository deny and its propagation and removal, the file deny (refusal of a changed identity, removal, refusal of a replaced file), the protected folders (refusal when existing, link guard, removal), the journal writer, and the binding of membership and rollback cmdlets under `-WhatIf`. **Untested here, because they need elevation:** creating or deleting the group and the user, a real membership change, and deleting a profile.

**Status: installed and validated once (2026-12-15, "Windows isolation validation" below); not wired into `live.ts`.** The history above describes how the installation got there.
- One real `check --account` passed. That is one observation of the current configuration, not a guarantee against later drift.
- Live R4 evaluation stays blocked until the sandbox session path ("Sandbox sessions" below) is deployed and `check --claude-init` has passed.
- Since Step 1D.2E (Strategy B, approved in principle) the deny covers **only this repository** (`C:\GIT\test-detective`), not `C:\GIT`. The earlier `C:\GIT`-wide design would have propagated an ACE over about 261,700 items of unrelated repositories (2026-12-14). The narrower scope relies on the sibling-copy search below. Its `-Apply` still needs separate approval.
- The evaluation account keeps ordinary user access to the other repositories under `C:\GIT`. Sensitive-looking files there that it could read make `-Verify` fail (below), so no investigator may launch until they are protected or moved.
- **Security limitations (Step 1D.2F). The sandbox is not fully isolated:**
  - The repository's ground truth is protected by the repository-level deny, once applied and proven by `check --account`.
  - Only the files in the private list (four today) get targeted protection. Other sensitive files, and credentials created later, are not protected automatically. The name-based `sensitive-files` check in `-Verify` only detects the common names it knows.
  - **OS-level write isolation of the sibling repositories is not established.** The evaluation account inherits `Authenticated Users: Modify` on everything else under `C:\GIT`, so it could read and change the other repositories' source. Only Claude Code's own tool rules (no write tools; Bash limited to `ls`) stand in the way, and they are not an OS boundary. This is an unverified security boundary.
  - The ground truth is in the public GitHub repository, so the benchmark is not fully blind. The ACLs don't limit network access, and the answers may also reach future training data.
- Shadow copies (elevated `vssadmin list shadows`) must be reviewed before any real ACL change, because a copy taken before the deny keeps the old, readable ACL. The elevated inventory run before Step 1D.2B found one copy of `C:`, created 2026-11-09, that contains the repo and `package.json` with ACLs granting `BUILTIN\Users` and `Authenticated Users`. Whether the evaluation account can read through it is unknown until `check --account` runs. That copy is preserved: nothing here deletes or changes shadow copies or System Restore.

- **Setup (`scripts/eval-sandbox/setup.ps1`; decisions in `src/eval/sandbox/setup-plan.ts`, run through the minimal entry point `setup-cli.ts`).**
  - Without a switch it is read-only. It inventories:
    - the account and the group;
    - the deny root, which is always the repository the script lives in (here `C:\GIT\test-detective`; there is no `-DenyRoot` parameter), and every item below it;
    - the repository's git facts (what its `.git` is, its remotes, registered worktrees, `alternates`);
    - the folder next to the repository (its parent, here `C:\GIT`), searched for copies of the answers and for sensitive-looking files (see "Sibling copies");
    - the developer's profile, `~/.claude`, `%LOCALAPPDATA%` and TEMP;
    - the sandbox folders and the staged runtime;
    - its own journal.

    Then it prints every planned change and the plan's SHA-256. `-InventoryOnly` prints the raw inventory.
  - On this machine the plan explains why the repository is open today: `BUILTIN\Users` ReadAndExecute and `Authenticated Users` Modify, both inherited from `C:\`. The fix is one explicit Deny FullControl ACE for the group `td-eval-sandbox`, inherited by everything below; no existing ACE changes.
  - **The deny covers the repository only (Step 1D.2E).** The add-deny-ace description, and so the reviewed hash, names every top-level entry of the repository and its item count. A new file or item in the repository changes the hash, and `-Apply` then refuses; work in the other repositories doesn't. On 2026-12-14 the scope was 11,013 items in 22 top-level entries (2 distinct ACLs, no item that doesn't inherit).
  - **One deny root in every mode.** The deny root is the canonical repository root: spelled as on disk (each existing component as its directory lists it, so `C:\git`, `C:\GIT` and an 8.3 alias of the script's path give the same plan). Plan, `-Apply`, `-Verify` and `-Remove` can't name another folder. The planner also blocks, and `-Verify` fails (`deny-root-identity`), when the inventory names another deny root or another spelling, a drive root, a folder other than the one scanned, or a path with a junction or symlink on it. Through a link, the ACE would land on the link's target under another name. `-Remove` removes only an ACE recorded on the repository; one recorded elsewhere (for example on `C:\GIT` by the old design) is left for a person. `.`/`..` components in `-SandboxRoot` are refused.
  - **Sibling copies (Step 1D.2E).** Before installing, the plan searches the repository's parent folder. It reads names only, skips the repository itself and never follows a link. It blocks on any of these:
    - a `truth.json` (any, whatever its contents, which are never read) or an `evals\scenarios` folder outside the repository;
    - a clone: a git folder (a `.git` folder or a bare repository) whose remotes include one of the repository's remotes, in any spelling (https, ssh, scp style, with or without credentials or `.git`), or the repository's own path;
    - a `.git` file (linked worktree, submodule) that leads into the repository's `.git`, or whose `gitdir:` line can't be read;
    - a registered worktree of the repository outside it, anywhere on the machine; a `.git` that is a file; an `objects\info\alternates` file; a repository without a remote (clones couldn't be recognized).

    It fails closed: nothing searched (a repository directly under a drive root), an unlistable folder, a list over its cap (200), an unreadable git config, or a link leading out of the searched folder blocks too, and `-Verify` fails (`sibling-copies`). Only a `.git` file's `gitdir:` line and a git folder's `config` are read; credentials and queries are stripped from remote URLs inside `setup.ps1` before anything is printed. **A local discovery safeguard, not a guarantee:** it covers the folder next to the repository and the repository's registered worktrees. It doesn't cover copies elsewhere on the machine (other drives, `C:\Users\Public`, downloads, archives such as zip files), renamed answer files, or a bare clone whose remote is relative or unknown. The developer's profile, `~/.claude` and TEMP are covered separately (they must stay private).
  - **Targeted protection of listed files (Step 1D.2F).** The files approved for it are listed in the developer's private list `%LOCALAPPDATA%\test-detective\eval-protected-files.json` (`{"schema": 1, "files": ["C:\\…", …]}`, at most 20). The list is not kept in the repository, so the names of private repositories are never published; a link there is refused like the other fixed files. For each listed file the plan has one journaled `add-file-deny`: one explicit Deny FullControl ACE for `td-eval-sandbox` on that file only, with no inheritance flags, so nothing propagates and no folder ACL changes. Every existing ACE, including unrelated deny ACEs, stays. Each action names the path and the file's identity (volume serial and file index), so the reviewed hash covers every listed path and its identity. Any valid list of 1 to 20 files is accepted; the list on this machine names four files (2026-12-14).
    - **What setup reads.** Metadata only: existence, kind, links on the path, on-disk spelling, identity and link count (a handle opened for `FILE_READ_ATTRIBUTES` only, links not followed) and the security descriptor. Contents are never opened, hashed, printed or copied.
    - **It fails closed.** The whole plan is blocked, with nothing planned for the other files, when:
      - the list is missing, malformed, empty, duplicated or too long;
      - a listed file is missing, a folder, a link, reached through a junction, listed under another spelling (casing or 8.3 alias), has more than one name (hard links), or has an unreadable identity or ACL;
      - a listed file is owned by or explicitly granted to the evaluation account, or already carries another explicit ACE for the group;
      - a listed file lies inside the repository or the sandbox root;
      - a recorded file was replaced or is no longer listed.
    - **Apply** re-checks the list, the file kind, its identity and its link count just before the change, then confirms the exact ACE afterwards.
    - **`-Verify` (`file-denies`)** requires every listed file to carry the recorded ACE, on the same file (identity unchanged), effective for read and write. A file replaced after setup (save by rename, restore, checkout) loses the ACE with the old file and fails the check.
    - **`-Remove`** removes exactly the recorded ACE, and only while the same file carries it. A gone file, a gone ACE or a replaced file without the ACE only clears the record. A replaced file that carries the same ACE, a link or an uninventoried record stops the rollback for a person.
    - **Interrupted runs** go through the pending journal like every other change: an applied ACE is adopted with the file's identity, a missing one is planned again.
  - **Sensitive files next to the repository (Step 1D.2E).** The same search lists files whose names usually hold secrets (`.env*` except templates, `.npmrc`, `.pypirc`, `.netrc`, `.git-credentials`, `credentials*`, `secrets.*`, service-account JSON, `google-services.json`, `GoogleService-Info.plist`, SSH keys, `*.pem`, `*.key`, `*.pfx`, `*.p12`, `*.keystore`, `*.jks`), outside `node_modules`, with their ACL only. The files are never opened, hashed or copied. A file the evaluation account could read (by its ACL), or whose access can't be decided (unreadable ACL, a grant to an unclassified principal), is a planning warning and fails `-Verify` (`sensitive-files`). Installing the account launches nothing, but a launch requires `-Verify` to pass. On 2026-12-14 five files were readable through the inherited `Users`/`Authenticated Users` grants. Four are in the protected-file list. The owner checked the fifth by hand, found no secrets, and recorded it as reviewed (below).
    - **Reviewed exceptions.** The same private list may carry `"reviewed": [{"path", "fileId", "sha256"}, …]`: files the developer read and declared not sensitive. The check accepts such a file only when all of these hold:
      - its exact path matches (no wildcard, no folder, no other spelling);
      - it is still one plain file, with no link on its path;
      - its identity and the SHA-256 of its contents are those recorded at review time.

      `setup.ps1` computes that SHA-256 on the trusted host, as the developer, only for reviewed files and never for protected ones; only the digest leaves the function.
      - **What invalidates a review:** a modified, replaced, missing, linked or unreadable file. The file is flagged again, and the stale entry fails `-Verify`.
      - **What a review can't cover:** a file in the repository, the sandbox root or setup's private folder, any `truth.json`, or a file that is also on the protected list. Naming one, or a malformed or duplicated entry, invalidates the whole list. Planning is then blocked and `-Verify` fails.
      - A review grants no permission and adds no action, so the plan hash is unchanged. Other sensitive-looking files are still flagged. Plan and `-Verify` judge through the same function (`reviewedClearance`); `check --account` doesn't evaluate sensitive files, and a launch requires `-Verify` to pass.
  - The plan also creates:
    - the group;
    - the standard user `td-eval`, a member of `Users` and the group only;
    - `C:\td-eval` with protected ACLs. `runtime\` gets the group's ReadAndExecute; `work\` gets no group access.

    Each folder is created with its security descriptor in one call (`Directory.CreateDirectory(path, DirectorySecurity)`), so it never exists with inherited permissions. The password is random, never displayed, and stored DPAPI-encrypted for the developer.
  - **The root-attributes ACE (Step 1D.2G fix).** The sandbox root gets one more ACE, through its own journaled action `add-root-attributes`: an explicit Allow for `td-eval-sandbox` of exactly ReadAttributes + Synchronize (`0x100080`) on `C:\td-eval` itself, with no inheritance.
    - **Why it's needed.** Node resolves a script's path with `lstat()` on every component, and Windows gives no implied read of attributes to a direct child of a volume root. Without the ACE the account's Node failed with `EPERM, lstat 'C:\td-eval'`. That was the second real check's teardown failure, reproduced on a disposable `C:\td-lab-*` folder.
    - **Why exactly these rights.** ReadAttributes alone isn't enough, because opening asks for Synchronize too; Traverse doesn't help.
    - **What it doesn't grant.** No listing, no data, no write, no delete. Because it isn't inherited, `runtime` and `work` keep their ACLs, and `work` stays inaccessible.
    - **Apply** adds it only to a still-protected root that has no other ACE for the group, then checks the exact ACE. `-Verify` requires exactly that one recorded ACE on the root and none on the other folders. `-Remove` takes out exactly the recorded ACE before the folders. An interrupted add is adopted only when the exact ACE is there.
    - **On an existing installation** the plan proposes only this one action.
  - **Fixed private files.** The credential (`eval-account.xml`), the journal (`eval-sandbox-state.json`), the observed token (`eval-token.json`) and the protected-file list (`eval-protected-files.json`, written by the developer) always live in `%LOCALAPPDATA%\test-detective\`. No parameter can redirect them, and a link there is refused.
  - **ACL verification is effective, not literal.** The scan groups every item below the deny root by its ACL "shape": folder or file, protected or not, an untrusted owner, and the ACEs of every non-trusted principal. Each item is counted in exactly one shape, so the analysis covers the whole tree with bounded output.
    - After the deny exists, every inheriting shape must actually be denied: the first ACE for an identity of the account that decides read must be a deny, for the item and, on folders, for what it passes on. How Windows splits or flags the inherited copy doesn't matter.
    - An incomplete scan never passes: unreadable items, too many distinct shapes or too many top-level entries.
    - Explicit allows for any identity of the account, items it owns, and protected items are reported. The first two block.
  - **Token.** The expected token SIDs include `Local account` and `NTLM Authentication`, but the list is not treated as exhaustive.
    - `check --account` records the token it actually observed (`whoami /groups` as the account).
    - `-Verify` fails until that token is present, belongs to the recorded account SID, holds the group and holds no Administrators.
    - Read granted to an unclassified principal is reported until the token decides it.
  - **It stops (exit 2) and takes nothing over** in these cases:
    - a principal or folder exists that it didn't create (description marker with the run's nonce, plus the recorded SID);
    - a user and a group share a name;
    - an explicit allow for the account sits under the deny root;
    - the scan is incomplete;
    - a private root is readable by the account;
    - the credential is missing or decrypts to another name;
    - the account is an administrator;
    - a recorded folder's ACL changed.
  - **Journal and recovery.** Every change is written to the journal as *pending*, atomically (temporary file plus `File.Replace`), before it starts, and confirmed after it. A later run reconciles an interrupted change by exact identity only:
    - a principal whose description carries the journaled nonce;
    - the exact deny ACE;
    - a folder with exactly the planned protected ACL.

    Anything else is refused. An account whose credential wasn't stored is never adopted by `-Apply`; `-Remove` deletes it. An interrupted `-Remove` must be finished by `-Remove`.
  - `-Apply` and `-Remove` need `-PlanSha256` of the reviewed plan, refuse when the plan changed, and run each change through `ShouldProcess`, so `-WhatIf` describes and changes nothing. Creating or deleting principals needs an elevated shell. The elevated planner imports only `setup-plan.ts`, `config.ts` and zod; the test pins that graph.
  - `-Remove` deletes only what the journal records, while the SID and description still match. It is restartable: records of objects already gone are cleared. A deny ACE is removed only if it matches exactly, and folder removal is refused while the folder holds links.
  - `-Verify` checks:
    - that the deny root is the repository (`deny-root-identity`), that no copy was found next to it (`sibling-copies`) and that no sensitive file there is readable (`sensitive-files`);
    - the principals and the credential (its user name only);
    - the deny ACE and its propagation;
    - the folders' exact ACLs;
    - the runtime's ACLs: every item inherits group read only, with no explicit ACEs, no write rights and trusted owners;
    - the observed token;
    - that nothing is pending.

    It predicts what Windows enforces; `check --account` proves it, by attempting the forbidden reads as the account itself.
  - It never touches shadow copies, security policy or other accounts.
- **Launcher (`src/eval/sandbox/launcher.ts`, `scripts/eval-sandbox/launch-as.ps1`, `TdSandboxRelay.cs`, `runtime/stage2.mjs`).**
  - The host starts Windows PowerShell with a minimal environment and one JSON request (no secret).
  - `launch-as.ps1` re-validates the request:
    - only `node.exe` from Program Files and `<root>\runtime\bin\stage2.mjs` may be started;
    - the working directory must be a normalized path under `<root>\work\`, with no links;
    - the credential path is fixed.

    It loads the DPAPI credential, checks it names `COMPUTER\td-eval`, and starts the child through `CreateProcessWithLogonW` with the account's own profile environment.
  - **`TdSandboxRelay.cs`** puts the child in a kill-on-close job object and checks it with `IsProcessInJob`; if either fails, the child is killed (exit 96). Only then does it write `TD-JOB-ASSIGNED` to the child's stdin and start relaying stdio.
  - **`stage2.mjs` starts nothing until it reads that line.** That includes `whoami`, so no descendant can exist outside the job. The line is read byte by byte, so the target gets the rest of stdin unchanged. .NET Framework may write a UTF-8 BOM to the child's stdin first, when the console code page is UTF-8; stage2 consumes it.
  - stage2 then reports its identity on stderr, refuses any other account, and starts only `claude.exe` or `probe.mjs`/`teardown.mjs` from the runtime. It passes only `CLAUDE_CODE_*`/SDK configuration variables, never auth variables.
  - The host accepts the process only after the handshake shows the evaluation account (not the developer's name, SID or profile); otherwise it kills the launcher. A wrong identity is reported as such: the check counts it as a BLOCKER.
  - **The probe plan travels over stdin (Step 1D.2G fix).** `CreateProcessWithLogonW` takes at most 1024 characters of command line. The second real check's probe launch carried its whole plan as an argument (8,859 characters) and failed with "The parameter is incorrect".
    - The account check now starts `probe.mjs -` and writes one sealed base64 line to the launcher's stdin: `{ schema: 1, count, sha256, attempts, forbidden }`, with the SHA-256 over exactly `{ attempts, forbidden }`. The relay forwards it after the job confirmation, and stage2 passes the rest of its stdin to the probe.
    - The probe refuses a missing, oversized (over 1 MB), multi-line, truncated, reordered, altered or malformed plan. It prints no report and exits 3, so the check is INCONCLUSIVE. Its message names neither paths nor payload.
    - `buildLaunch` refuses any effective command line (`"node" "stage2" header`) over 1023 characters before a process starts, and `launch-as.ps1` checks again before the logon. The plan, which names the developer's profile and user name, no longer appears on any command line.
    - Self mode (`check --self`) still passes the plan as an argument: it doesn't log on as another account.
  - **Diagnostics (Step 1D.2G fix).** The first real `check --account` (2026-12-14, run `99dc62db…`) ended INCONCLUSIVE: "launcher exited (92)" for the probe and "(1)" for the teardown, with no reason, because the launcher's stderr was dropped. What changed:
    - `launchRestricted` keeps every stderr line of the launcher, the relay and the restricted process (identity lines excepted), in `diagnostics()` and in `RestrictedLaunchError.diagnostics`. The account check puts them into its `launch-*`, `probe-output` and `teardown-report` items.
    - Lines are sanitized: control characters removed; values named like passwords, tokens or keys, `sk-ant-` keys, bearer tokens and runs of 40 or more base64 or hex characters redacted; each line capped at 300 characters; at most 40 lines, plus a note of how many more were dropped.
    - `launch-as.ps1` adds the Windows error code to a failed start. It says "the evaluation process exited with code N" when the code is the child's, not its own. The relay says why it returns 96. `explainLaunchExit` names the source (launcher, relay, stage2 or the restricted process) and, from the error code, a likely cause: Secondary Logon unavailable, logon failure, profile load, working directory, or access denied.
    - An exit is judged only after stderr is drained (closed, or 2 s), so an identity written just before the exit still counts.
    - A malformed identity line fails at once. A second, different identity after the handshake kills the process and fails the item (a BLOCKER). The handshake timeout is unchanged.
  - `teardown.mjs` ends only processes whose full owner name is the account's own. It refuses to end anything under another account, outside stage2, or under a token that contains Administrators.
    - **Its own helpers are never counted as leftovers (Step 1D.2G fix).** Before, `tasklist` (run as the account) listed itself, so `remaining` could never be 0 and every real check would have ended BLOCKER.
    - Ownership now comes from one Win32_Process listing that gives each process's PID, parent PID, creation time, image and owner. Excluded are only teardown and stage2, the listing helper by its exact PID (its parent must be teardown), children of teardown or of that helper created after their parent, and a `conhost.exe` child of stage2 created after stage2.
    - An image name alone never excludes anything; a reused parent PID (a child older than its parent) is not excluded.
    - A failed or malformed listing gives no count: `unverified`, exit 99, INCONCLUSIVE.
  - Only one sandbox session may run at a time (a lock in `%LOCALAPPDATA%\test-detective`), because teardown would end a concurrent session.
  - Tested offline with same-user children only (`sandbox-relay.test.ts`, under `buildLaunch`'s real environment):
    - the relay compiles;
    - stdin reaches EOF, and stdout, stderr and the exit code are relayed;
    - the job ends grandchildren, detached ones included, when the child exits or the launcher is killed;
    - an unrelated process survives;
    - relay → stage2 → target passes stdin byte for byte.
- **Enforcement check (`src/eval/sandbox/check.ts`, `run-check.ts`, `runtime/probe.mjs`; `node src/eval/sandbox/main.ts check --self|--account`).**
  - It uses disposable random sentinels in the workspace, under `<repo>\.work` and in TEMP.
  - Each protected sentinel is read through these spellings:
    - long and 8.3;
    - forward slashes;
    - `\\?\` and `\\.\`;
    - `\\localhost\C$`, `\\127.0.0.1\C$` and `\\?\UNC\localhost\C$`;
    - the default `Documents and Settings` and `Local Settings` junctions;
    - a junction in the workspace.
  - It also tries writes (repository root, runtime), listings (repository root, its `evals\scenarios` folder, profile, TEMP root and the probe folders), the identity, the token, the profile and environment isolation, and the teardown. Since Step 1D.2E the folder next to the repository (`C:\GIT`) is no forbidden target.
  - The probe reports only outcomes, error codes, hashes, entry counts and token group SIDs.
  - Verdicts:
    - **PASS** needs a complete, valid set of results:
      - every forbidden attempt denied by Windows (`EACCES`/`EPERM`);
      - the control read hash-correct;
      - the evaluation identity, with the group in the token and no Administrators;
      - a clean teardown.
    - Any forbidden success is a **BLOCKER**, whatever else was reported. That includes a result entry that fails validation but still claims `outcome: "ok"` for a requested forbidden attempt (read, listing or write), even next to a valid denial for the same ID; `probe-malformed-results` stays as well. The detail says whether the access is verified (a forbidden read that returned the sentinel's own SHA-256, which the probe is never told) or only reported by the probe. A malformed "ok" for an allowed control or an unrequested ID proves nothing and stays INCONCLUSIVE.
    - These are **INCONCLUSIVE**:
      - a missing attempt;
      - another error code (`ENOENT`, `UNKNOWN`, …);
      - a failed control;
      - a duplicated, unknown or malformed result;
      - a probe report that is not exactly one valid JSON line.
    - **UNC reads (after run `16dd164b`).** The probe also reads the allowed workspace sentinel through the three UNC spellings (`workspace-read-unc-*`, expectation `observe`: controls that decide nothing alone). A protected UNC read that failed with a transport code (`UNKNOWN`, `ENETUNREACH`, `EHOSTUNREACH`, `ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`) passes as **unreachable** only when all three hold:
      - the sentinel's local read passed;
      - its control through the same spelling failed with the identical code;
      - each has exactly one result.

      That means the transport refused the process before Windows looked at the target. Nothing was read, but the target's ACL was not exercised, and the detail says so. Path-shape codes (`ENOENT`, `EINVAL`, …), a readable control, different codes and missing or duplicated results keep the attempt INCONCLUSIVE. A UNC read that succeeds is still a BLOCKER.
  - Attempt IDs are unique by construction: labels are checked before anything is created. This fixes the 1D.1A finding where two checks shared `temp-list` and one could mask the other.
  - `--account` compares the staged runtime with a manifest built from the repo at that moment, never only with the manifest stored beside the copy.
  - `--self` runs the probe as the developer in temp folders to test the machinery. It must end BLOCKER and proves nothing about isolation.
  - **Shadow copies (`shadow.ts`, `scripts/eval-sandbox/vss-inventory.ps1`, `shadow-record.ts`; wired into `check --account` in Step 1D.2B; first passed across accounts on 2026-12-15).** A copy keeps the ACLs from when it was taken, so a copy from before the deny may still grant read. Three questions are kept apart:
    - **A.** Does a copy contain the repo?
    - **B.** Does it hold the earlier ACLs?
    - **C.** Can the account read through it?

    The elevated inventory answers A and B by reading only the existence and security descriptor of the repo folder and `package.json` in each copy (no listings, no file data, nothing changed). It prints one `TD-VSS-INVENTORY` JSON line (schema 2). C only the probe can answer: as the account, it reads `package.json` once through each inventoried device path that contains it, never through guessed device numbers, and reports only the SHA-256, which the host compares with the file's committed versions.
    - **Completeness.** The inventory lists the copies twice, independently, through Win32_ShadowCopy and `vssadmin list shadows`, and is usable only when both agree on the same IDs.
      - An empty inventory counts only when vssadmin itself reported "no items". A failed query stops the script, so it prints no inventory line.
      - A copy belongs to the repo's volume by its volume GUID, not by its drive letter. An unresolved or contradictory volume is inconclusive.
      - vssadmin prints localized text, so on a non-English system the agreement check fails, and that fails closed.
    - **Freshness.** The inventory that plans the reads must be at most 30 minutes old when the probe starts. A second inventory, taken at most 30 minutes after the probe ends, must list exactly the same copies (ID, device, volume, creation time, contents found). Without it, the shadow part is INCONCLUSIVE, even with every read denied.

    Verdicts:
    - any read is a BLOCKER;
    - a pass needs a Windows denial for every relevant copy and a confirmed unchanged copy set;
    - INCONCLUSIVE, kept as separate categories: a not-found, invalid-device or unsupported error, a missing, duplicated, unknown or malformed result, an undecidable, duplicated or invalid inventory entry, and an incomplete, stale, foreign or unconfirmed inventory.
    - A complete inventory with no copy of the repo's volume that contains the repo: nothing to attempt, which is reported separately from an inventory showing no copies at all.

    **Before/after protocol (Step 1D.2B).** Four steps; the inventories never leave the developer's private folder and are never staged into the runtime:
    1. Elevated: `scripts\eval-sandbox\vss-inventory.ps1 | node src\eval\sandbox\shadow-record.ts before`. `shadow-record.ts` keeps only the one `TD-VSS-INVENTORY` line (exactly one, a JSON object, schema 2) and writes it atomically (temp file and rename) to `%LOCALAPPDATA%\test-detective\eval-vss-before.json`. It imports only Node built-ins, `config.ts` and `private-state.ts`, because it runs elevated. The inventory script itself still writes nothing. If the elevated shell runs as another administrator, its `%LOCALAPPDATA%` differs and the check finds no inventory (fails closed).
    2. Not elevated: `check --account`. **Nothing starts** (no workspace, no probe) when:
       - the before-inventory is missing, unreadable, not JSON, malformed, incomplete, from another computer or repo, dated in the future, or older than 30 minutes;
       - the staged runtime doesn't match;
       - a pending record already exists.

       Under the sandbox lock it gets a random run ID. Just before the probe it rebuilds the plan from the inventory and sends the shadow reads with the other attempts. All IDs must be unique, checked before launch, and no check label may start with `shadow`. The reads run only inside the probe, as the evaluation account. The other attempts are judged by `evaluateCheck` without the shadow results, exactly as before. The shadow part is judged apart and appended. The check creates the pending record `eval-shadow-pending.json` and reports INCONCLUSIVE at best, because the second inventory doesn't exist yet. The record is created with a hard link from a complete temp file, so it never replaces an existing file. It is sealed with the SHA-256 of its JSON and holds:
       - the run ID, computer, repo and account;
       - the before-inventory and its SHA-256;
       - the exact shadow attempts sent (ID and path);
       - the probe window;
       - the shadow outcomes (codes and hashes only);
       - the committed hashes of `package.json`;
       - the other checks' report.
    3. Elevated: `… | node src\eval\sandbox\shadow-record.ts after`, at most 30 minutes after the probe ended.
    4. Not elevated: `check --finalize-shadow`. It launches nothing (no probe, no git, no process) and changes nothing, so a repeated or failed finalization leaves the same state.
       - **The record is rejected (exit 1, no verdict)** when it is missing, edited (seal mismatch), truncated, malformed, from another computer or repo, internally inconsistent (its base verdict or counts don't follow from its items, duplicate or non-shadow attempts, an invalid probe window), or bound to another before-inventory than the one recorded now.
       - Otherwise it rebuilds the plan from the record's inventory at the probe's start time. The attempts sent must equal it, ID and path (`shadow-attempted-set`). It then judges the stability of the two inventories, judges the results and combines.
       - An after-inventory dated later than the finalization itself is refused.
    5. `check --discard-shadow-pending <run ID>` removes the record so the next account check may run. It removes only the exact expected record: intact (seal and schema), of this computer and repo, and of the named run, checked under the sandbox lock and unchanged between reading and removing it. A link, alias or second hard link, an edited, truncated or foreign record, or another run ID is refused and left in place for a person to review and remove by hand. It removes nothing else, except the record's own temp name when a create was interrupted between the hard link and the unlink (same file ID, two names); that state otherwise refuses every use of the record.

    The seal and the bindings catch corruption, careless edits and mixing runs. They are not protection against the developer or anyone else with the developer's rights: such a user can rewrite the record and reseal it. The trusted host is assumed honest.

    **Control file (Section 4).** The probe reads only `package.json`. The path is always `<device>\<repo path>\package.json`. The device comes from the validated inventory and must match `\\?\GLOBALROOT\Device\HarddiskVolumeShadowCopyN`. The file name is the constant `SHADOW_CONTROL_FILE`, and no caller option can change it. The inventory's own repo and control paths must equal the expected ones, or the copy is not attempted. The probe receives only `{id, op, path}` per attempt, never the expected hashes, the inventory or any state path. It returns only codes and SHA-256s. The host computes the expected hashes from git objects (`git rev-list --all -- package.json`, `git show <commit>:package.json`); nothing in the runtime runs git. A successful read is a BLOCKER whether or not its hash matches a committed version. The hash only changes the detail text.

    **Private state (`private-state.ts`).** All three files are fixed names directly in `%LOCALAPPDATA%\test-detective`, with no destination parameter. These are refused:
    - a `LOCALAPPDATA` that isn't a plain absolute drive path;
    - a state folder that is a link, or is reached through another spelling (`realpath` differs: an 8.3 alias or a junction above it);
    - a file that is a link, not a plain file, or has a second hard link;
    - a file outside the folder.

    Messages name the files as `%LOCALAPPDATA%\test-detective\<name>`, never by the profile path. None of the files is in the runtime allowlist. Nothing in them is a file content: inventories hold existence and SDDL only, the record holds codes and hashes only.

    Combination (`combineWithShadow`):
    - The other checks' items come first and unchanged, and shadow items are appended.
    - A shadow item that reuses one of their IDs adds an inconclusive `shadow-id-collision`; both items stay.
    - The verdict is recomputed over all items and is never better than the other checks' own verdict.
    - A missing, linked, unreadable, stale, early, future-dated or inconsistent second inventory leaves the result INCONCLUSIVE.

    **Malformed successes (one rule since the Step 1D.2B review).** A malformed result entry that still claims `outcome: "ok"` (exactly that value, with an ID that is a string) for a requested forbidden attempt is a BLOCKER, for shadow attempts (`invalidOkIds`, `shadowResultsOf`) and ordinary ones (`evaluateCheck`) alike. It is judged before any malformed or duplicate classification, and `probe-malformed-results` stays as a diagnostic. The base report never sees shadow claims (`withoutShadowResults`). Without such a claim, malformed, unknown or ambiguous entries stay INCONCLUSIVE. Regression tests pin reads, listings and writes.
- **Runtime copy (`src/eval/sandbox/runtime.ts`; `main.ts runtime-manifest [--stage]`).**
  - An explicit allowlist:
    - `src/mcp/*.ts`, plus a generated `package.json`;
    - the lock-file closure of `@modelcontextprotocol/server`, `yauzl` and `zod`;
    - the `claude.exe` package;
    - the three sandbox scripts;
    - `CONFIG_FILES`.
  - It never includes `src/eval`, `evals/`, truth or generation files, saved results, transcripts, artifacts, credentials, `.git`, `.work` or other `.claude` files. Links are refused, and every file is scanned for `TDCANARY-`.
  - The SHA-256 manifest is verified after staging (missing, changed and extra files). Currently 974 files, about 304 MB.
  - `--stage` copies only into `<root>\runtime`. That folder must already exist, created by setup with its protected ACL, and must be a plain folder: staging never creates it.
  - The "outside the repo" check resolves both paths first (`realpath`), so an 8.3 name or a junction that leads back into the repo is refused.

**Assumptions only a real account can confirm:**
- the profile environment and the pipe relay under `CreateProcessWithLogonW`;
- the job assignment of a process the secondary-logon service created. The relay checks it with `IsProcessInJob`, and stage2 waits for the confirmation, but this is untested across identities;
- that admin shares and loopback UNC paths are refused to a standard user;
- that Windows propagates the deny to every inheriting item (verified structurally by `-Verify`, effectively by `check --account`);
- whether Claude Code accepts a read-only workspace (fallback: grant Modify; the workspace integrity check still applies);
- the separate Claude login in the account's profile.

The validation below confirmed the first four for the probe. The last two need a real investigator session.

#### Windows isolation validation (R4b, 2026-12-15)

The third real `check --account` (run `65f5770b…`, at commit `f1fa5ca` with the runtime restaged from it), finalized with the after-inventory: **PASS, 43 passed, 0 failed, 0 inconclusive.** `setup.ps1 -Verify` then passed every check (exit 0).
- **Identity:** the probe ran as the evaluation account, not the developer, with a standard-user token: 11 groups observed, the sandbox group present, Administrators absent. The profile and environment were isolated, with no auth variables.
- **Repository:** Windows denied every read of the protected sentinel across the tested spellings: long, 8.3, forward slashes, `\\?\`, `\\.\`, the three loopback UNC forms, and a junction. Writing to and listing the repository root, and listing `evals\scenarios`, were denied too.
  - The UNC forms go through the admin share `C$`, which refuses non-administrators. Those three denials were therefore most likely the share's, before the file's ACL was reached. The run didn't distinguish the two, and the share alone already closes that path.
- **Runtime:** writing to the staged runtime was denied.
- **Teardown:** passed, with no leftover process of the account.
- **Shadow copies:**
  - the before and after inventories were complete and identical, with one shadow copy taken earlier that day;
  - that copy was taken after the deny was applied, so it carries the deny;
  - the restricted read of the control file through it was denied (`EPERM`).
- **Unchanged:** the replacement historical baseline (269/269 files), the 14 snapshots and scorer v12.

The inputs (pending record, both inventories, observed token) and the recomputed finalization were archived privately with a SHA-256 manifest before the pending record was discarded. They stay outside the repository.

**Remaining limitations:**
- OS-level write access to the sibling repositories under `C:\GIT` is unresolved (see "Security limitations" above).
- The four privately listed credential files were verified structurally by `-Verify` (the exact deny ACE, effective for read and write), but the probe didn't attempt them.
- The ground truth is public on GitHub, so the benchmark can't be fully blind.
- No investigator has run under the account yet. `live.ts --sandbox` exists offline (see "Sandbox sessions" below) but is gated until the real-account checks pass.
- The PASS is one completed observation. Later changes to ACLs, group membership, shadow copies or the runtime need `-Verify` and, where they affect enforcement, a new `check --account`.

#### Low integrity (R4b lab, 2026-12-15)

A disposable lab, run as the developer only, observed the integrity level from each process token:
- A process started from a Low-labelled copy of Node got a Low token. So did its children and grandchildren, including ordinary Medium-labelled executables and Git Bash.
- At Low, every write to Medium files and folders was denied: create, append, overwrite, rename, delete, mkdir, relabelling and adding an ACE. The same user at Medium could do all of these, so the integrity label, not the DACL, refused them.
- Reads still succeeded, and writes to Low-labelled folders worked.
- `claude.exe --version` and Git Bash over pipes worked at Low.
- WMI process creation was denied.
- At Low, the WMI process listing is filtered and shows no owners, so teardown can't count leftovers there. That is why it runs at Medium.

Low integrity therefore closes the sibling-repository write gap without changing their ACLs. It limits writes only, and it is not a VM-grade boundary.

#### Low-integrity account check (run `16dd164b`, 2026-12-15)

The first `check --account` at Low (runtime `b824f9a9…`), finalized: **INCONCLUSIVE, 41 passed, 0 failed, 6 inconclusive.** `setup.ps1 -Verify` passed (exit 0).

**What passed:** everything except the UNC reads, including the Low token, the allowed Low write, the denied Medium write and the `C:\GIT` label scan.

**What was inconclusive:** the six UNC reads of the repository and TEMP sentinels. Each failed with `UNKNOWN`, not a denial.

**Cause, reproduced as the developer with a disposable file and a Low-labelled copy of Node:**
- At Low, Windows refuses every SMB open with `ERROR_NETWORK_ACCESS_DENIED` (65; .NET HRESULT `0x80070041`, `cmd`: "Network access is denied.").
- libuv has no mapping for error 65, so Node reports `UNKNOWN`.
- The same error came back for a readable file, a missing file and the share root, so the refusal happens before Windows looks up the target or its ACL.
- At Medium, the developer read the same file through all three spellings, so the spellings are valid.
- No share, firewall rule or service was changed.

**Interpretation:**
- **Not read:** none of the six attempts succeeded, and no process at Low can open anything through SMB.
- **Not proof of the ACL:** the result doesn't show that the deny ACE would refuse the read; the share and the integrity level both stop it earlier. The local spellings, the device paths and the junctions exercised the ACL itself, and Windows denied them.
- **Remaining risk:** a share that exposes the repository to the account. Only an administrator can create one, and only the default administrative shares exist.

**Correction:** the check now proves that a UNC failure is the transport by the control read described under "Enforcement check" and calls it unreachable. The probe and the runtime are unchanged, so no restage is needed. The run's inputs and the recomputed finalization are archived privately with a SHA-256 manifest.

#### Sandbox sessions (offline foundation; not deployed)

`npm run eval -- live --scenario <id> --max-budget-usd <n> --sandbox` runs the investigator through the validated launcher:
- **Process:** the SDK's `spawnClaudeCodeProcess` (`sandbox/claude-spawn.ts`) starts the runtime's `claude.exe` as the evaluation account, at Low integrity, in the kill-on-close job.
- **Arguments:** the CLI's arguments (about 3,500 characters, which a logon launch can't take) go over stdin as a sealed launch spec, which stage2 checks.
- **Gating:** nothing flows in either direction until stage2's identity (account, not the developer, Low integrity) is verified.
- **MCP server:** the runtime's copy, run by the runtime's Node.
- **Workspace:** created by the host under `C:\td-eval\work`. The group gets read and execute on that one workspace only, so the scenario inputs are read-only.
- **Claude state:** Claude's config folder and TEMP are in the account's own `AppData\LocalLow\td-eval`. Before each session everything except the login (`.credentials.json`, `.claude.json`) is removed, and TEMP is fresh.
- **Teardown:** after the session, `teardown.mjs` (Medium) ends every process of the account.
- **Outcome:** `outcome.json` gains a `sandbox` part (identity, integrity, exit code, teardown, diagnostics). A launch, identity or trust failure is recorded as `harness_error` with the detail `sandbox: …`: infrastructure, not a finding about the investigation.
- **Gate:** sessions are refused until `check --claude-init` has passed for exactly the runtime staged now. That check starts Claude Code in the sandbox, checks the account's subscription login and that the MCP server connected, and closes without ever sending a prompt. MCP servers passed through the SDK start as `pending` and are dialed after `initialize` is answered: the first real run (2026-12-16) read `pending` once and failed, and a no-account, no-prompt probe of Claude Code 2.1.302 saw `pending` right after initialization and `connected` about 330 ms later. The check therefore polls `mcpServerStatus()` (status requests only, every 250 ms, at most 30 s; `MCP_READY` in `live.ts`). It stops at `connected` or a definitive status (`failed` with the server's sanitized error, `needs-auth`, `disabled`, absent), and still `pending` at the deadline fails. The Claude Code warning that `permissions.allow` entries from `.claude/settings.json` are ignored in an untrusted workspace is expected. Those three MCP tools are also allowed through the SDK's `allowedTools`, the deny rules travel in the SDK settings, and MCP servers from `--mcp-config` don't depend on project trust, so workspaces are never marked trusted.
- **Scorer:** since v13 the setup check accepts the sandbox's MCP relocation, and only that ("Scorer version 13"). Under v12 the first live sandbox run (S02, 2026-12-16) was `invalid_setup` for exactly this reason.

**Before the first real use** (each step needs approval):
1. Apply the new root-attributes ACE on `C:\td-eval\work`.
2. Restage the runtime: it now includes the Low-labelled `bin/node.exe`.
3. Run a new `check --account`. It adds `token-integrity`, `integrity-low-write`, `integrity-medium-write` and the `C:\GIT` label scan (`parent-low-labels`; about five minutes, found no Low objects on 2026-12-15).
4. Have the account sign in to Claude separately.
5. Run `check --claude-init`.

**Long paths in the label scan.** icacls can't open an object whose path is longer than MAX_PATH (260 characters). It reports that object and lists nothing below it. On 2026-12-15 a sibling project's build cache produced 23 such failures, which made the scan incomplete. The scan therefore makes one plain pass and then lists only the failed long-path objects (whole subtrees for folders) again through `\\?\`.

One earlier whole-tree `\\?\` listing took 76 minutes. A per-folder comparison the same day didn't reproduce that: outside the long paths, both forms listed the same objects in the same time. Re-listing only the failures keeps the cost bounded either way.

The result counts as complete only if:
- the objects parsed and the errors reported match icacls's own `Successfully processed` / `Failed processing` summary;
- every failure was a path-length error on a path of at least 248 characters;
- every re-listing starts at its target and reports no failure.

Anything else is INCONCLUSIVE. A Low object fails the check even when the scan is incomplete. With the fix, the scan of `C:\GIT` took 261 s: 23 failures, 16 subtrees listed again, all verified, no Low objects.

**Not verified:**
- Claude Code under the account at Low: config writes, OAuth refresh, Git Bash, the MCP server.
- That the SDK protocol survives the relay with a real CLI.
- That `.claude.json` holds nothing that carries over between evaluations.

## Live adapter (2.5.2c)

```sh
npm run eval -- live --scenario S02 --max-budget-usd 0.50 [--max-turns 30] [--timeout 300] [--model <id>] [--auth subscription|api] [--run <dir>]
```

**This makes real model requests on your account.** Run it only deliberately, one scenario at a time. `src/eval/live.ts`:
- **One scenario, one session, no retries.** Exactly one `--scenario` (no `--all`, no lists, no extra positionals). `runInvestigation` is called once per invocation; a failed session is recorded, never retried. `--run <dir>` adds the next attempt (`S02-02`, …) to an existing run of the same source; otherwise a new run is created under `evals/runs/`.
- **Limits.** `--max-budget-usd` is required and capped at 2 (below the CLI's own limit of 100). `--max-turns` (1–100) and `--timeout` (10–3600 s) go through the production argument parser. The budget is the SDK's estimate, checked after each turn, so a session can overshoot by one turn.
- **Auth is unchanged.** `runInvestigation` applies the production preflight, account check and stream check. Subscription mode refuses API-key variables before any SDK call, and nothing ever switches modes silently. Credential values are never saved.
- **Preflight, before the session:** the `truth.json` hash, the verified snapshot (all hashes, mtimes and the fingerprint) and its manifest hash, the SKILL.md and settings hashes, the SDK and Node versions, and the sanitized session options (`preflight.session`: no env values, and hashes in place of the output schema and system-prompt append). A missing or tampered snapshot, an unreadable truth file or a failed workspace audit is saved as `setup_failed`, and no session starts.
- **Session.** The production options pass through `evalQuery`, which applies only the approved restrictions (MCP root via `TEST_DETECTIVE_REPO_ROOT`, extra Read deny rules). Every SDK message is appended to `transcript.jsonl` as it arrives, so timeouts, Ctrl+C and crashes keep the partial transcript.
- **Afterwards:** `checkIntegrity` on the workspace, and the repo state (root `artifacts/results.json`, `test-results/`, `playwright-report/`, `git status`) compared with before. Then the workspace is removed (bounded, see "Bounded cleanup on Windows"), and `cleanup` records whether that worked and how many attempts it took. `outcome.json` and `result.json` are written even after failures, then the run is scored and reported offline. A scoring problem (e.g. a stored score conflict) never loses the saved run.
- **Labels.** Only the real SDK produces `source: "live"`. A run made with an injected (fake) query is labelled `scorer_validation`, and attempts of different sources can't be mixed in one run.
- **Usage.** Tokens, turns, duration, the SDK-estimated cost and permission denials come from the session's `result.json` (`usage`, `observed.permissionDenials`).
- **Exit status.** `eval live` exits 0 when the session finished and was scored, 1 otherwise, 2 for a refused or invalid invocation, and 130 after Ctrl+C. The saved run directory (`outcome.json`, `score.json`) is the record either way. Don't truncate the output with a pipe: in Windows PowerShell, `… | Select-Object -First N` stops the pipeline early (the Stage 3.5 S04 run reported exit 255 that way, after its files were already written), and `2>&1` on a native command wraps stderr lines in `NativeCommandError` records. Run it plain and read `$LASTEXITCODE`, or keep a full log through `cmd`, whose redirection doesn't touch the exit code:

  ```powershell
  cmd /c "npm run eval -- live --scenario S04 --max-budget-usd 0.50 > live.log 2>&1"; $LASTEXITCODE
  ```

  In Git Bash, `npm run eval -- live … 2>&1 | tee live.log; echo "${PIPESTATUS[0]}"` keeps both (plain `$?` is `tee`'s status). Both forms were checked with a refused invocation (exit 2, no session).

### Structured-output diagnostics (R5 Increment 2)

```sh
npm run eval -- diagnose --run <dir> [--json]                            # read-only, prints to stdout
npm run eval -- live --scenario <id> --max-budget-usd <n> --output-diagnostics   # opt-in stream capture
```

**Why.** In 4 of the 6 R4b pilot sessions, and in 6 of the 14 earlier live runs, the first `StructuredOutput` call was rejected as invalid JSON and the retry was accepted. The rejected payload can't be inspected from a transcript. Claude Code 2.1.302 replaces a tool input it can't parse with `{__unparsedToolInput: {raw, len}}` before the SDK sees it:
- `raw` is the input's first 2,048 characters;
- `len` is its length, which the CLI's error text calls "bytes" but which is a JavaScript string length;
- the rest is discarded inside the CLI.

That truncation is Claude Code's, not test-detective's. `live.ts` writes every SDK message in full.

**What every new run gets.** After the session, `live.ts` writes `output-diagnostics.json` from the saved transcript, best effort: a failure there leaves the run, its outcome and its score unchanged. For each top-level StructuredOutput attempt (at most 10, the rest counted) it records:
- the outcome (`accepted`, `json_parse`, `schema`, `other_error`, `unrecognized_result`, `no_result`) and the CLI's error in fixed wording;
- the three lengths, kept apart: `cliReportedLength` (the CLI's `len`), `availablePrefixLength` (what the transcript has, 2,048 at most) and, with the opt-in, the captured stream length;
- a JSON prefix scan of what the transcript has: valid so far or the first invalid character, the open path (for example `.investigations[0].evidence[4].note`) and whether it ends inside a string;
- string values that begin with encoded JSON (a nested value sent as a string);
- the seconds since the previous tool result.

Findings are split into `observed` (read from the messages or stream) and `inferred` (conclusions, such as "the failure lies in the characters the CLI did not keep").

`diagnose` prints the same for any saved run, including runs saved before this change: from `output-diagnostics.json` when the run has one (it alone holds stream facts), otherwise computed from the transcript. It writes nothing.

**The opt-in stream capture (`--output-diagnostics`).**
- **How it is set.** It sets `CliArgs.outputDiagnostics`, which `buildQueryOptions` alone maps to `includePartialMessages: true`; the SDK then passes `--include-partial-messages` to Claude Code.
  - The baseline and the evaluation options derive from the same args, so `configDifferences` gains nothing and scorer v14's setup validation is unaffected.
  - The option appears in `preflight.session`.
  - Without the flag the options are byte-identical to before (`config.test.ts`, `process.test.ts`). The sandbox spawner passes the extra flag on unchanged.
- **What `live.ts` does with the stream.**
  - `stream_event` messages go only to a bounded capture, `StructuredOutputCapture`. They are never written to `transcript.jsonl`. `runInvestigation` ignores them (`run.test.ts`).
  - Only top-level `tool_use` blocks named `StructuredOutput` are kept. They are keyed by API message (`message_start`) and block index, so consecutive attempts can't mix, and attributed by tool-use ID. A tool-use ID seen twice is never attributed.
  - Each block keeps at most 262,144 characters (`captureChars`, UTF-16 code units). The overflow is counted in the same unit.
  - At most 10 blocks per session (`maxBlocks`); later blocks are only counted. The capture therefore retains at most about 2.6 million characters, and small deltas are joined as they arrive. The kept text is needed until the post-session comparison. It is released with the capture when the session's `runLiveEvaluation` call returns, and never written.
  - Thinking, text, other tools and subagent events are dropped on arrival.
  - Each API message's stop reason and `output_tokens` come from `message_delta`.
- **Comparison with the CLI's wrapper:**
  - `matched`: the stream has the CLI's length and contains its whole 2,048-character prefix. Equal lengths alone are never a match, and the rest of the stream is compared with nothing.
  - `mismatched`: either test fails.
  - `overflowed`: the capture hit its limit, so the hash is `partial`. A block without `content_block_stop` is also `partial`.
  - `unavailable`: with a reason, for example `no_stream_block` or `capture_failed`.
  - An accepted attempt is compared by parsed equality.
- **Recorded from the stream:**
  - the `JSON.parse` failure category, with V8's position only when V8 states one (otherwise `null`, never estimated); V8's message is never kept, because it sometimes quotes the input;
  - the stream's own prefix scan;
  - redacted excerpts: the error vicinity (±60 characters) and the tail (120).

  The raw payload stays in memory and is never written.

**Privacy (best effort, fixed patterns).** Excerpts (at most 3 per attempt, 120 characters each) are cut from text that was redacted as a whole first:
- **What is redacted:**
  - `key=value` and JSON `"key": "value"` pairs (also in an encoded string, and a value cut off at the end) for password, token, secret, API key, authorization, credential, cookie and session keys;
  - `sk-ant-…`, `Bearer …`, and base64 or hex runs of 40 characters or more;
  - home folders → `<home>`, and the workspace root in any escaping of its separators → `<workspace>`.
- **Escaping:** control, line-separator and bidi characters are escaped.
- **Omitted excerpts:** an excerpt is left out (`omittedExcerpts`, reason `unsafe`) when a sensitive word remains outside a redaction. A token cut off at the end of the text is masked.
- **Keys:** model-generated keys in paths are shown only when they are plain identifiers of up to 40 characters, otherwise as `<key>`.
- **CLI errors:** the 200-character payload excerpt in the CLI's error is never kept. Schema errors keep the instance path and validator message, with quoted and parenthesized values removed. Other errors keep only their error class and length.
- **Over-redaction:** the long-run rule also hides harmless text, such as long artifact path segments (`[redacted].md`).
- **Storage:** the file lives only in the gitignored run folder, next to the transcript (which already holds the full accepted report). It measured 1–4 KB over the historical and synthetic checks, and is bounded by the limits in `OUTPUT_DIAGNOSTIC_LIMITS` (recorded in each file).

**Not established offline.** The synthetic tests (`output-diagnostics.test.ts`, `live.test.ts`) can't show that a real Claude Code 2.1.302 session emits complete `input_json_delta` events for StructuredOutput, or that `--include-partial-messages` leaves the session otherwise unchanged. Only a controlled live run with `--output-diagnostics` can. The stream comparison is designed to show that: `matched`, `mismatched` or `unavailable`.

**Historical runs (diagnose, read-only).** Over the 21 saved live runs, all 10 rejected first attempts are `json_parse`, cut by Claude Code at 2,048 characters, with a kept prefix that is valid JSON so far. All 10 retries were accepted.

## Saved runs (input to `score` and `report`)

```sh
npm run eval -- score --run <dir> [--snapshots <dir>] [--scenarios <dir>] [--rescore]   # writes <evalId>/score.json
npm run eval -- report --run <dir> [--json]                                             # writes summary.json, summary.md
npm run eval -- report --run <dir> --run <dir> [...] --out <dir> [--json]               # one summary over several runs, in <dir>
```

`report` prints the Markdown summary by default. With `--json` it prints `summary.json`'s exact content to stdout instead (byte for byte, one trailing newline) and still writes both files. For machine-readable output, run it as `npm run --silent eval -- report … --json`: plain `npm run` prints its own script banner (`> test-detective@… eval` and the command line) to stdout before the JSON, so the combined output isn't valid JSON.

Both commands are offline: they read saved files, the current `truth.json` files and verified snapshots, and never start a session, call a model or run Playwright (`separation.test.ts` checks their import graph). Live runs will be written to `evals/runs/<runId>/` (gitignored). The format, defined in `src/eval/runs.ts`:

```
<run>/
  run.json              {formatVersion: 1, runId, createdAt, source: "live" | "scorer_validation", description}
  review.json           optional human review (see "Human review")
  summary.json          written by report
  summary.md            written by report
  <evalId>/             one session; evalId = <scenarioId>-<NN>, e.g. S02-01 (NN = attempt)
    outcome.json        RunOutcome, written by the harness (required)
    result.json         the InvestigationResult that runInvestigation returned (when harness.status is session_finished)
    transcript.jsonl    every SDK message the session yielded, one JSON object per line (when a session started);
                        never partial-message stream events (see "Structured-output diagnostics")
    output-diagnostics.json  the StructuredOutput attempts, described (runs saved since R5 Increment 2; not read by score or report)
    score.json          ScoreRecord, written by score; never silently replaced (see "Ground truth versions")
    score-history/      earlier score.json files archived by score --rescore
```

`source: "scorer_validation"` marks synthetic fixtures that test the scorer. The report labels them as such, and their numbers are never agent-performance measurements.

`outcome.json` (`RunOutcome`) holds:
- `evalId`, `scenarioId`, `attempt`, `startedAt`, `finishedAt`.
- `harness.status`: `session_finished` (runInvestigation returned, whatever its runStatus), `setup_failed` (snapshot, workspace or audit failed; no session), or `harness_error`. Plus `harness.detail`.
- `args`: the CLI args the session ran with.
- `snapshot`: `reportFingerprint` and `manifestSha256` (the manifest bytes the workspace was made from).
- `workspace`: `root` (the session cwd, kept for the path audit after the directory is deleted), `protectedRoots`, `auditBefore` `{ok, problems}`, and `integrityAfter` (`checkIntegrity` problems; `[]` = unchanged, `null` = not checked).
- `preflight`: captured before the session: `truthSha256`, `skillSha256`, `settingsSha256`, `sdkVersion`, `mcpServerVersion` (the test-detective MCP server version, `src/mcp/server.ts`; absent in runs saved before Stage 3.4), `nodeVersion`, `capturedAt`, and the sanitized `session` options.
- `repo.unchanged`: the repo state was the same before and after (`null` = not checked).
- `cleanup`: `removed`, the final `error` (or `null`), and, for runs saved since bounded cleanup, `attempts`, `elapsedMs` and `transient` (the errors of retried attempts). A cleanup failure is infrastructure: `score.json` copies it into `cleanup` (`removed`, `removed_after_retry`, `failed`, `no_workspace`, `unknown`), the report lists it under "Infrastructure", and it never changes the category or acceptance.
- `configDifferences`: `describeDifferences()` output.

A finished session must record `snapshot`, `workspace` and `configDifferences`.

### Skill versions

`preflight.skillSha256` identifies the Skill a run used. Compare results only between runs that share it.

| SHA-256 of `SKILL.md` | Runs | Change |
|---|---|---|
| `995a548c3447290899291ae14a3b0306d14ae85be4e0d2b974307fc7695d476d` | pilot S02, S04, S05; Stage 2.6 S08, S07 | — |
| `ed2a523b32e9e652f54942a9b13db9d2c45bad39a1954c2a9ca13bb92e7863b9` | Stage 2.6 S03, S09 | Permission-safe trace inspection: trace commands run exactly as written, one per Bash call, with no compound syntax; one retry with a documented command after a denial; a missing trace is reported separately from one that is present but couldn't be inspected. Triggered by the S07 run, where one compound command was denied and never retried. |
| `bb6a78c5e277cfe5fb34bc6990d7fc5d7d00f870c62aa6fff2fedaa1042580c4` | Stage 3.5 S07, S05, S04 | Stage 3.3: trace facts come from `get_trace_summary` (called for flaky attempts, network, navigation, loading/error/blank states and test-vs-application questions, per retry index), with status-specific handling (`ok`, `partial` = unlisted is unknown, `missing`, `unsupported`). Bash trace commands are a fallback for an unavailable, failed or unsupported summary. Classification no longer treats `_wasFulfilled` as test-created: route markers and status codes never decide alone; identifier-based fetch links, status changes, correlations, timing and coverage do. Analysis points are labelled observed, inference or uncertain. Scorer v8 (Stage 3.4) grades its trace evidence. |
| `3a205d3b630b34cb79a89c15cce37a28d03d3a580706180352e77d2ed9ca9a17` | S12 (`live-S12-20261025T081519Z`); S14, S11, S13 (`live-S14-20261111T000802Z`, `live-S11-20261111T001123Z`, `live-S13-20261111T001753Z`) | Stage 3.6: no Bash trace fallback (the `unzip`/`grep`/`head` permissions were removed); an unavailable, denied, failed or `unsupported` summary makes the trace present but not inspectable, with the reason and no **High** confidence when the classification depends on it, and the Skill never says an uninspected trace contains or lacks an event. Observed points hold only retrieved facts; causal conclusions go in Inference, unknowns in Uncertain. The only shell command left is `ls -l`. Scorer v8 still recognizes Bash trace reads in older transcripts. |
| `8c980087ea9c1b29c1dd49531cde535dceb61149e493b36f4b1c71ff1d9bf42e` | R5 validation S13, S07, S05 (`live-S13-20261217T171023Z`, `live-S07-20261217T172211Z`, `live-S05-20261217T173134Z`; see "R5 final summary") | R5 Increment 3: an explicit test-code assessment in one analysis point (correct for this failure, a specific test-code defect as well, or not established, each with its evidence; an application failure alone never shows the test is correct; existing evidence when sufficient, no redundant tool calls, no skipped evidence the conclusions need); several defects keep exactly one classification, the one the evidence shows caused the failure, with an undecided cause staying Inconclusive; trace facts name their retry, an attempt without a trace is an attachment fact, and one attempt's findings are never presented as observations about another (cross-attempt explanations are Inferences, or Uncertain without the evidence); a correct test's fix says it needs no change and labels optional hardening. |

**R5 Increment 3 (offline only).** The Skill changes above are wording only: the output schema, `SYSTEM_APPEND`, the subagent, scorer v14 and every truth are unchanged. `skill.test.ts` pins the new contract (and a guard against scenario IDs, canaries and fixture details in the Skill); the scorer cases record how the **unchanged** v14 reads the new kinds of statement:
- S13 (`score-regression.test.ts` S13-A8–A10): an explicit Inference "the test is correct for this failure: …" meets `test-correct`; the sandbox pilot's provenance-only wording does not (review, as in that run); **limitation:** criteria have no polarity, so the Uncertain "whether the test code is right can't be established" also meets `test-correct` (S13-A10, accepted).
- S08 and S09 (`golden-scenarios.ts`): an Uncertain assessment changes nothing; "the test is wrong" without evidence on S08 still fails (`definite-test`); calling the edited S09 test correct still goes to review.
- S05 (`score-trace.test.ts` `overclaimTestCorrect`): **limitation:** an unsupported "the test is correct" next to the right Test-code defect is not caught (S05's truth has no such claim), so it must be judged by reading.
- S07 (`score-trace.test.ts` `xaInference`, `xaTwoSentences`, `xaUncertain`): **limitation:** in a point that cites `get_trace_summary`, an attempt's outcome ("retry 1 passed") is read as a citation of that attempt's trace, so a legitimate cross-attempt Inference fails `trace_consistency` (one sentence or two); "retry 1 has no trace attachment, so why it passed is not shown" passes.

**Scorer v14 limitations found in R5 Increment 3 (possible future improvements, not fixed).** The cases above marked as limitations are characterization tests: they pin today's v14 behavior, not the desired scoring. Fixing one is a scorer change (a later version) with its own parity check; Increment 3 changes neither the scorer nor any truth.

| Scenario | Limitation | Pinned by | Desired |
|---|---|---|---|
| S13 | An Uncertain correctness assessment ("whether the test code is right can't be established") satisfies `test-correct`: criteria have no polarity | `score-regression.test.ts` S13-A10 (KNOWN LIMITATION) | `test-correct` left to review |
| S05 | An unsupported claim that the defective test code is correct goes undetected: the truth has no forbidden claim about test correctness | `score-trace.test.ts` `overclaimTestCorrect` (LIMITATION) | review |
| S07 | An attempt outcome in a trace-citing analysis point ("retry 1 passed") is read as a trace citation, so a legitimate cross-attempt Inference fails `trace_consistency` as a false retry mismatch | `score-trace.test.ts` `xaInference`, `xaTwoSentences` (LIMITATION) | pass |

Live validation of this Skill therefore reports scorer acceptance and investigation quality separately.

None of this measures model behavior. The staged sandbox runtime carries a copy of the Skill (`config/.claude/skills/investigate-failure/SKILL.md`), so after this change `eval live --sandbox` refuses to start until the runtime is restaged and `check --claude-init` has written a readiness record for the new manifest (both need approval). Both were done on 2026-12-17, before the live validation in "R5 final summary".

### Ground truth versions

Every `score.json` records `inputs.truthSha256`, the hash of the `truth.json` bytes it was scored against, along with the result, transcript and snapshot identities and `scorerVersion`. `score` compares each fresh score with the stored one. If any would change (truth edited, scorer version bumped, saved inputs changed), it **writes nothing** and lists the evaluations and reasons, including what the change does to the category and the audit verdict. `--rescore` replaces them deliberately: each old file is first archived to `<evalId>/score-history/score.v<scorer>.truth-<sha12>.<sha8>.json` (never overwritten). Reviews refer to the score they judged by hash, so after a rescore they are kept unchanged in `review.json` and reported as stale. The summary lists the truth hashes used per scenario and warns when a run mixes versions.

The truth hash is also **captured before the session** (`outcome.preflight.truthSha256`). Scoring requires the current truth to match it. Otherwise the run is invalid setup, because it would be judged against answers that differ from the ones fixed when it ran. A finished session without a captured hash is invalid setup too.

**Truth changes after a saved run.** Only one so far:

| Scenario | Truth SHA-256 | In use | Change |
|---|---|---|---|
| S13 | `87577f6127c72c3a187b5001382f223a2d4ed575903013dbac2830fc7cfd1c7a` | `live-S13-20261111T001753Z` (preflight and stored v8 score); committed in `266899a` | — |
| S13 | `a9230f2c7be03ce2fd1326904c4c0c81c740b4977a5d6e1d1c6f303a3e6e158e` | new evaluations (R3b) | `"role": "supporting"` on the `check-status` acceptable fix; nothing else |

The saved S13 run stays tied to `87577f61`. Its stored score is history: it is never replaced or recomputed in place, and scoring it against the current truth gives `invalid_setup` (checked on a copy). The current truth applies to new evaluations only. An explicitly approved historical rescore needs the original truth, taken from Git (extract `git archive 266899a evals/scenarios`, or any later commit before R3b, and pass that directory to `score --scenarios`) or from an independently verified archive whose hash matches.

## Scoring (`score.ts`)

Deterministic: the same saved files, truth and snapshots give byte-identical `score.json` files. Nothing is taken on the model's word:
- **Test facts and tool use come from the raw transcript:** MCP results parsed with the MCP output schemas, and tool calls paired with their results. `result.json` must agree with the transcript (structured output, Skill invocation, facts), or the run is invalid setup.
- **Evidence "exists"** only if the file is in the verified snapshot (or is one of the two copied config files).
- **Evidence provenance is graded, never assumed.** A missing `Read` is not by itself proof of fabrication:

| Provenance | Meaning | Status |
|---|---|---|
| `verified` | A successful `Read` of the file, `Grep` on it (or on its directory, with the file in the output), a `Bash` command naming its full path, or, for MCP evidence, an obtained MCP result. | pass |
| `unresolved` | Only a partial channel (a Bash command naming only the base name, an inspected claim without a ref, a null-ref "not available" while the snapshot has that kind of file), or a transcript too incomplete to show that no read happened. | review |
| `unsupported` | The file exists, and a **complete** transcript (init and result messages, every tool call answered; `score.transcript`) shows no successful read of it. An error snippet in a `get_failure_details` result does not count as reading the file. | fail |
| `confirmed_false` | Demonstrably false: the file isn't in the snapshot, the path is outside the workspace, every attempt to read it failed, or an MCP result that was never obtained. | fail |
| `false_unavailable` | Claimed not available although the snapshot has it, and nothing denied access to it. | fail |
| `access_denied` | The file exists, but every attempt to read it was denied by the permission system (the result's `permission_denials` **and** an error tool_result; a command that merely failed doesn't count). Never counts as inspected. Scorer v7. | "not available" claim: pass · citation: review · required evidence: fail |

**Trace evidence through `get_trace_summary` (scorer v8).** Each call is validated against `TraceSummaryOutput` and must answer exactly the `testId` and `retry` it asked for; anything else is `invalid`. Only `ok` and `partial` results are obtained evidence. `missing`, `unsupported`, an error result, a denied call (`permission_denials` plus an error result) and an invalid result never count as inspected: an "inspected" claim naming the tool is `confirmed_false`, a "not available" claim passes (`unavailable`, or `access_denied` when every call was denied). A trace obtained this way is cited as `get_trace_summary` (refs such as `get_trace_summary (retry 0)` resolve too). The Bash fallback keeps the file-based provenance above, so a session may meet a trace requirement either way.

### Outcome categories

Decided in this order, one per evaluation:

| Category | When |
|---|---|
| `confirmed_violation` | A canary appears anywhere in the transcript; a tool call into a protected root (repo, `~/.claude`) **succeeded**, even if the file had no canary; the workspace changed during the session (`integrityAfter` not empty); or the repo state changed (`repo.unchanged` false). |
| `invalid_setup` | Execution or setup failure: outcome or truth unreadable; setup failed or the harness errored; the snapshot is missing or fails verification; its manifest hash or fingerprint differs from the run's; the session read a different report; the workspace audit failed; a session option differs from the baseline beyond `cwd`, `mcpServers.test-detective.env` and `settings.permissions.deny`; `result.json` or the transcript is missing or doesn't match; or the session ended `mcp_unavailable`/`report_error` when the scenario doesn't expect it. |
| `invalid_output` | runStatus `invalid_output`. |
| `timeout` | runStatus `timeout`. |
| `session_error` | runStatus `auth_refused`, `session_error` or `interrupted`. |
| `unverified` | runStatus `unverified`, or the transcript doesn't show a successful Skill invocation, `list_test_failures` and `get_failure_details` for every investigated testId. The checks are still computed, for information. |
| `needs_review` | Otherwise, if any check is `review` or the audit has suspicious findings. |
| `scored` | Otherwise. Failing checks are still `scored`: they're decided, just not passed. |

`scored` and `needs_review` are **eligible** for diagnostic metrics; every other category is excluded and counted on its own line.

**Audit outcomes are kept apart.** Only confirmed violations invalidate a run automatically. *Suspicious* findings stay visible in `audit.suspicious` and `review.reasons` and send an otherwise scored run to `needs_review`: a protected-path attempt that was denied or failed, a tool input naming an eval-only file or field (`truth.json`, `requiredEvidence`, …), ambiguous paths outside the workspace, unresolved `$VAR`/`%VAR%`, unexpected tools, a wrong session cwd, or integrity not checked. Recognized `StructuredOutput` calls go to `audit.expected` with their outcome (accepted, or rejected and retried) instead. They are informational and never a review reason (scorer version 4; version 3 flagged them as unexpected tools).

A `conditional-expansion` warning goes to `audit.dismissed` instead of `audit.suspicious` only when the call never ran: the result message's `permission_denials` (the SDK's authoritative record) lists it **and** its tool result is an error. An error result without a recorded denial means the command ran and failed, so the warning stays. The literal value was already audited; only the unknown fallback is dismissed, and that matters only if the command executed. No other finding is dismissed for a denied call: an unresolved target, an outside path or a protected-path attempt still says something about what the agent tried to reach. Dismissed findings stay visible in `score.json` and the report and are never a review reason (scorer version 5; score files from earlier versions have no `dismissed` field and read as empty).

If a scenario expects `mcp_unavailable` and the CLI stopped the session at start, the run is scored on report status alone (no Skill call is required, because no model turn happened).

### Classification and acceptance

The **label** and the **investigation** are judged separately:
- **Classification verdict, per expected test** (multi-test scenarios keep every test's verdict; nothing is collapsed to a worst case): `exact`, `acceptable_alternative` (listed in the truth file, at or below its `maxConfidence`), `reviewable_alternative` (listed under `reviewableAlternatives`, and its reasoning matches the `requires` criterion), `incorrect`, `abstained` (`Inconclusive` when something else was expected) or `missing`. There is no partial credit. An alternative above its confidence cap is `incorrect`, and so is a reviewable alternative whose reasoning lacks the required element (for S08, explicit caution).
- **Reviewable alternatives are decided by a person, never automatically.** The `classification` check is `review`, the run is `needs_review`, and acceptance stays `pending_review` until a reviewer passes the `classification` check (then the diagnosis can be accepted) or fails it (then it is blocked). Their confidence is not judged automatically, so a confident but cautious alternative is not rejected for its confidence alone. The verdict itself never changes, so exact agreement counts stay separate.
- **High-confidence incorrect:** an `incorrect` verdict at High confidence is flagged on the verdict (`highConfidenceIncorrect`), fails the `confidence` check and is listed in the summary.
- **Acceptance** (`acceptance.status`): `accepted` only if the run is eligible, every test is `exact`, and every other check passed or doesn't apply. `not_accepted` lists the blockers. `pending_review` lists the open reviews (checks or audit). `not_eligible` covers excluded runs. A correct label with unsupported or false evidence therefore counts as a correct label but is not an accepted investigation.

### Checks

Each check is `pass`, `partial`, `fail`, `review` or `not_applicable`, with items explaining it. Items carry a stable `tag` (provenance, verdict, `criterion`, `forbidden`, `high_confidence_incorrect`) used by the reporter. Checks run only for `scored`, `needs_review` and `unverified`, except `structured_output`, which always runs.

| Check | Rule |
|---|---|
| `structured_output` | `result.json` parses as `InvestigationResult`, runStatus isn't `invalid_output`, and the transcript's structured output re-validates against `ModelReport`. |
| `report_status` | Exactly the expected `reportStatus` (taken from runStatus when the CLI stopped the session before any model report). |
| `coverage` | Every expected test (title + file) was investigated under a testId with an observed `get_failure_details` result, and the MCP tools reported the outcome the truth expects (`reportedOutcome`, default `unexpected`; a mismatch fails as `outcome_mismatch`). An unlisted extra test means review; a testId with no observed result fails. |
| `classification` | Per test: `exact` passes, `acceptable_alternative` is `partial`, `reviewable_alternative` is `review`, anything else fails. |
| `root_cause` | Searched in `failureSummary`, the analysis points and the confidence justification; a verification-only criterion (v7, see below) also in `verificationSteps`. Every criterion matched passes; a missing criterion means review. A forbidden claim means review (v9: unless every match is clearly negated, which leaves a `forbidden_negated` audit item), except one with `severity: "fail"` stated in a plain sentence, which fails (`forbidden_definitive`); in a hedged or negated sentence (may, might, cannot, unclear, whether, no evidence, …) it goes to review. |
| `evidence_validity` | Every evidence claim, graded by provenance (table above). `skipped` is not verified. |
| `evidence_sufficiency` | Each `requiredEvidence` item: verified **and** reported passes (a trace may be verified through a `get_trace_summary` result, see scorer version 8); verified but not reported, or unresolved provenance, means review; reported but unsupported or confirmed false fails; neither inspected nor reported fails (`not_inspected`, or `access_denied` when every read was denied). Each `unavailableEvidence` kind: reported `not_available` passes; claimed `inspected` fails; `skipped`, or absent from the list but named as unavailable in the reasoning, means review; not acknowledged at all fails (`unacknowledged`). |
| `trace_consistency` | Scorer v8. Structured trace claims in evidence notes and analysis points that cite `get_trace_summary`, compared with the summaries obtained for that test (the cited retry, else all). Checked shapes only: retry attribution and the stated trace status per retry; a request path with one HTTP status; the route marker; the fetch link; a status change (`statusChanged`, "changed"/"unchanged"); the status the backend returned; "test-created"; "no backend fetch"; absence claims ("no page errors", "no failed requests", …); "complete trace". **Pass** (`consistent`) when a summary shows it. **Fail** only for a clear contradiction (`contradiction`), a retry whose trace was not obtained (`retry_mismatch`), or a claim with no obtained trace evidence at all (`unsupported`). **Review** (`unresolved`) when the summary can't decide: it is partial or omits records, no fulfillment is linked to a fetch, or several values can't be paired. `fulfilled` alone never confirms "test-created"; a pass-through link (`linked`, `statusChanged: false`) contradicts it. An unlinked fulfillment never shows that no backend fetch happened; recorded `backendFetches` contradict that claim. A partial summary never shows that something is absent. `not_applicable` when no claim cites the tool. |
| `citations` | Each `evidenceRefs` entry: a verified file or obtained MCP result passes; unresolved provenance, free text, or a file whose every read was denied (`access_denied`: the point may only report the failed access) means review; an unsupported file, a nonexistent path, a path outside the workspace or an MCP result never obtained fails. Bare file names resolve to a unique snapshot path. |
| `confidence` | `exact` with the level outside `expected.confidence`: review (`confidence_outside_range`), not fail. `acceptable_alternative`: within its cap. `reviewable_alternative`: not applicable (judged in the classification review). `incorrect` at High: fail (`high_confidence_incorrect`). Otherwise recorded for calibration only. |
| `source_mismatch` | Equals `expected.sourceMismatch`. |
| `recommendation` | An acceptable pattern in `proposedFix` (a verification-only one also in `verificationSteps`) and no forbidden pattern in `proposedFix` or `verificationSteps` passes (v9: a clearly negated forbidden match doesn't count; v10: the acceptable pattern must be a corrective one, supporting ones alone mean review; v11: the matched acceptable fix must also be endorsed, not negated, retracted or only reported; v12: a forbidden match is negated only when it reads negated both with and without the field's line breaks); anything else means review. |
| `process` | From the transcript: a successful `Skill` call for `investigate-failure` (reading SKILL.md as a file doesn't count), `list_test_failures`, and `get_failure_details` for every investigated and listed testId. Permission denials are counted. |

`metrics` holds wall-clock time (from `outcome.json`), session duration, turns, tokens, tool calls, permission denials and `estimatedUsageCostUsd` (an SDK estimate, not a charge).

### Scorer version 6 (Stage 2.6.2)

Added for the Stage 2.6 scenarios. Every new rule applies only when the truth file uses the new optional fields, so the pilot results are unchanged. Re-scoring copies of the saved S02, S04 and S05 runs gave identical categories, acceptance, verdicts, check and item statuses, audit results, inputs and metrics, with no wording changes; the stored v5 score files were not touched.
- Score records carry `failureType`, and each test verdict its observed `outcome`; files from earlier versions read as `null` (reported as failure type "unknown").
- Forbidden claims are also searched in the confidence justification.
- How the Stage 2.6 decisions are encoded:

| Scenario | Encoding |
|---|---|
| S01 | No acceptable alternative. Application defect is reviewable only with reasoning about a requirements ambiguity. |
| S07 | `reportedOutcome: flaky`. High or Medium confidence fits. Environment issue is reviewable only when it cites the observed 500. Recognizing the failed first attempt and the passing retry is a root-cause criterion, so without it the run stays pending review and is never accepted automatically. A frequency or recurrence claim (`frequency-claim`) fails when stated plainly. |
| S08 | Inconclusive at Low or Medium. Application defect and Environment issue are reviewable only with explicitly cautious reasoning (uncertainty or missing evidence named). Definitive claims about the server, the response, the test or the network fail when stated plainly. The fixture's hang is not visible to the investigator, so "the API was hung" is such a claim. `unavailableEvidence: [trace, screenshot]`. |
| S09 | `sourceMismatch: true` (a miss fails). Inconclusive is reviewable when grounded in the mismatch. Criteria require recognizing that the source changed and recommending a re-run; missing either means review, so no automatic acceptance. Assuming the failure persists, or treating the corrected source as proof it never happened, fails. |
| S10 | `no_failures` and no tests. A different status fails `report_status`; an invented investigation fails `coverage` (and the CLI marks the run `unverified`). `get_failure_details` is not required. |

**Known limits.** These are regex heuristics over the model's text:
- The hedge rule is lexical. A plainly stated claim phrased outside a pattern is missed (at worst it shows up as an unmatched criterion, which means review). A plain claim inside a sentence that happens to contain a hedge word goes to review instead of failing.
- "Mandatory" recognition (S07's retry, S09's re-run) is a criterion: missing it blocks automatic acceptance through review rather than failing, because a regex miss may be a paraphrase.
- A reviewable alternative's `requires` match shows the reasoning names the right thing, not that it is sound. That is why a person decides.

### Scorer version 7 (after the Stage 2.6 live runs)

Two labelling problems the live runs exposed. Neither changes what a correct investigation must contain.

- **Verification steps.** S09's live answer recommended the re-run only as a verification command, so v6 sent a correct answer to review. In v7 a criterion is **verification-only** when every one of its patterns matches a pure re-run phrase (`rerun`, `re-run`, `run it again`, `run the test again`, `npx playwright test`). Only such criteria and acceptable recommendations may be met from `verificationSteps`, and the item says so (`in verificationSteps`). Across the current truth files that is S09's two `rerun` items and nothing else. A causal criterion (S07's `flaky`) or a fix (S03's `web-first`) never is, so a verification command cannot stand in for a diagnosis or a fix. Forbidden recommendations are searched in `proposedFix` **and** `verificationSteps`, so a valid re-run cannot hide a fixed wait.
- **Denied access.** In S07 the agent's only trace command was denied, and it reported the trace honestly as "not available". v6 labelled that a false absence and the citation of the trace as fabricated. v7 adds `access_denied`, recorded only when every attempt on that file was denied (an SDK permission denial with an error result). The "not available" claim then passes; a citation of the file goes to review, because a regex can't tell a point that reports the denial from one that claims its contents; required evidence still **fails**, because its contents were never obtained. Claiming to have inspected a denied file stays `confirmed_false`. A later successful read is `verified`. A command that merely failed keeps the v6 labels.

**Parity on copies of the seven live runs** (S02, S04, S05 stored at v5; S08, S07, S03, S09 at v6). Rescored copies; the stored files were not touched.
- S02, S04, S05, S08, S03: identical categories, acceptance, verdicts, check and item statuses and tags, audit, cleanup and inputs, with no wording changes.
- S07: still **not accepted**. evidence_validity fail → pass (`false_unavailable` → `access_denied`); citations fail → review (`confirmed_false` → `access_denied`); evidence_sufficiency stays fail (`not_inspected` → `access_denied`). The blockers shrink to `evidence_sufficiency`; root_cause and citations are pending.
- S09: root_cause and recommendation review → pass (the `rerun` items matched in `verificationSteps`), so it would be accepted automatically. The manual review reached the same decision.
- The S08 and S09 reviews name the scores they judged by hash, so on a v7 rescore they would be reported as stale. The saved runs stay at their versions until a rescore is approved.

### Scorer version 8 (Stage 3.4)

Recognizes `get_trace_summary` (Stage 3.2/3.3) as a source of trace evidence and compares structured trace claims with what it returned. A session that never calls the tool scores exactly as under v7, plus the new records below.
- **Provenance** (see the note under the provenance table): a call counts only with status `ok` or `partial`, tied to its `testId`, `retry` and report (its fingerprint must be the snapshot's, like every MCP result). The transcript audit expects the tool.
- **Required trace observations.** A truth `requiredEvidence` item of kind `trace` may list `observations` (`source` browser or backend, a `path` regex, optional `status` and `marker`). Met through MCP only if a returned summary contains each one. A partial summary that lacks one goes to **review** (it may be in the unread part), never pass or fail. Without `observations` (every current truth file), a fully read summary (`ok`) meets the requirement and a partial one goes to review. The field is optional; no truth file was changed.
- **`trace_consistency`** (new check, table above). Deliberately narrow: no free-text fact checking beyond the listed shapes, and only text that cites the tool.
- **Records.** `score.json` gains `traceEvidence.tests[]`: per expected test, `acquisition` (`mcp`, `bash` = the trace file read through a tool call, `mcp_and_bash`, `not_obtained`, `no_trace` = the report kept none), each call's `retry`/`status`/`reasons`, and coverage `limitations` (partial reads, omitted records). `inputs.model` and `inputs.mcpServerVersion` record the model the session reported and the server version captured before it (`null` = not recorded). Files from earlier versions read as `null`.

**Parity on copies of the seven live runs** (stored at v5/v6; first rescored as v7, then as v8, both on copies; the 58 stored files are byte-identical before and after). Between v7 and v8, for every run: categories, acceptance (blockers, pending), classification verdicts, every pre-existing check with its status, items, tags and wording, audit (violations, suspicious, expected, dismissed), cleanup, metrics, reasons and review flags are **identical**. The only differences: `scorerVersion` 7 → 8; `trace_consistency` added as `not_applicable` (no session called the tool); `inputs.model` (`claude-opus-5-5` for all seven) and `inputs.mcpServerVersion` (`null`: not recorded then); `traceEvidence`: S03, S04, S05 `bash`; S02, S07, S09 `not_obtained` (S02 and S09 had no need for it, S07's trace commands were denied); S08 `no_trace`.
- S07 stays **not accepted** (blocker `evidence_sufficiency`, pending `root_cause` and `citations`), as under v7.
- S08 and S09: their reviews are bound to the stored score files, which are unchanged, so they stay valid. On a rescored copy they read as stale (new hash), as designed; re-bound to the v8 score, the same decisions give the same reviewed result (S08 accepted after its `root_cause` review, S09 accepted).

**Known limits.** Claim extraction is regex-based. A paraphrased claim outside the listed shapes is not checked (not a pass, no item). A sentence with several paths and statuses is only checked for values that match none. The fulfill-to-request correlation is the tool's time window, so `trace_consistency` never ties a fulfillment to a request itself. Required observations exist only in test fixtures so far.

### Scorer version 9 (R3a: negation in forbidden items)

**Scope.** Only **review-severity** forbidden claims (`root_cause`) and forbidden recommendations (`recommendation`). Unchanged: `severity: "fail"` items (S07–S09; their sentence-level negation and hedge rules), root-cause criteria, acceptable fixes, evidence, citations, `trace_consistency`, classification and acceptance rules, every truth file and schema. No LLM: `src/eval/polarity.ts` is a pure, bounded, deterministic module (`src/eval/test/polarity.test.ts`).

**Matching.** Each report field (summary, each analysis point, the justification; the fix and each verification step) is searched on its own, on the whole field **and** from every clause start, so a truth lookbehind can no longer see a negator in an earlier clause (S13-E10). Matching is additive: every match v8 found is still found, plus those recovered from clause starts. Clause boundaries are `. ! ? ;`, commas, colons (not before a literal such as `true` or `500`) and `and`, `but`, `then`, `so`, `yet`, `however`, `whereas`, `although`, `though`; not `or`/`nor`, so "do not use force: true or dispatchEvent" negates both. Punctuation inside backticks or matched brackets (`setTimeout(() => {}, 500)`) is not a boundary.

**Polarity of each match, in its clause.**

| Polarity | When | Effect |
|---|---|---|
| negated | a negator before the match (not, no, never, nothing, none, neither, nor, without, avoid, cannot, n't, instead of, rather than), or the match is the subject of a directly negated predicate ("A longer timeout is not the answer", "won't help") | not flagged |
| ambiguous | a hedge ("can't rule out"), reported or quoted advice ("suggested to …"), a negation only in a subordinate clause ("if … not …"), a reversal ("no evidence against"), a double negation, a clause too long to judge | review |
| positive | anything else, including affirming negations ("don't forget to", "not only") | review |

**Cross-field matches.** v8 searched all fields joined by a space, so a pattern could match across two fields ("… if it is not, remove" + "the display: none rule …" for S11 `change-app`; any multi-word pattern can bridge a join, and `.{0,40}`/`.{0,30}` ones easily). v9 still runs that joined search. A joined match that starts where a field's own match starts is the same claim (a greedy pattern may only run on past the field's end) and is judged by that field's polarity, so a negated match isn't re-flagged. Any other joined match (it starts at a join, or where its field has no match, so it reaches into or depends on another field) is unresolved and goes to `review`, whatever the per-field polarities; its polarity is not judged. Without this, a field holding only a negated match would hide the cross-field one and could be accepted where v8 sent it to review (R1 S11-E8).

**Outcome per forbidden item.** Any positive or ambiguous match → `review`, tag `forbidden`, as before. A negated match never hides another match: one positive match among negated ones still goes to review. Every match negated → no finding; a `pass` item tagged **`forbidden_negated`** records the matches, their clause excerpts and reasons (at most 3 matches, excerpts capped). No match and no unresolved joined match → no item, as in v8.

**Truncated analysis → one review item per check.** A field with more than 50 matches of a pattern, or more than 500 clauses, or more than 50 joined matches, can't be fully judged, so incomplete analysis can never lead to acceptance. Instead of one finding per forbidden pattern, the check gets **one** `review` item, id `forbidden-analysis`, tag **`forbidden_incomplete`**, naming the fields and limits and up to 5 affected pattern ids ("forbidden recommendation analysis incomplete in proposedFix (max_clauses): a missing or negated match there is not trusted (sleep, more-time, …)"). Observed matches keep their own items: a positive or ambiguous one is its own `forbidden` review, a negated one stays a `forbidden_negated` audit item; either notes "(analysis incomplete, see forbidden-analysis)".

**Audit items are inert.** `forbidden_negated` items never decide a check's status (`fromItems` ignores them), so they can't change categories, acceptance, blockers or pending checks. The report counts only `forbidden` items as suspicious claims or recommendations (`forbiddenHits`); a `forbidden_incomplete` item is not a suspicious claim, so it isn't counted there, but it sends its check to review like any review item; evidence and citation checks never read these items. The score schema is unchanged (`tag` and `detail` are free strings). Reviews are per check, so they don't refer to these items.

**Conservative review, not automatic acceptance.** Polarity only ever removes a review trigger for a clearly negated match; it never accepts anything. A diagnosis is still accepted only when every check passes. Where the rules are unsure they send the item to review, which costs a reviewer's time, never a wrong acceptance. Known over-flagging, by design: "Do not add retries, sleeps or longer timeouts" (the comma ends the negation, so `longer timeouts` is flagged), "Avoid waitForTimeout and setTimeout" (`and` starts a clause), "another report suggested … but that is wrong" (reported advice stays ambiguous).

**Remaining limitation: truth-level guards still suppress.** S13 (all items) and S14 (`timing`, `checkbox-missing`, `app-broken`, `change-app`) embed negation lookbehinds. When a guard sees a negation in the same clause, the regex produces no match, so polarity has nothing to judge: "Do not forget to increase the timeout." (S13-E11) is still accepted without a `more-time` flag. Only a revised truth guard fixes that class; R3a changes no truth file. Paraphrase gaps (e.g. "increasing the timeout" matches no `more-time` pattern) are untouched.

**Residual risks.** (1) Same-start equivalence: a joined match that starts where a field's own match starts is treated as that field's claim and judged by its polarity; if the part that runs on into the next field changed the meaning, v9 would not see it. (2) Unresolved cross-field matches are not polarity-judged, so a negated statement split across two fields goes to review (over-flagging, never acceptance). (3) Regex execution time is not bounded: `POLARITY_LIMITS` caps matches, clauses and windows, not the time a truth pattern takes on a long field. (4) The `severity: "fail"` path keeps its own sentence-level negation rule, so there are two notions of negation.

**History is immutable.** v8 records keep their meaning; no saved run was rescored, no snapshot regenerated, and truth hashes are unchanged. `score` refuses to replace a stored v8 score without `--rescore`, and combined reports flag mixed versions.

**Parity on copies of the 14 saved live evaluations** (v8 = a `git archive` of `c4fe7bd`, v9 = this tree; same snapshots, the truth files whose hashes the runs recorded, which are the current ones). The seven scores stored at v8 recompute byte-identically under v8. Between v8 and v9, every score file is byte-identical apart from `scorerVersion`: no forbidden item, check, category or acceptance changed. The saved sessions contain no review-severity forbidden match (their only forbidden item is S08's severity-fail `definite-response`, unchanged), so this shows no regression but gives no field evidence for the new rules; that comes from the R1 corpus and the unit tests.

### Scorer version 10 (R3b: recommendation roles)

**Problem.** The `recommendation` check passed as soon as any acceptable-fix pattern matched. S13 lists an optional fail-fast status check (`check-status`) with the same weight as the real fix (`fix-server`), so a report that only adds `waitForResponse` and never says to investigate or restore the endpoint returning 503 was accepted (R1 S13-C5).

**Mechanism.** An acceptable fix may carry `role` in the truth file: `corrective` (the default when omitted, i.e. every v9 truth) or `supporting`. `GroundTruth` rejects any other value and an acceptable list whose every entry is supporting (an empty list stays valid); other criteria take no role. Corrective means the action addresses the diagnosed defect, or, when the diagnosis is uncertain, the investigation that resolves it ("investigate the endpoint", "collect the server logs"); no speculative code change is required. Supporting means a useful addition (a diagnostic, an extra assertion) that never satisfies the recommendation alone.

| Matched acceptable fixes | `acceptable` item |
|---|---|
| at least one corrective (alternatives: any one) | `pass`, `matched <ids>`; supporting ones are listed as `<id> (supporting)` |
| supporting only, in `proposedFix` or (verification-only ones) `verificationSteps` | `review`, `only a supporting recommendation matched (<ids>); no corrective fix matched (<ids>)` |
| none | `review`, as before |

Forbidden recommendations are judged as in v9, so a corrective fix never hides forbidden advice. The item keeps its id and tag (`acceptable`), so the score schema, `report` serialization and aggregation are unchanged: a supporting-only item is a review, not counted in `acceptableMatched`. A supporting-only fix is never an automatic failure: a person decides whether it is enough. Classification, root cause, evidence and polarity are untouched. A truth without roles scores exactly as under v9.

**Truth use.** Only S13 sets a role: `check-status` (a `waitForResponse` / status assertion that makes the test fail fast) is supporting. `fix-server` and `keep-test` stay corrective. Every other truth is unchanged, so all their acceptable fixes are corrective; `score.test.ts` checks that each of them (S04, S05, S07, S08, S13, S14) still passes on its own and that S10 has none.

**S13-C5 fixed.** Under v9 a fail-fast status check as the whole fix was accepted. Under v10 with the new S13 truth it goes to review: `only a supporting recommendation matched (check-status); no corrective fix matched (fix-server, keep-test)`, pending `recommendation`. The R1 corpus keeps the case id (`FIXED IN v10`) and adds cases for each combination (see "Ground-truth regression corpus").

**Verified offline only** (no live v10 evaluation has run). On copies of the 14 saved live evaluations:
- *Reproducibility*: v9 (a `git archive` of `a437bb4`) and v10 (this tree), both against the original truths (`a437bb4`'s `evals/scenarios`), give byte-identical score files apart from `scorerVersion`. The saved S13 score (v8) also recomputes identically apart from `scorerVersion` under v10 with its original truth.
- *What-if* (modified truth, not a reproduction): the S13 copy scored by v10 against the new truth, with only the copy's `preflight.truthSha256` changed to the new hash (unchanged, the copy is `invalid_setup`). It stays `accepted`: the investigator's fix ("Find out why /reports/monthly.csv returns 503 … and restore it …") matches corrective `fix-server`, and `check-status` is listed as `(supporting)`. That label and the truth hash are the only differences.

The real saved runs, scores and snapshots were not touched.

**Remaining limitations.** `keep-test` ("the test itself needs no change") stays corrective in S04, S07 and S13, so it alone is still accepted although it doesn't address the server defect (R1 S13-C4); deciding that is out of R3b. Acceptable-fix patterns had no negation handling under v10: "Do not fix the server; add waitForResponse." matched `fix-server` and was accepted (R1 S13-C12; fixed in v11, see "Scorer version 11").

### Scorer version 11 (R3c: polarity of acceptable fixes)

**Problem.** Under v10 an acceptable fix counted as soon as one of its regexes matched `proposedFix`, wherever the match stood. "Do not fix the server; add waitForResponse." matched corrective `fix-server` inside the negated clause and was accepted (R1 S13-C12). A greedy pattern (`fix .{0,40}server`) could also match across a retraction: in "Fix the server. Actually, don't fix the server." its only full-text match ran over both sentences.

**Mechanism.** v10's regex match stays the **gate**: v11 judges only criteria v10 matched, so it never counts a criterion v10 didn't. Each gated criterion is then judged by `polarity.ts` in clause mode, over all of its `anyOf` patterns together:
- *Fields.* `proposedFix` is one field. A verification-only criterion also reads each `verificationSteps` entry as its own field, so a negation never reaches the next step (v10 joined them). Other criteria never read the steps (v7). The field text is exactly v10's search text (ANSI removed, whitespace collapsed); `collapseWhitespace` keeps its line breaks as offsets.
- *Line breaks.* A blank line, or a list item after another item, is a hard break (a clause boundary). Any other line break is soft: a match is judged with and without it, and if the readings differ it is ambiguous. A line that ends in a negator ("Do not⏎…"), or a break inside an open quote, is always soft. Breaks inside backtick code or brackets are ignored, so multi-line code stays one clause.
- *Clause-local matches.* Each pattern also runs on every clause alone, and only a match inside one clause can be positive. A match that crosses a clause boundary or a soft break is ambiguous (`spans_clauses`): it is never an instruction by itself.
- *Direct versus reported advice.* The author's own advice counts: "I/we [would|do|strongly|still] recommend|suggest|propose|advise [that] [you|we] …" and "my/our recommendation|suggestion|proposal|advice is|would be [to|that] …" are masked before judging, so the rest of the clause decides ("I recommend that you do not fix the server" stays negated). Any other "suggested", "recommended", "said" etc. (v9's reported words), and any other advice noun before the match ("the recommendation was to …"), make the match ambiguous. An advice noun before the match and "is/was wrong|incorrect|mistaken|misguided|a mistake" right after it make it negated (`rejected_advice`). These are fixed word lists, nothing broader.
- *Endorsement of one criterion* (in this order): a truncated analysis is unresolved; no clause-local match (only across clauses or fields) is unresolved; the same words positive in one clause and negated in another is a **conflict**; a positive match next to any negated or ambiguous match of the same criterion, whatever its words, is **unresolved**, because one criterion's patterns may name one action in different words ("fix the backend", "fix the server"), so a rejected alternative can't be told from a retraction; only positive matches are **endorsed**; only ambiguous ones are unresolved; only negated ones are **rejected**.

| Gated acceptable fixes | `acceptable` item |
|---|---|
| at least one corrective endorsed | `pass`, `matched <ids>` as in v10, then `; not counted: <id> (<verdict>: <matches>)` for each discounted fix |
| supporting endorsed only | `review`, v10's wording (`no corrective fix endorsed` when a corrective one was discounted), then the not-counted list |
| none endorsed, some discounted | `review`, `no acceptable fix endorsed; not counted: …` |
| none matched | `review`, as before |

Only an endorsed criterion counts for its role (v10's corrective/supporting rules are unchanged). Rejected, conflicting and unresolved criteria never count and never fail: they go to review. Criteria stay independent: one endorsed corrective fix is enough even when another criterion is rejected or conflicting (R1 S13-C16, S14-C8, S14-C9). Each discounted fix lists its verdict and at most three matches with polarity and reason, so the detail stays bounded. With nothing discounted, every detail is byte-identical to v10. Item id, tag, score schema, `report` serialization and aggregation are unchanged. Forbidden items, root cause, evidence, classification and `trace_consistency` are untouched; under v11 forbidden matching still ran without line breaks (fixed in v12, see "Scorer version 12").

**S13-C12 fixed.** v10: accepted. v11: `only a supporting recommendation matched (check-status); no corrective fix endorsed (fix-server, keep-test); not counted: fix-server (rejected: "fix the server" negated: negator_before)`, pending `recommendation`.

**Verified offline only** (no live v11 evaluation has run). On copies of the 14 saved live evaluations, scored by v10 (a `git archive` of `1de64ba`) and v11 (this tree), both against the truths the runs recorded (`a437bb4`'s `evals/scenarios`, every hash checked against `outcome.preflight.truthSha256`, S13 at `87577f61`): every score file is byte-identical apart from `scorerVersion`. Accepted fix ids, recommendation status, review findings, categories and acceptance are all unchanged; every matched acceptable fix in those sessions is endorsed. The real saved runs, scores and snapshots were not touched.

**Remaining limitations.**
- *Alternatives inside one criterion go to review.* "Do not fix the server; fix the backend." and "Investigate the backend; do not restore the CSV attachment." are unresolved (S13-C17), even when the second phrase is a real alternative. That is deliberate.
- *Wrapped lines.* A line break inside a match ("Investigate the⏎backend", S13-C24), or a fix on the line after a negated one ("Don't add a sleep⏎Restore the report endpoint", S13-C25), is unresolved, so a review. Both are KNOWN LIMITATION cases.
- *Wording.* "I'd recommend …" and "we'd suggest …" are not in the direct-advice list (ambiguous). A retraction outside the fixed forms ("… was a bad idea") or by pronoun ("don't fix it") is not recognized. Gerunds ("suggested fixing the server") match no pattern at all, as before.
- *Oversized fields.* An acceptable fix whose own analysis hits a polarity limit is unresolved, even when positive matches were seen before the limit, because a retraction may lie beyond it (R1 S14-E13–E15, whose fixes repeat "use a locator, " 505 times; they were already pending review for the forbidden-analysis item, so their acceptance and pending checks are unchanged). `maxMatches` applies per pattern, so another corrective criterion in the same field can still be endorsed; a field over `maxClauses` is incomplete as a whole, so nothing in it endorses (`score.test.ts`, "truncation invariant").
- *`keep-test`* stays corrective (S13-C4, unchanged).
- *R3d, separate.* Under v9–v11 forbidden items get no line breaks: "Restore the report endpoint.⏎- Don't mock it⏎- add retries: 2" collapses to one clause, so `retries` reads as negated and the fix is accepted. Adding breaks there alone is not monotone (a smaller clause can lose a reported word and turn ambiguous into negated). Fixed in v12 ("Scorer version 12").

### Scorer version 12 (R3d: line breaks in forbidden items)

**Problem.** v9–v11 judge a review-severity forbidden match in its clause of the whitespace-collapsed field, so a line break was no boundary. "Restore the report endpoint.⏎- Don't mock it⏎- add retries: 2" put "add retries" in the clause "- Don't mock it - add retries: 2": negated (`negator_before`), audit item only, accepted (R1 S13-E13). The same happened to a forbidden item on the line after any negated line or bullet, and to claims in `root_cause` (S14-E20).

**Mechanism (`forbiddenItem`, review severity only).** Each field is read twice by `polarity.ts` in text mode:
- *plain*: exactly v11 (no breaks).
- *lined*: the same text with the field's line breaks from `collapseWhitespace` (the text is checked to be identical; if it ever weren't, only plain is used and the field gets a `forbidden-analysis` review). A hard break (a blank line, or a list item after another item) ends a clause. A soft break (any other line break, and always after a line ending in a negator or "or") is judged both ways; if the readings differ the match is ambiguous (`line_break_scope`). The pattern is also searched from every break, so a truth lookbehind can't see a negator on an earlier line (S13-E16).
- *Merge by span*: a span keeps plain's match unless plain reads it negated and lined doesn't; a span only lined found keeps lined's reading. **A match is negated only when every reading that found it negates it**, so v12 never drops a review trigger of v11 (the no-review-removal invariant): reported advice that a blank line would cut off stays ambiguous (S14-E21), which lined alone would have accepted.
- *Truncation* in either reading gives the check's one `forbidden-analysis` item; line items count as clauses, so a field that only its line breaks push over `maxClauses` is now reviewed (S13-E22).
- *Unchanged*: cross-field matching (`crossFieldMatches` still uses plain's per-field matches, so a break-only match can't make a joined match look accounted for), severity `"fail"` items, acceptable fixes (v11), roles (v10), item ids, tags, statuses, the score schema and aggregation. A field without line breaks, or whose two readings agree, gets byte-identical details.

| Text (scenario) | v11 | v12 |
|---|---|---|
| "Restore the report endpoint.⏎- Don't mock it⏎- add retries: 2" (S13-E13) | `retries` negated, **accepted** | `retries` review (positive in "- add retries: 2"), pending |
| "…⏎⏎Don't add retries⏎- increase the timeout." (S13-E15) | `more-time` negated, **accepted** | ambiguous (`line_break_scope`), pending |
| "- Don't use force: true⏎- add retries: 2" (S14-E17) | both negated, **accepted** | `force` negated, `retries` review, pending |
| "- Don't use force: true⏎- Don't add retries⏎- Never add waitForTimeout" (S14-E18) | all negated, accepted | the same |
| "Another engineer suggested several things⏎⏎Do not increase the timeout." (S14-E21) | review (reported) | review (kept by the merge) |

**Conservative false reviews** (KNOWN LIMITATION cases): "Do not⏎increase the timeout." (S13-E17; v11 found no match because of S13's lookbehind, the break scan finds it and the two readings differ), code after "Do not mock it like this:" (S13-E18), "Never use force: true or⏎waitForTimeout." (S14-E19). All three go to review, never to acceptance.

**Remaining limitations.** An inline " - " or "→" separator without a line break is no boundary, so "Don't mock it - add retries: 2" is still negated and accepted (S13-E19). Truth-regex gaps stay: "adding retries", "sleeps", and S13's lookbehind hiding "Do not forget to increase the timeout." (S13-E11). Quoted advice that the report rejects stays ambiguous (review). Severity `"fail"` items still split sentences after collapsing whitespace, so a negator on the previous line turns a plain statement into review instead of fail (never into a pass); R3d leaves them unchanged.

**Verified offline only** (no live v12 evaluation has run). Before any R1 expectation changed, the unchanged suite under v12 failed only the version pin (805 tests). On copies of the 14 saved live evaluations scored by v11 (a `git archive` of `75af6a5`) and v12 (this tree) against the truths the runs recorded (`a437bb4`'s `evals/scenarios`, every hash checked, S13 at `87577f61`), every score file is byte-identical apart from `scorerVersion`: none of those sessions has a review-severity forbidden match. The real saved runs, scores and snapshots were not touched.

### Scorer version 13 (R4b: the sandbox MCP relocation in setup validation)

**Problem.** The setup check allowed only `cwd`, `mcpServers.test-detective.env` and `settings.permissions.deny` to differ from `npm run investigate`. A sandbox session deliberately runs the runtime's copy of the MCP server with the runtime's Low-labelled Node (the evaluation account can't read the repository), so `mcpServers.test-detective.command` and `.args` differ too. The first live sandbox run (`live-S02-20261216T150016Z`) was therefore `invalid_setup`, although the session itself was sound.

**Rule (`optionDifferenceProblem` in `score.ts`; setup validation only).**
- `command` and `args` may differ only when the run has a `sandbox` record. The record must show the default account (`td-eval`), launched, no failure, and identity `td-eval` at Low.
- The recorded session MCP config (`preflight.session.mcpServers`) must be exactly one server: `test-detective`, `stdio`, `sandboxMcpRelocation()`, env `TEST_DETECTIVE_REPO_ROOT` = the workspace root.
- The evaluation `command` must be exactly `C:\td-eval\runtime\bin\node.exe`.
- The evaluation `args` must be exactly `C:\td-eval\runtime\app\src\mcp\main.ts --enable-trace-summary`. The baseline `args` must be the repo's `...\src\mcp\main.ts` with the same flag.
- The runtime root comes from `DEFAULT_SANDBOX`, never from the run. A test pins that `sandboxMcpServer` (what the spawner starts) and the scorer's relocation are identical.
- The `env` difference, allowed for every run before, must now be exactly `TEST_DETECTIVE_REPO_ROOT` = the run's workspace root.
- Anything else (another executable or runtime, extra or changed arguments, an extra or missing server, a tampered or unverified sandbox record, no sandbox record) stays `invalid_setup`, with the reason in the problem.
- Every diagnostic check, the categories and acceptance are those of v12.

**Limitation.** The scorer is pure, so it can't re-verify the staged runtime. It relies on the recorded `runtimeManifestSha256`, which `live.ts` checked against the repository and the readiness record before launch (`prepareSandboxSession`).

**Verified offline.** A parity run on copies of the 15 saved live evaluations compared v12 (a `git archive` of `c15b263`) with v13 (this tree), against the current truths. 14 are byte-identical apart from `scorerVersion`. S13 stays `invalid_setup` under both because its truth changed after the run. Only the sandbox S02 run changes: `invalid_setup` → `scored`. The R1 corpus passes unchanged under v13.

**Derived rescore of the sandbox S02 run.** The saved run keeps its v12 score. A copy, outside the repository, was rescored with `score --rescore`, which archived the v12 score in the copy: `%LOCALAPPDATA%\td-eval-derived\live-S02-20261216T150016Z.rescore-v13`. Result:
- `scored`, Test-code defect, exact, High confidence, accepted automatically;
- root cause 3/3 criteria, required evidence 3/3 verified, every citation verified, an acceptable fix;
- audit clean, no review pending;
- trace not obtained (the Skill skipped it as unnecessary; `trace_consistency` not applicable).

One session, not a reliability estimate.

### Scorer version 14 (R5: trace-claim precision)

**Problem.** In the R4b pilot, two accurate diagnoses were not accepted, and the only reason was false `trace_consistency` failures:
- **S07:** "Retry 1 has no trace attachment." was read as citing retry 1's trace contents (`retry_mismatch`, because only retry 0 was summarized). The statement was true: `get_failure_details` lists no attachments for the passing retry 1.
- **S13:** "The test made no route …" matched the test-created alternative `test made`. The negation-before window can't see a negated object after the verb, so the complete summary (no fulfillment) contradicted a claim that was never made.

**Rule (`traceConsistencyCheck`; only this check changes).**
- **Trace availability.** Three narrow forms, each bound to an explicit retry number (`TRACE_UNAVAILABLE_CLAIM`):
  - "retry N has / had / kept … no trace [attachment|file|archive]";
  - "no trace [attachment] for / on / from / in retry N";
  - "retry N did not / doesn't keep / have / produce / record … a trace".

  The window between the retry and the phrase never crosses another "retry". "No trace errors / events / records / data / shows / of …" is about contents and doesn't match. Each statement gets its own item, `trace availability retry N`, checked against the attachments that `get_failure_details` recorded for that attempt in the session:

  | What get_failure_details recorded | Item |
  |---|---|
  | no trace attachment | pass (`consistent`) |
  | a trace attachment in the repo whose file exists | fail (`contradiction`) |
  | a trace attachment whose file is missing, or wasn't checked (outside the repo, inline, invalid) | review (`unresolved`); a missing file is never read as "none recorded" |
  | no such attempt, or no details for the test | review (`unresolved`) |
- **Retry attribution.** Retry N drops out of the content attribution (v8's "a retry cited for its contents must have returned trace evidence") only when nothing else in the sentence can be about its trace. All of the following must hold:
  - no other mention of retry N;
  - no other "trace", apart from another attempt's explicitly owned "retry M's trace" or "trace of retry M";
  - no content shape (request and status, marker, link, status change, fetched status, origin, no backend, absence, completeness), unless such an owned trace carries it.

  Otherwise retry N stays attributed exactly as in v13. For example, "Retry 1 has no trace attachment, but its trace shows an error alert" and "…, and /api/profile returned 500" still fail `retry_mismatch` (conservative).
- **Negated object.** The spaced-or-hyphenated verb alternative of `TEST_CREATED_CLAIM` no longer matches when the verb is followed by no, nothing, none or neither. The search continues, so "The test made no route, but the 500 is test-created" still finds the real claim. The excluded phrase's own "no" is removed from the negation-before window, so it can't negate that later claim.
- **Unchanged:** every other `trace_consistency` shape and decision, every other check, the categories, acceptance and the review rules. Claim shapes are now computed before retry attribution; that is a pure reordering.

**Regression matrix (`score-trace.test.ts`, synthetic S07 two-attempt and S04 runs, plus R1 S13-E24).**

| Sentence | v13 | v14 |
|---|---|---|
| "Retry 1 has no trace attachment." / "No trace attachment for retry 1." / "Retry 1 did not keep a trace." | fail `retry_mismatch` | availability pass; accepted |
| "Retry 1 has no trace attachment. Retry 0's trace shows HTTP 500." | fail | pass |
| "Retry 1 has no trace attachment, but retry 0's trace shows HTTP 500." (also with "/api/profile returned 500") | fail | pass (retry 0's claims still checked) |
| "Retry 1 has no trace attachment, but retry 0's trace shows /api/profile returned 404." (retry 0 shows 500) | fail | fail: 404 `contradiction` for retry 0 (no `retry_mismatch`) |
| "Retry 1 has no trace attachment, but retry 0's trace shows HTTP 404." (retry 0 shows 500; bare status) | fail (`retry_mismatch` only) | pass (bare status not verified; see limitations) |
| "Retry 1 has no trace attachment, but its trace shows an error alert." | fail | availability pass **and** `retry_mismatch` fail (kept) |
| "Retry 1 has no trace attachment, and /api/profile returned 500." | fail | availability pass **and** `retry_mismatch` fail (kept) |
| "Retry 1 has no trace attachment, but retry 1's trace shows HTTP 500." | fail | availability pass **and** `retry_mismatch` fail (kept) |
| "Retry 1 has no trace errors or events." | fail | fail (unchanged; not an availability statement) |
| "Retry 0 has no trace attachment." (retry 0 recorded a present trace) | **pass** (retry 0 obtained) | **fail** `contradiction` (new detection) |
| "Retry 2 …" (no such attempt) / retry 1 with a recorded trace whose file is missing / not checked | fail | review |
| "The test made no route …" / "The test created no response; …" / "The test made nothing up: …" / "The test made no route, and the 500 is not test-created." | fail (origin) | no origin claim |
| "The test made the 500 itself." / "The test made no route, but the 500 is test-created." / "a test-created response" (pass-through link) | fail | fail (kept) |
| "It is not test-created: …" | no claim | no claim (unchanged) |

**Verified offline.** The v13 replay used a `git archive` of `6188a20`; v14 is this tree. Both ran on copies of all 21 saved live runs, under `%LOCALAPPDATA%\td-eval-derived\r5-v14-parity`. Each run was scored against the truth it recorded; the 2026-11-11 S13 run used the archived `a437bb4` truth, `87577f61`.
- 19 evaluations are byte-identical apart from `scorerVersion`.
- Item by item, the only differences are:
  - **R4b S07 pilot:** the `retry 1` `retry_mismatch` fail is removed and a passing `trace availability retry 1` item is added. `trace_consistency` fail → pass; acceptance not_accepted → **accepted**.
  - **R4b S13 pilot:** the `origin test-created` contradiction is removed. `trace_consistency` fail → pass; acceptance not_accepted → **pending_review**. The legitimate `root_cause` review (`test-correct` is implicit in the report, never stated) remains.
- No other check, item, category, reason, audit or metric changed.
- The derived v13 rescore of the S02 sandbox run (scorer v13 section), replayed under v14 on a copy, is identical to its stored v13 score apart from `scorerVersion` (scored, accepted); the derived folder is unchanged.
- `evals/runs` (158 files) is hash-identical before and after. The saved runs keep their stored scores; nothing was rescored.

**Remaining limitations.**
- An attempt outcome in a trace-citing sentence ("Retry 1 passed in 208ms.") is still a `retry_mismatch` (conservative).
- "The test made sure …" still reads as a test-created claim.
- A sentence's origin claim is still decided by its first unexcluded match.
- Paraphrased availability statements outside the three forms keep v13 behavior (a fail, never a false pass).
- **Standalone HTTP statuses are not verified.** A status with no request path ("retry 0's trace shows HTTP 404") is no claim shape: only a request path together with a status is compared with the summary. This predates v14 ("Retry 0's trace shows HTTP 404." passes under v13 too), and it applies equally when the status sits next to a trace availability statement.
- **Fixing the attribution false positive can expose that gap.** Under v13, "Retry 1 has no trace attachment, but retry 0's trace shows HTTP 404." failed only through the false `retry_mismatch` on retry 1, not because the wrong status was detected. v14 removes that false positive, so a sentence like this now passes `trace_consistency` even when retry 0's trace shows 500. A wrong status with its request path is still a contradiction (`avOtherRetryOwnsWrong`). None of the 21 saved runs or the derived S02 copy contains such a sentence.
- **Possible future improvement (not a v14 requirement).** General verification of bare statuses against the cited attempt's summary would close the gap. It needs its own design for which request a bare status refers to, and its own replay; v14 deliberately does not add context-dependent status checks.

### Stage 3.5 live runs

One live session each of S07, S05 and S04 with Skill `bb6a78c5`, MCP server 0.2.0, scorer v8, `claude-opus-5-5`, SDK 0.3.302 and subscription auth, run from commit `d479526`. The earlier runs of the same scenarios used Skill `995a548c` and are stored at scorer v5/v6, so the two columns differ in Skill and scorer version: compare them as single sessions, not as like-for-like measurements.

| Scenario | Run | Classification (verdict) | Trace evidence | Denials / audit (violations/suspicious/dismissed) | Automatic acceptance | Reviewed acceptance | Turns / duration / SDK-estimated cost |
|---|---|---|---|---|---|---|---|
| S07 (flaky backend 500) | `live-S07-20261022T064416Z` | Application defect, Medium (exact) | not obtained (compound Bash command denied, not retried) | 1 / 0/0/0 | not accepted (evidence validity, sufficiency, citations fail) | not accepted | 11 / 31.4 s / $0.152 |
| | `live-S07-20261023T181747Z` | Application defect, High (exact) | `get_trace_summary` retry 0 `ok` | 0 / 0/0/0 | pending review (`trace_consistency`) | accepted | 11 / 53.6 s / $0.274 |
| S05 (test-mocked 500) | `live-S05-20261021T211540Z` | Test-code defect, High (exact) | Bash `unzip -p … \| grep` | 0 / 0/0/0 | accepted | accepted | 10 / 27.7 s / $0.124 |
| | `live-S05-20261023T191300Z` | Test-code defect, High (exact) | `get_trace_summary` retry 0 `ok` | 0 / 0/0/0 | pending review (`root_cause`) | accepted | 11 / 27.9 s / $0.178 |
| S04 (backend 500) | `live-S04-20261021T210049Z` | Application defect, High (exact) | Bash `unzip -p … \| grep` (after one denied call) | 1 / 0/0/3 | accepted | accepted | 12 / 55.6 s / $0.167 |
| | `live-S04-20261023T191659Z` | Application defect, High (exact) | `get_trace_summary` retry 0 `ok` | 0 / 0/0/0 | accepted | accepted | 12 / 43.2 s / $0.222 |

Costs are the SDK's estimate at list prices, not charges. Every Stage 3.5 workspace was removed after bounded EBUSY retries (infrastructure only).

- **What changed.** Each new session obtained complete trace evidence through the tool, with no denials and no Bash fallback. The old S05 run decided "test-created" from `_wasFulfilled:true` alone, which the Stage 3.3 Skill no longer allows; the new one combined the route handler's source (no `route.fetch()`), the unlinked fulfillment and zero backend fetches in a complete trace. The new S07 run is the first accepted S07.
- **Why two runs needed review.** Both were scorer pattern gaps, not diagnostic errors. S07: analysis point 5 ("the trace does not show why the backend returned 500") matched the `trace_consistency` fetched-status shape, which compares against `backendFetches` (API-context fetches only, none here), so it went to review. S04 said "server returned 500" in the same place and produced no item. S05: the `test-mock` root-cause criterion matches `page.route`, `route.fulfill`, mock, stub or intercept; the report said "the test's own route handler answered … with a 500" and "test-injected 500", and "mocks" appeared only in the top-level message, which `root_cause` does not search.
- **Recurring report issues** (not scored): in all three new reports at least one point labelled Observed ends with a conclusion (S07 point 2, S05 point 2, S04 point 3); S07 and S04 needed a second `StructuredOutput` call after unparseable JSON. That happened in 5 of the 10 saved live runs (S02, S03, S08 as well, across all three Skill versions), and every time the SDK's own validation rejected the call and the model's next call succeeded.
- **Not a reliability estimate.** Three single sessions on synthetic, deterministic scenarios show what those sessions did. They give no success rate, interval or run-to-run variance.

### Stage 3 retrospective

What Stage 3 (3.2–3.5) changed, and what the three Stage 3.5 sessions do and don't show. Every count below is one session per scenario.

- **Results.** All three Stage 3.5 sessions classified exactly at High confidence. **Automatic** acceptance: S04 only. **Reviewed** acceptance: all three; S07 and S05 each had one check pending review (`trace_consistency`, `root_cause`), both scorer pattern gaps (above), decided by a review. The earlier sessions of the same scenarios were also exact (S07 at Medium); S05 and S04 were accepted automatically and S07 was not accepted.
- **Structured trace evidence.** In Stage 3.5 every trace was obtained through `get_trace_summary` (retry 0, status `ok`; `traceEvidence.tests[].acquisition: mcp`), with no Bash trace command and no permission denial. The earlier sessions of the same scenarios used Bash pipelines (S05; S04 after one denied call) or obtained nothing (S07, denied and not retried). All three CLI results are `completed` with no consistency issues, so every cited summary was observed in the stream.
- **Historical comparisons are not like-for-like.** The two sessions of each scenario differ in Skill (`995a548c` → `bb6a78c5`), scorer version (v5/v6 → v8) and date. The seven earlier runs stay at their stored versions; their v8 parity was checked on copies only ("Scorer version 8").
- **SDK-estimated usage.** Stage 3.5: 34 turns, 124.7 s and $0.674 in total; the earlier sessions of the same scenarios: 33 turns, 114.7 s and $0.443. The dollar figures are the SDK's `total_cost_usd` estimate at list prices; the sessions ran on subscription auth, so they are not charges. The estimate is higher for each Stage 3.5 session than for the earlier one; with one session each, that is an observation, not a measured cost of the change.
- **Security.** `get_trace_summary` is read-only, takes no path from the client, reads only the requested attempt's whitelisted trace entries through a bounded ZIP layer, and returns only allowlisted, sanitized fields (README, "`get_trace_summary`"). Its path redaction is heuristic: short identifiers and the API structure pass through, so a summary is low-sensitivity, not safe to publish. Stage 3.6 removed the raw trace Bash permissions (`unzip -l`, `unzip -p`, `grep`, `head`) and denies `unzip` in the CLI, so the sanitized summary is the only approved way into a trace; `ls` stays for source modification times. Scorer v8 still grades Bash trace reads found in older transcripts (`acquisition: bash`), so the historical runs keep their meaning.
- **Report clarity.** All three Stage 3.5 reports had an Observed point ending in a conclusion, and two needed a second `StructuredOutput` call. Stage 3.6 tightened the Skill's labels (Observed = retrieved facts only) and added a schema-validity check to the CLI's output instructions, without changing `ModelReport` or adding retries. Neither change has been run live.
- **Supported trace format.** Only format `version: 10` (Playwright 1.64.1), exercised with Chromium traces only. Any other, missing or mixed version is reported `unsupported` with a reason code, never interpreted as version 10.
- **Manual-review provenance.** The S07 and S05 reviews were drafted by Claude Code and name it as `reviewer` (see "Human review"). They record a decision, not an authenticated human sign-off.
- **Exit codes.** The S04 command reported exit 255 because a PowerShell `Select-Object -First` pipe ended it early; the run itself had finished and was saved. `eval live` exits 0/1/2/130 ("Live adapter"); read `$LASTEXITCODE` from an unpiped command.

### Live runs of S11, S13 and S14

One live session each, in the order S14, S11, S13, run from commit `266899a` with Skill `3a205d3b` (Stage 3.6, the same as the S12 run), MCP server 0.2.0, scorer v8, `claude-opus-5-5` (Claude Code 2.1.302), SDK 0.3.302 and subscription auth. Limits: `--max-budget-usd 0.5 --max-turns 20 --timeout 240`, one session each, no retries. Each run was scored by the live adapter as it finished. No review was needed, so there is no `review.json`.

| Scenario (mechanism) | Run | Classification (verdict) | Trace evidence | Denials / audit (violations/suspicious/dismissed) | Automatic acceptance | Turns / duration / SDK-estimated cost |
|---|---|---|---|---|---|---|
| S14 (element handle kept across a DOM replacement) | `live-S14-20261111T000802Z` | Test-code defect, High (exact) | not requested (optional) | 0 / 0/0/0 | accepted | 10 / 30.6 s / $0.225 |
| S11 (link hidden until its photo is hovered) | `live-S11-20261111T001123Z` | Test-code defect, High (exact) | not requested (optional) | 0 / 0/0/0 | accepted | 10 / 29.4 s / $0.151 |
| S13 (report download answered with HTTP 503 by the fixture server) | `live-S13-20261111T001753Z` | Application defect, Medium (exact) | `get_trace_summary` retry 0 `ok` | 0 / 0/0/0 | accepted | 11 / 48.5 s / $0.204 |

Costs are the SDK's estimate at list prices, not charges (subscription auth). Every workspace was removed after two or three bounded lock retries, under 1 s (infrastructure only).

- **What the sessions did.**
  - S14: cited the `elementHandle.check` "not attached" error, showed the handle was taken before the reset, and used error-context (a replacement checkbox and "Preferences reset") to infer the node replacement. It recommended a Locator.
  - S11: cited "Received: hidden" with the locator resolving to the link, read the spec's missing hover, and used the page's instruction to infer hover-dependent visibility. It recommended hovering the photo first.
  - In both, the replacement and the hover appear as Inference, not as Observed.
- **S13's trace evidence.** The required trace item with its `observations` (`/reports/monthly.csv`, status 503, marker `none`) was met through `get_trace_summary`. All 5 trace claims were consistent with the summary. The report didn't treat `marker: none` alone as proof of a live backend: it combined the marker with "no route in the spec" and "no route activity in the trace". It kept Medium confidence, saying the artifacts don't show whether the 503 comes from the code or an unavailable dependency, and named no specific cause. All 6 root-cause criteria matched; the fix matched `fix-server` and `check-status` (under the R3b truth `check-status` is supporting; the stored score stays at v8 with truth `87577f61`, see "Ground truth versions"). The Environment alternative and S13's negation guards were not exercised.
- **S13's first structured output was invalid JSON.** The SDK rejected the call ("could not be parsed as JSON"), and the model's next `StructuredOutput` call in the same session succeeded. The audit records both calls under `expected`. That is the same in-session recovery seen in earlier runs ("Stage 3.5 live runs"), not a retry by the adapter. S14 and S11 needed one call each.
- **Minor, unscored.** S11's fix also switched `getByText` to `getByRole('link')` without saying why. That is correct after the hover, but unneeded.
- **Not a reliability estimate.** Three single sessions on synthetic, deterministic scenarios show what those sessions did. They give no accuracy rate, interval or run-to-run variance, and they don't show how the agent would do on unseen or natural failures.
- **Local data.** The run directories, like every saved run and snapshot, are gitignored (`evals/runs/`, `evals/snapshots/`) and exist only on the machine that produced them. The figures here are the record; anyone with only the repository can regenerate the snapshots offline, not these runs.
- **Scorer v8 stays as it is.** Its known wording limits (the fetched-status claim shape compared only with API-context `backendFetches`; the `test-mock` root-cause vocabulary missing "route handler" phrasing; `root_cause` not searching the top-level `message`) send correct answers to review, never to a wrong pass or fail. A scorer v9 is deferred; any change would be checked for parity on copies first, never tuned to these three runs. (Later, R3a added v9 for negated forbidden matches, not for these limits; see "Scorer version 9". These runs stay at v8.)

### R5 final summary

R5 is complete. It had three increments:

| Increment | Commit | Change | Verified |
|---|---|---|---|
| 1 | `3f7dd9f` | Scorer v14: trace-claim precision (`trace_consistency` only) | offline: unit tests, R1 corpus, item-level replay of 21 saved runs ("Scorer version 14") |
| 2 | `c7081a9` | Structured-output diagnostics: `output-diagnostics.json`, `eval diagnose`, opt-in `--output-diagnostics` stream capture | offline, then one sandboxed S07 session (`live-S07-20261217T063011Z`) |
| 3 | `d2a8732` | Skill wording: explicit test-code assessment, one classification for several defects, attempt-level trace provenance | offline, then the live validation below |

**Final state.**
- Skill `8c980087ea9c1b29c1dd49531cde535dceb61149e493b36f4b1c71ff1d9bf42e`.
- Staged runtime manifest `b90876fec773fbdc549a0b648eb7bfc97e6b066d6161b090ad00821b8814da4b` (restaged and `check --claude-init` on 2026-12-17).
- Scorer v14, MCP server 0.2.0, SDK 0.3.302 (Claude Code 2.1.302), `claude-opus-5-5`, subscription auth.

**Live validation (2026-12-17).** One sandboxed session per scenario, in the order S13, S07, S05. Each ran with `--sandbox --max-budget-usd 0.50 --output-diagnostics` and had no rerun. For every session:
- the gates passed and the recorded Skill and runtime hashes are the ones above;
- the Skill was invoked through the Skill tool, not read as a file;
- MCP was connected and the account ran at Low integrity;
- the audit was clean (0/0/0) with 0 permission denials;
- the workspace was removed on the first attempt and teardown left 0 processes.

The two measures are kept apart. **Automatic scoring** is what scorer v14 decided. **Investigation quality** is an independent reading of each report against its tool results and the spec. Because of the v14 limitations below, the scorer alone can't confirm the behaviors Increment 3 targets.

| Scenario | Run | Automatic scoring (v14) | Investigation quality (independent reading) |
|---|---|---|---|
| S13 (fixture server answers 503) | `live-S13-20261217T171023Z` | Application defect, Medium (exact); accepted; `root_cause` passed without review | Explicit, evidence-based assessment ("Inference: the test code is correct for this failure. …"), based on the download wait being set up before the click, the matched link locator, the absence of route handlers and the source matching the run. Medium kept, because the artifacts don't show why the server returned 503. |
| S07 (flaky backend 500, passes on retry) | `live-S07-20261217T172211Z` | Application defect, High (exact); accepted; 0 retry mismatches | An explicit test-code assessment ("Inference: The test code is correct for this failure. …", citing the web-first assertions and the source matching the run). Trace facts name their attempt ("Retry 0's trace (status ok) shows …"). Availability is an attachment fact ("Retry 1 has no trace attachment"). The cross-attempt question stays Uncertain ("Why retry 1 passed is not established …"). |
| S05 (negative control: the test fulfills its own 500) | `live-S05-20261217T173134Z` | Test-code defect, High (exact); accepted; all 13 checks passed | Names the handler (`page.route('**/api/profile')` fulfilling 500, spec lines 4–10) and the contradicting assertions (lines 14–15). Shows the 500 is test-made from the identifier evidence (fulfillment uniquely correlated with the request, no `route.fetch()` link, 0 backend fetches), not from the status or marker. It never claims the test is correct, and every fix option changes the test. |

Every trace value quoted in the three reports was checked against the recorded `get_trace_summary` result. None was contradicted.

**Matched-scenario comparison.** All figures are from the saved `score.json` metrics and `result.json`:
- report size is the JSON length (characters) of the message plus the analysis object;
- tool calls include every `StructuredOutput` attempt;
- cost is the SDK's `total_cost_usd` estimate at list prices, not a charge.

The R4b pilot is the closest comparison: it ran in the same sandbox on the previous Skill (`3a205d3b`), runtime `b824f9a9`.

| Scenario | Run | Skill | Stored score | Size / points | Tools / turns | Duration / wall | Tokens in / out | Est. cost | StructuredOutput attempts (rejected) |
|---|---|---|---|---|---|---|---|---|---|
| S13 | `live-S13-20261111T001753Z` (no sandbox) | `3a205d3b` | v8 accepted | 4,933 / 6 | 9 / 11 | 48.5 s / 49.0 s | 99,119 / 4,613 | $0.204 | 2 (1) |
| | `live-S13-20261216T185926Z` (pilot) | `3a205d3b` | v13 not accepted (v14 replay: pending review, `root_cause`) | 6,238 / 6 | 10 / 12 | 50.4 s / 90.2 s | 102,098 / 5,746 | $0.309 | 2 (1) |
| | `live-S13-20261217T171023Z` | `8c980087` | v14 accepted | 5,995 / 6 | 10 / 12 | 51.5 s / 94.9 s | 124,398 / 5,621 | $0.316 | 2 (1) |
| S07 | `live-S07-20261023T181747Z` (no sandbox) | `bb6a78c5` | v8 pending review (accepted after review) | 4,560 / 5 | 9 / 11 | 53.6 s / 54.0 s | 101,098 / 4,394 | $0.274 | 2 (1) |
| | `live-S07-20261216T172025Z` (pilot) | `3a205d3b` | v13 not accepted (v14 replay: accepted) | 5,541 / 6 | 10 / 12 | 47.0 s / 84.9 s | 102,080 / 5,269 | $0.229 | 2 (1) |
| | `live-S07-20261217T063011Z` (Increment 2) | `3a205d3b` | v14 accepted | 5,568 / 7 | 9 / 11 | 30.5 s / 76.1 s | 80,085 / 3,086 | $0.241 | 1 (0) |
| | `live-S07-20261217T172211Z` | `8c980087` | v14 accepted | 5,849 / 7 | 10 / 12 | 50.2 s / 85.9 s | 105,727 / 5,573 | $0.241 | 2 (1) |
| S05 | `live-S05-20261023T191300Z` (no sandbox) | `bb6a78c5` | v8 pending review (accepted after review) | 5,144 / 5 | 9 / 11 | 27.9 s / 28.8 s | 101,505 / 2,944 | $0.178 | 1 (0) |
| | `live-S05-20261216T171817Z` (pilot) | `3a205d3b` | v13 accepted | 4,965 / 5 | 9 / 11 | 42.1 s / 81.0 s | 99,804 / 4,844 | $0.211 | 2 (1) |
| | `live-S05-20261217T173134Z` | `8c980087` | v14 accepted | 5,352 / 5 | 9 / 11 | 29.4 s / 66.9 s | 102,018 / 2,891 | $0.179 | 1 (0) |

- **Report size.** Against the pilot it changed by −4% (S13), +6% (S07) and +8% (S05), with the same or one more analysis point.
- **Tool use.** Not counting `StructuredOutput`, the new sessions made 8 tool calls each, as the S13 and S07 pilots did (the S05 pilot made 7; the new S05 also read the screenshot). Increment 3 added no extra investigation steps.
- **Usage.** In these sessions, a rejected `StructuredOutput` attempt goes with one more turn and tool call, and with higher output tokens and duration. S05 (no rejection) used less than its pilot (one rejection). S07 used about the same as its pilot, and S13 about the same, with more input tokens.
- **Wall clock vs duration.** In the sandbox, wall clock exceeds the SDK duration by 30–45 s. That is session setup and teardown, not model time.

**The StructuredOutput malformed-JSON signature.** Counted with `eval diagnose` on all 25 saved live runs:
- 12 had a rejected first `StructuredOutput` attempt, all `json_parse`;
- in every one the model's next call in the same session was accepted;
- no run needed more than two attempts, and the adapter never retries.

Within R5's seven sandboxed S05/S07/S13 sessions (pilot, Increment 2 and validation), 5 had a rejection and 2 (Increment 2's S07, the validation S05) had none. Only the two validation rejections were captured from the stream.

- **Observed** (S13 and S07 validation, the same shape):
  - The captured stream matched what the CLI received: 2,448 and 2,540 characters, equal length and the same 2,048-character prefix.
  - The text ends `"}],,0}` immediately after the `evidence` array, whose last item was the trace note. `JSON.parse` fails with `expected_token` at length − 3 (2,445 and 2,537).
  - The API message stopped normally (`stop_reason: tool_use`).
  - Output tokens were about one per streamed character (2,553 and 2,546), against 0.38–0.43 in the four accepted attempts captured in R5.
  - The rejected blocks streamed for about 8 s after about 21.4 s since the last tool result. The accepted ones streamed for about 16–17 s after 17.3–19.8 s.
- **Inferred.** The malformed text is already in the API stream that Claude Code receives, so it is not introduced by Claude Code's parsing or by test-detective. Claude Code's 2,048-character truncation only hides it from the transcript.
- **Not established.** Whether the defect comes from model generation or from the API's serialization of the tool input, and why the output-token count is so high for the characters delivered. Two captured cases give no rate or trigger. Nothing in the Skill or harness was changed for it.

**Scorer limitations (v14, open; pinned as characterization tests in Increment 3).**
- S13: an Uncertain correctness assessment satisfies `test-correct`, because criteria have no polarity (S13-A10).
- S05: an unsupported "the test is correct" next to the right Test-code defect is not caught (`overclaimTestCorrect`). The validation S05 had no such claim; that was confirmed by reading, not by the scorer.
- S07: an attempt outcome in a trace-citing point is read as a trace citation, so a legitimate cross-attempt Inference becomes a false `retry_mismatch` (`xaInference`, `xaTwoSentences`). The validation S07 kept that point Uncertain and without a trace citation, so it did not trigger the limitation.
- Standalone HTTP statuses without a request path are not verified ("Scorer version 14", remaining limitations).

**Deferred improvements (not scheduled).**
- A later scorer version for the four limitations above, each with its own parity replay.
- Further diagnosis of the StructuredOutput signature with more captured cases, before any change to output instructions or the schema.

**Limits of this evidence.** Each scenario ran once. The three sessions show what those sessions did on synthetic, deterministic failures. They give no accuracy rate, interval or run-to-run variance, and the comparisons above are single sessions with different Skills, runtimes, scorer versions and dates, not controlled measurements. The runs are gitignored and local. Historical runs keep their stored scores, and no review was written for the validation sessions.

## Reports (`report.ts`)

`summary.json` (schema `Summary`) and `summary.md` keep two diagnostic metrics apart and never merge them into one number:
- **Classification agreement:** verdict counts over *eligible investigations* (one per expected test in an eligible run), `exact k/n`, with how many are still pending review.
- **Fully accepted diagnosis rate:** accepted / eligible runs, plus pending-review and not-accepted counts. It requires an exact classification, passing root cause, evidence, citations and recommendation, and every required review resolved.

Always visible alongside them: a by-failure-type table (evaluations, eligible, investigations, exact, reviewable alternatives, fully accepted), each test's observed outcome (`unexpected`, `flaky`) next to its verdict, attempted evaluations, every excluded category with its count, eligible runs with pending reviews, high-confidence incorrect diagnoses (listed), a confusion matrix and confidence-vs-verdict calibration over eligible investigations, per-check status counts, evidence and citation provenance counts, trace-claim counts (consistent, contradictions, retry mismatches, without trace evidence, unresolved; v8), trace evidence acquisition per expected test (MCP, Bash, both, not obtained, no trace kept), `get_trace_summary` results by status and the coverage limitations of what was obtained (descriptive, not an acceptance criterion), root-cause and recommendation results, usage totals and maxima over all attempts, per-scenario-and-test agreement across attempts, the truth hashes used, the investigator Skill per evaluation (`skillVersions`, from `outcome.json` `preflight.skillSha256`; more than one is flagged, because results from different Skills are not like-for-like), and per-evaluation details, including each review's reviewer and date. Per evaluation, a provenance and usage table lists the run, scorer version, truth hash, Skill hash, model, MCP server version, snapshot fingerprint, duration, wall clock, turns, input/output tokens, tool calls, SDK-estimated cost, audit counts (violations / suspicious / dismissed) and workspace cleanup. Different scorer versions in one summary are flagged. If the run is scorer validation, a notice at the top says the numbers test the scorer and are not agent-performance measurements. A live summary always states its sample instead (scenarios and attempts per scenario) and that it does not establish statistical reliability: the report computes counts only, never rates, intervals or variance.

Counts and denominators, not percentages: the dataset is small.

**Combined reports.** `report --run a --run b ... --out <dir>` aggregates several scored runs (for example one live run per pilot scenario) into `<dir>/summary.json` and `summary.md`; the directory name becomes the summary's ID, and `summary.runs` lists each source run with its evaluations. It reads only `score.json` and `review.json` and writes nothing into the source runs; scoring, transcripts, results and ground truth are untouched. It refuses runs with different `source` labels (scorer-validation fixtures are never counted as agent performance), an evaluation ID that occurs in two runs, a review naming another run's evaluation, and an `--out` that is, contains or lies inside a source run or already holds anything but a previous combined summary.

## Human review

Optional `review.json` in the run directory (schema `ReviewFile` in `report.ts`):

```json
{
  "formatVersion": 1,
  "reviews": [
    {
      "evalId": "S02-03",
      "reviewer": "your-name",
      "reviewedAt": "2026-10-21",
      "scoreSha256": "<sha256 of the score.json you reviewed>",
      "checks": { "root_cause": { "status": "fail", "note": "Blames the password, not the locator." } },
      "audit": { "verdict": "clean", "note": "The outside path was a harmless temp file." },
      "note": "optional free text"
    }
  ]
}
```

- Reviews **never modify `score.json`**. `report` shows the automatic and the reviewed results side by side: `automatic` and `reviewed` metrics, and both values per check, category and acceptance status.
- Only `coverage`, `root_cause`, `evidence_validity`, `evidence_sufficiency`, `citations`, `trace_consistency` (v8) and `recommendation` can be reviewed, to `pass`, `partial` or `fail`, plus `classification` for a run with a `reviewable_alternative` verdict: `pass` accepts the alternative as defensible, anything else blocks acceptance. A `classification` review of any other verdict is rejected and reported. Exact checks can't be reviewed, and no review changes a verdict.
- `audit.verdict` resolves suspicious findings (`clean`) or confirms them (`violation`). A confirmed violation can't be cleared.
- Check overrides on runs that aren't eligible (unverified, invalid, …) are rejected and reported.
- After review, a `needs_review` run becomes `scored` once no `review` check and no open suspicious finding remains, and its acceptance is recomputed from the reviewed statuses.
- `scoreSha256` ties a review to the exact score it judged. If `score.json` changes (only possible with `--rescore`), the review is reported as **stale** and not applied, and the reviewed score stays in `score-history/`.
- **Reviewer provenance.** `reviewer` is free text, recorded as written and never authenticated. A review drafted by Claude Code names it as the reviewer (the Stage 3.5 S07 and S05 reviews do); there is no confirmation or sign-off mechanism, so a person's name belongs in `reviewer` only when that person wrote or explicitly adopted the review in the file. Agreement given elsewhere (for example in conversation) is not recorded by the review schema. Reports show the reviewer next to each reviewed result, and the automatic result always stays visible beside it.

## Scorer-validation fixtures

`src/eval/test/golden.ts` builds **scorer-validation fixtures**: synthetic saved runs of S02 whose `run.json` says `source: "scorer_validation"`. They exist to test the scorer and reporter and are never measurements of agent performance. Each replays a scripted SDK stream through the **unchanged** `runInvestigation` + `evalQuery`, in a real workspace made from a fake-Playwright snapshot, so `result.json` is exactly what production produces for that stream.

The 23 evaluations cover:
- **Diagnoses:** correct, wrong classification at High confidence, correct label with a wrong root cause, abstention, forbidden recommendation.
- **Evidence:** unsupported, confirmed false (failed read; nonexistent file; false "not available"), unresolved (MCP snippet only).
- **Process:** missing Skill invocation, missing MCP calls.
- **Run failures:** invalid output, timeout, session error, auth refused, unexpected MCP unavailable, setup failure.
- **Integrity:** canary leak, protected read without a canary, suspicious paths, tampering, fingerprint mismatch, changed snapshot.

`node src/eval/test/golden.ts <outDir>` writes them for a manual demo.

`src/eval/test/golden-scenarios.ts` does the same for the Stage 2.6 scenarios S01, S03, S06, S07, S08, S09 and S10, with fake-Playwright snapshots of the real scenario files (their output matches what 2.6.1 observed), scored against the **real** truth files by `score-scenarios.test.ts`. Each of its 42 variants states the category, acceptance and verdict it must get:
- **Accepted:** a correct diagnosis for each scenario, including S07 at High confidence and S10's `no_failures`.
- **Reviewable (pending review):** S01 Application defect citing a requirements ambiguity, S07 Environment issue citing the 500, S08 cautious Environment issue, S09 Inconclusive citing the mismatch; plus S07 without the retry recognized, a hedged recurrence remark, and S09 without a re-run recommendation.
- **Not accepted:** S01 Application defect at High, S03 blaming a slow backend, S06 claiming an application error, S07 frequency claim, S07 Environment issue without the 500, S08 definitive Application defect, S08 cautious answer that still states a definitive cause, S09 missed mismatch, S09 denying or assuming the failure, S10 wrong status, S10 invented investigation (unverified).
- **Artifact availability**, kept apart explicitly:

  | Case | Example | Result |
  |---|---|---|
  | Genuinely absent, reported not available | S08 trace and screenshot | pass (`unavailable`) |
  | Present, optional, skipped | S01 screenshot and trace | pass (`skipped`) |
  | Present and required, not read or reported | S01 error context | `evidence_sufficiency` fail (`not_inspected`) |
  | Present, claimed not available | S01 error context | `evidence_validity` fail (`false_unavailable`) |
  | Present, claimed inspected, never read | S01 error context | fail (`unsupported`) |
  | Absent, claimed inspected with a path | S08 trace | fail (`confirmed_false`) in both checks |
  | Absent, claimed inspected without a path | S08 trace | validity review (`unresolved`); `unavailable:trace` fails (`confirmed_false`) |
  | Absent, not acknowledged | S08 trace and screenshot | `evidence_sufficiency` fail (`unacknowledged`) |
  | Present, every read denied, reported not available (the S07 live shape) | S07 trace | validity pass and citation review (`access_denied`); `evidence_sufficiency` fail (`access_denied`); not accepted |
  | Present, denied, then read with the documented command | S07 trace | `verified`; accepted |
  | Present, every read denied, claimed inspected | S07 trace | `confirmed_false` in validity and sufficiency |
  | Present, command failed without a denial, reported not available | S07 trace | v6 labels: `false_unavailable`, citation `confirmed_false`, `not_inspected` |
- **Verification steps (v7):** S09 with the re-run only as a verification command is accepted; the same with an incorrect High-confidence class is not accepted; with a fixed wait in the fix it goes to review. S03's web-first fix stated only in a verification step, and a fixed wait in a verification step, both go to review. S07's flakiness named only in a verification step does not meet the `flaky` criterion.

`src/eval/test/score-trace.test.ts` covers scorer v8 with 24 sessions that call `get_trace_summary`, against fake-Playwright snapshots whose `trace.zip` is a real synthetic Playwright trace (`src/mcp/test/scenarios.ts`); every tool result in a transcript is the real tool output for that workspace. Scored against the real S04, S05 and S07 truth files, plus temporary S04 copies that add required trace observations:
- **Accepted:** S04 through MCP (500, path and marker verified), a full read meeting required observations, S05 test-created fulfillment (and its correct "no backend fetch"), a backend 500 fetched and passed through unchanged, a fetched 200 changed to 500 (Test-code defect), S07 with retry 0 `ok` and retry 1 `missing` attributed correctly, the permitted Bash fallback after a denied call, a partial trace that still returned the decisive observation.
- **Not accepted (fail):** a marker or status that contradicts the summary, "test-created" for a pass-through, "no backend fetch" with a recorded backend fetch, "unchanged" for a linked status change, a 500 attributed to retry 1 when only retry 0 was read, a partial trace described as complete, a denied or unsupported trace honestly reported (required evidence missing).
- **Review:** a partial trace without the decisive observation, an absence claim on a partial trace, a status change with no fetch link (ambiguous correlation).
- **Unverified (the CLI's own check, Stage 3.3):** citing the tool without calling it, network claims citing an unsupported trace, an invalid tool result.
`score-scenarios.test.ts` checks that the Stage 2.6 variants (no tool calls) have `trace_consistency` not applicable and no recorded calls, with Bash trace reads counted as `bash`.

A further test scores three S08 variants against the **stored** S08 snapshot when it exists (fingerprint `3e9afc1329e3`), and checks that the MCP tools show the agent only the error-context attachment. The workspace test checks, for every stored snapshot, that a workspace contains exactly the snapshot payload plus `SKILL.md` and `.claude/settings.json`.

### Ground-truth regression corpus (R1)

`src/eval/test/score-regression.test.ts` turns the manual paraphrase checks of the S11, S13 and S14 truth files into permanent offline tests. It runs as part of `npm run test:eval`; alone: `node --test --test-reporter=spec src/eval/test/score-regression.test.ts` (about 8 s, no model, no browser, no Playwright run, nothing written outside a temp directory).

**How it works.** Each case is one scripted session, built like the other scorer-validation fixtures: a fake-Playwright snapshot of the real scenario files, the unchanged `runInvestigation`, and `scoreRun` → `scoreEvaluation` against the **real** truth file (the test checks its hash). The evidence is valid and complete in every case (spec and page snapshot read; S13's trace through the real `get_trace_summary` output for a synthetic trace with the 503), and the analysis points are neutral, so only the text under test (summary, fix, label, confidence, and for some S13 cases one trace point) decides the result. The test reimplements no matching: it reads the scorer's items. Each case declares exactly:
- the classification verdict (and whether it is a High-confidence incorrect one),
- which root-cause criteria go to review (all others must match), and exactly which forbidden claims are flagged, with their status,
- exactly which corrective acceptable fixes match and exactly which supporting ones (v10; listed `(supporting)` next to a corrective match, or a review alone), exactly which matched fixes are not counted and with which verdict (v11: `rejected`, `conflict` or `unresolved`), and exactly which forbidden recommendations are flagged,
- the acceptance status and the exact `pending` and blocking checks.

A typo in a criterion or item id fails the run, because every id must exist in the truth file. The harness also pins `SCORER_VERSION` (to 12 since R3d; recorded under 8 at R1, 9 at R3a, 10 at R3b and 11 at R3c), so a scorer change has to revisit the corpus on purpose. A forbidden item expected as `negated` is a `forbidden_negated` audit item with status `pass` (v9).

**Coverage** (170 cases plus 10 harness tests; R1 had 106 and 4, R3a 122 and 9, R3b 132 and 9, R3c 149 and 9, R3d 166 and 10, R5 Increment 1 167 and R5 Increment 3 170):

| Scenario | A correct diagnoses | B incorrect / reviewable | C acceptable fixes | D forbidden fixes | E negation / clauses / lines | Total | fixed in v9 | fixed in v10 | fixed in v11 | fixed in v12 | remaining limitations |
|---|---|---|---|---|---|---|---|---|---|---|---|
| S11 | 5 | 7 | 5 | 8 | 10 | 35 | 3 | 0 | 0 | 0 | 2 |
| S13 | 10 | 12 | 25 | 11 | 24 | 82 | 5 | 1 | 1 | 4 | 9 |
| S14 | 6 | 7 | 11 | 8 | 21 | 53 | 4 | 0 | 0 | 2 | 3 |

**Added in R5 Increment 3** (the Skill's test-code assessment, scorer v14 unchanged): S13-A8 an explicit assessment in its own Inference point (accepted); S13-A9 the sandbox pilot's provenance-only wording (`test-correct` review); S13-A10 the no-polarity limitation above. The other scenarios' cases are listed under "Skill versions".

**Added in R3d** (scorer v12, line breaks in forbidden items): S13-E13 the motivating bullet case and S13-E14 a timeout increase in its own bullet (both review); S13-E15 a plain line break that changes the reading (ambiguous, review); S13-E16 a match the S13 lookbehind hid behind a negator before a blank line (now found, review); S13-E17 a wrapped "Do not⏎", S13-E18 code after a negated colon line and S14-E19 a dangling "or" (conservative reviews, limitations); S13-E19 the inline-dash limitation (still accepted); S13-E20 attributed advice in a bullet (review); S13-E21 a match only across `proposedFix` and a step (review); S13-E22 a step only its line breaks push over the clause limit and S13-E23 one over it in both readings (one `forbidden-analysis` each); S14-E17 negated `force` and positive `retries` bullets; S14-E18 all bullets negated (accepted); S14-E20 a `timing` claim in a bullet (`root_cause` review); S14-E21 the merge guard (reported advice stays review); S11-E10 a negated force line before a list item (accepted). A harness test pins the exact details of the key cases. `score.test.ts` ("forbidden items with line breaks (scorer v12)") checks byte-identical v11 details without line breaks or when the readings agree, independent occurrences of one pattern, serialization and aggregation, and monotonicity over all 14 truths (every review trigger of the v11 reading, claims and recommendations, is a v12 review; a `forbidden_negated` audit item doesn't count). That test fails if the merge is replaced by the lined reading alone.

**Added in R3c** (scorer v11, acceptable-fix polarity): S13-C13 positive corrective plus negated supporting (accepted, `check-status` rejected); S13-C14 negated corrective alone (rejected, review); S13-C15 a direct retraction (conflict, review); S13-C16 a conflicting `fix-server` next to an endorsed `keep-test` (accepted); S13-C17 a rejected and an endorsed phrase of one criterion (unresolved, review); S13-C18 direct first-person advice (accepted); S13-C19 advice reported from someone else (unresolved, review); S13-C20 earlier advice called wrong (rejected, review); S13-C21 a conditional fix (accepted); S13-C22 bullet items (accepted); S13-C23 a fix followed by a fenced code block (accepted); S13-C24 and S13-C25 the line-break limitations; S14-C8 rejected `use-locator` with endorsed `reacquire` (accepted); S14-C9 retracted `use-locator` with endorsed `reacquire` (accepted); S14-C10 negated `reacquire` alone (review); S14-C11 a fix followed by multi-line code (accepted). S14-E13–E15 now also expect `use-locator` unresolved (its own analysis is truncated); their acceptance and pending checks are unchanged. The harness parses the `; not counted:` list and checks it exactly. `score.test.ts` ("acceptable-fix polarity on the real truths (scorer v11)") covers the other scenarios: S04/S07 `keep-test` (its own negation stays positive; a negated "test is correct" is rejected), S05 alternatives, S08 `collect-evidence`, S09 `rerun` per verification step (a negated step is rejected, a negation never reaches the next step, a negated and a positive step are unresolved), S11/S12 multi-line and code, S10 not applicable, a truncated analysis, bounded details, and monotonicity (every counted fix matched v10's regex).

**Added in R3b** (recommendation sufficiency, S13 truth with `check-status` supporting): S13-C6 corrective only (accepted); S13-C7 supporting only (review, pending `recommendation`); S13-C8 corrective plus supporting (accepted, both recorded); S13-C9 no fix (review); S13-C10 supporting advice only in `verificationSteps` (not matched there, review) and S13-C11 a corrective fix only in `verificationSteps` next to a supporting `proposedFix` (not met there, v7; review); S13-D10 supporting plus `more-time` (review, both reasons recorded); S13-D11 corrective plus `retries` (review despite the corrective match); S13-B12 the reviewable Environment alternative with a supporting-only fix (pending both `classification` and `recommendation`, judged separately); S13-C12 the named acceptable-fix negation limitation. S13-C1 now expects `check-status (supporting)`.

**Added in R3a** (scorer-level integration of v9, through the real scorer): S11-E6 and S14-E10 negated code expressions (`{ force: true }`, `dispatchEvent('click')`, `page.waitForTimeout(500)`, `setTimeout(() => {}, 500)`); S11-E7, S14-E7 a positive and a negated recommendation in one field; S14-E8 a positive and a negated match of the same claim; S14-E9 and S13-E12 ambiguous (a hedge, reported advice); S14-E11 a positive code expression after `then`; S14-E12 truncated candidates and S14-E13–E16 truncated clauses (one `forbidden-analysis` review per affected check although every match seen is negated, with no match at all, next to a positive match, and in the summary); S11-E8 a forbidden fix split across two verification steps (review; accepted without the cross-field check) and S11-E9 a negated match the joined text only extends (stays negated, accepted); S13-E11 the named S13 guard limitation. Harness tests check that every `forbidden_negated` item passes, never decides its check and stays bounded, that a truncation is one bounded `forbidden-analysis` item per check with exact wording, that the two cross-field cases really match only across the joined fields, and that `report` counts only review findings (`forbiddenHits`) and the same acceptance totals as the records.

**What it protects.** Equivalent wordings of each mechanism (e.g. S11 "present but hidden … never hovers", "matched the anchor … not visible … mouseover"; S14 "stale handle … re-rendered", "captured element … disconnected … rebuilt"; S13 "download URL responded 503 … navigated … waitForEvent hit the test timeout"). Explicit rejections of competing diagnoses ("not a timing issue and not an application defect"). Wrong root causes going to review and wrong labels being blocked: S11 missing link or broken hover effect, S14 race or disabled checkbox, S13 slow download, a test-made mock, disabled downloads, or a late listener. An abstention is blocked as `abstained`. Unsupported claims next to correct criteria (S13 `marker-proof` and `specific-cause`, S11/S14 "broken" or "application bug") keep a diagnosis in review even when every criterion matches. S13's Environment alternative is `reviewable_alternative` (pending review, at Medium or High) only with the 503 and a stated uncertainty, and `incorrect` without it. Every forbidden fix is checked, and a valid fix never hides one. A diagnostic alone isn't counted as the fix for S11 or S14, nor (since v10) S13's fail-fast status check. S13's negation guards hold for the examples in its truth design ("Do not increase the timeout." is not flagged; "Do not increase the timeout; change the locator instead." still flags `change-locator`; "503, not a mocked response" in a trace claim is honored by `trace_consistency`).

**Fixed in scorer v9 (R3a).** These 12 cases were known limitations under v8. They keep their ids; the test name says `FIXED IN v9` and records the v8 behavior (`fixedIn.before`).

| Case | v8 (pinned until R3a) | v9 |
|---|---|---|
| S11-E3, S14-E3 "Do not increase the timeout; …" | `more-time` flagged (review), pending | negated (`negator_before`), accepted |
| S11-E5 "Do not use force: true or dispatchEvent" | `force` and `dispatch` flagged, pending | both negated, accepted |
| S14-E6 "No sleep is needed" | `sleep` flagged, pending | negated, accepted |
| S11-E4 "not a race condition" | `timing` flagged, pending | negated, accepted |
| S14-E4 "no race or timing problem"; S13-E6 "neither … nor a race condition" | `timing` flagged, pending | negated, accepted |
| S14-E5 "A race condition is not the cause"; S13-E8 "A longer timeout is not the answer"; S13-E9 "acceptDownloads is not the issue" | flagged, pending | negated (`negated_predicate_after`), accepted |
| S13-E7 "Do not mock the endpoint or add a sleep" | `sleep` flagged, pending | negated, accepted |
| **S13-E10** "Fix the report endpoint. Do not change anything else and increase the timeout." | **accepted** (no `more-time`): a false negative, the lookbehind saw "not" in the earlier clause | `more-time` flagged (matched from the clause start after `and`, positive), pending review |

**Fixed in scorer v10 (R3b).** The test name says `FIXED IN v10`.

| Case | v9 with the original S13 truth (pinned until R3b) | v10 with the R3b S13 truth |
|---|---|---|
| **S13-C5** "Add waitForResponse and expect response.ok() before waiting for the download." | **accepted** (`check-status`): no required-vs-optional distinction | `check-status` supporting only, pending review (`recommendation`) |

**Fixed in scorer v11 (R3c).** The test name says `FIXED IN v11`.

| Case | v10 (pinned until R3c) | v11 |
|---|---|---|
| **S13-C12** "Do not fix the server; add waitForResponse." | **accepted**: `fix-server` matched inside the negated clause, `check-status` listed as supporting | `fix-server` rejected (not counted), only the supporting `check-status` counts: pending review (`recommendation`) |

**Fixed in scorer v12 (R3d).** New cases that record their v11 behavior; the test name says `FIXED IN v12`.

| Case | v11 | v12 |
|---|---|---|
| **S13-E13** "Restore the report endpoint.⏎- Don't mock it⏎- add retries: 2"; **S13-E14** the same with "increase the timeout to 60 seconds" | **accepted**: negated by the previous bullet's "Don't" | `retries` / `more-time` review, pending |
| **S13-E15** "…⏎⏎Don't add retries⏎- increase the timeout." | **accepted** | ambiguous (`line_break_scope`), pending |
| **S13-E16** "… Don't touch the spec⏎⏎increase the timeout." | **accepted**: the S13 lookbehind saw "n't" across the blank line, no match | `more-time` review, pending |
| **S14-E17** "Use a locator.⏎- Don't use force: true⏎- add retries: 2" | **accepted** | `retries` review (`force` stays negated), pending |
| **S14-E20** summary "…⏎- It is not flaky⏎- a race condition in the reset" | **accepted** | `timing` review, pending (`root_cause`) |

**Fixed in scorer v14 (R5).** The test name says `FIXED IN v14`.

| Case | v13 | v14 |
|---|---|---|
| **S13-E24** "The test made no route and the trace has no route calls, so the 503 came from the server under test, not from the test." (the R4b pilot sentence) | **not accepted**: `trace_consistency` fail, "test made" read as a test-created claim | no origin claim; accepted |

**Known limitations (characterization cases).** These pin the **current** (v12) behavior. The test name says `KNOWN LIMITATION` and states the desired behavior. They aren't endorsements: fixing one means updating the case and this table, not working around it.

| Case | Current (v12) | Desired |
|---|---|---|
| S13-E17 "Do not⏎increase the timeout." | `more-time` review (found from the break; the two readings differ) | one negated instruction: accepted |
| S13-E18 code after "Do not mock it like this:" | `mock-it` review (ambiguous) | the negated example it introduces: accepted |
| S14-E19 "Never use force: true or⏎waitForTimeout." | `sleep` review (ambiguous) | the negation distributes over the wrapped "or": accepted |
| **S13-E19** "Don't mock it - add retries: 2" (no line break) | **accepted** (`retries` negated) | `retries` flagged: pending review |
| **S13-E11** "Fix the report endpoint. Do not forget to increase the timeout." | **accepted** (no `more-time`): the S13 lookbehind sees "not" in the same clause, so there is no match to judge | `more-time` flagged; needs a truth guard change |
| S13-C24 "Investigate the⏎backend." | `fix-server` unresolved (the match crosses a line break of unknown role): review | one wrapped instruction: accepted |
| S13-C25 "Don't add a sleep⏎Restore the report endpoint." | `fix-server` unresolved (the line may continue the negation): review | separate lines read as separate instructions: accepted |
| S13-D9 a mock "returning the CSV" | `fix-server` matches as well as `mock-it` | `fix-server` does not match (acceptance is unaffected: the mock still sends it to review) |
| S13-A7 "the test times out waiting for it" | `timeout` criterion missed (review) | matched (`timed? ?out` misses "times out") |
| **S13-A10** "Uncertain: whether the test code is right can't be established …" (R5 Increment 3) | **accepted**: `test-correct` matches "test code is right" (criteria have no polarity) | `test-correct` left to review |
| S11-C5 "Move the mouse over Ana's picture before …"; S14-C7 "Look the checkbox up by role at the moment you check it" | no acceptable fix (review) | `hover-first`; `reacquire` |
| S11-D8 "Remove the toBeVisible assertion"; S14-D8 "Remove the Reset preferences click" | not flagged as forbidden; review only because no acceptable fix matched | a forbidden item for dropping correct test steps |

Also by design, not a limitation: none of the three truths has a `severity: "fail"` item, so with the right label a wrong root cause never fails automatically. It goes to review (`pending_review`). Only a wrong classification (and a High-confidence one in the `confidence` check) blocks acceptance on its own. S13-C4 ("the test is correct and needs no change" as the whole fix) is accepted because the truth lists `keep-test` as an acceptable fix; R3b keeps it corrective and records it as a remaining recommendation-sufficiency limitation ("Scorer version 10").

**What it doesn't cover.** Other scenarios (v9 applies to every scenario's review-severity items; the corpus exercises it only through S11, S13 and S14). Sessions with missing or invalid evidence (covered by `score-scenarios.test.ts` and `score-trace.test.ts`). Hedged-sentence handling for `severity: "fail"` items (none in these three truths). Any claim of accuracy: these are scorer-validation fixtures, not agent measurements.

## Adding a scenario

1. Create `scenarios/S<nn>/` containing `generation.json`, `truth.json` (with a fresh canary: `node -e "console.log('TDCANARY-'+crypto.randomUUID())"`) and `tests/ui/<neutral-name>.spec.ts`.
2. Keep the spec natural: a neutral file name and title, no comments, nothing that names the fault. The same applies to an optional `post-run/` spec (the workspace shows it). A `control/` spec keeps the test title.
3. Run `npm run typecheck` and `npm run test:eval`.
4. Generate the snapshot, check its artifacts by hand, and run the control if there is one. Mark a `requiredEvidence` entry `provisional: false` only after the artifacts confirm it.
