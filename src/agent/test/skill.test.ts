import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, test } from 'node:test';
import { ALLOWED_TOOLS, SKILL_NAME } from '../config.ts';

// The Skill must stay runnable under the CLI's dontAsk allowlist: a Bash call is denied unless every
// command in it matches an allow rule. Since Stage 3.6 traces are read only through get_trace_summary;
// the raw archive commands are gone. These are text checks on SKILL.md, not model behavior.

const skill = await readFile(new URL(`../../../.claude/skills/${SKILL_NAME}/SKILL.md`, import.meta.url), 'utf8');

const section = (from: string, to: string) => {
  const start = skill.indexOf(from);
  const end = skill.indexOf(to);
  assert.ok(start > 0 && end > start, `${from} not found`);
  return skill.slice(start, end);
};
const evidenceStep = section('## Step 3', '## Step 4');
const traceStep = section('4. **Trace', '## Step 4');

/** Prefixes of the CLI's `Bash(<prefix> *)` allow rules. */
const allowedPrefixes = ALLOWED_TOOLS.flatMap((t) => /^Bash\((.+) \*\)$/.exec(t)?.slice(1) ?? []);

/** Splits a pipeline on `|` outside single quotes. */
const segments = (command: string) => {
  const out = [''];
  let quoted = false;
  for (const ch of command) {
    if (ch === "'") quoted = !quoted;
    if (ch === '|' && !quoted) out.push('');
    else out[out.length - 1] += ch;
  }
  return out.map((s) => s.trim());
};

/** Why a command would not be auto-approved: shell syntax outside quotes, or a command with no allow rule. */
const problems = (command: string) => {
  const found: string[] = [];
  const unquoted = command.replace(/<[a-z.]+>/g, 'x').replace(/'[^']*'/g, "''");
  if (/[;&$`<>]|(^|\s)\w+=/.test(unquoted)) found.push('shell syntax outside quotes');
  for (const segment of segments(command)) {
    if (!allowedPrefixes.some((p) => segment.startsWith(`${p} `))) found.push(`not allowlisted: "${segment}"`);
  }
  return found;
};

/** The raw trace commands the Skill documented until Stage 3.6 (Skill bb6a78c5). */
const RAW_TRACE_COMMANDS = [
  'unzip -l <trace.zip>',
  `unzip -p <trace.zip> '*.trace' | grep -E '"error"|"console"|pageError' | head -n 30`,
  `unzip -p <trace.zip> '*.network' | grep -E '"status":\\s*[45][0-9]{2}|"failure"' | head -n 20`,
  `unzip -p <trace.zip> '*.network' | grep -oE '"url":"[^"]*"|"_wasFulfilled":true' | head -n 40`,
  `grep -a '_wasFulfilled' <trace.zip>`,
  'head -c 4096 <trace.zip>',
];

describe('investigate-failure Skill: permission surface', () => {
  test('the Skill frontmatter grants exactly the CLI\'s Bash patterns, which are only ls', () => {
    const line = /^allowed-tools: (.+)$/m.exec(skill)?.[1] ?? '';
    const bash = line.split(', ').filter((t) => t.startsWith('Bash('));
    assert.deepEqual(bash, ALLOWED_TOOLS.filter((t) => t.startsWith('Bash(')));
    assert.deepEqual(bash, ['Bash(ls *)']);
  });

  test('the one documented shell command (ls -l for modification times) is allowlisted', () => {
    const documented = [...evidenceStep.matchAll(/`((?:ls|unzip|grep|head|cat|tail) [^`]+)`/g)].map((m) => m[1]!);
    assert.deepEqual(documented, ['ls -l --time-style=full-iso <file>']);
    assert.deepEqual(problems(documented[0]!), []);
  });

  test('raw trace archive commands are no longer approved', () => {
    for (const command of RAW_TRACE_COMMANDS) assert.notDeepEqual(problems(command), [], command);
  });

  test('the checker still rejects the compound command denied in the S07 live run', () => {
    const denied = `T=test-results/x/trace.zip; unzip -l $T; echo ---; unzip -p $T '*.network' | grep -oE '"url":"[^"]*"' | head -n 40; echo ---; unzip -p $T '*.trace' | grep -E '"console"|pageError' | head -n 20 | cut -c1-400`;
    const found = problems(denied);
    assert.ok(found.includes('shell syntax outside quotes'), found.join('; '));
    assert.ok(found.some((f) => f.includes('cut -c1-400')), found.join('; '));
  });
});

describe('investigate-failure Skill: trace evidence', () => {
  test('get_trace_summary is the only way into a trace; no archive commands remain', () => {
    assert.doesNotMatch(skill, /unzip|zipinfo|Fallback trace commands/);
    assert.match(traceStep, /\*\*`get_trace_summary` is the only way into a trace\.\*\* Never open, list or search a trace archive/);
    assert.match(traceStep, /never retry a denied call in another form/);
  });

  test('unsupported, unavailable, denied and failed summaries make the trace present but not inspectable', () => {
    assert.match(traceStep, /- `unsupported`: .*present but not inspectable.*`trace\.reasons`/);
    assert.match(traceStep, /If the tool is unavailable or denied, or the call fails, the trace is present but not inspectable/);
    assert.match(traceStep, /- `missing`: .*⚠️ not available \(missing\)/);
  });

  test('keeps evidence reporting honest when the trace was not inspected', () => {
    assert.match(traceStep, /Never say that a trace you didn't inspect that way contains, or doesn't contain/);
    assert.match(traceStep, /\*\*Missing\*\*: .*`exists` is `false`.*the summary was `missing`/);
    assert.match(traceStep, /\*\*Present but not inspectable\*\*: .*unavailable, denied or failed, or returned `unsupported`.*with the reason.*lower your confidence: don't rate it \*\*High\*\*/s);
    assert.match(skill, /Cite a trace fact only if a successful `get_trace_summary` result \(status `ok` or `partial`\) returned it\./);
  });
});

describe('investigate-failure Skill: report clarity and classification', () => {
  test('Observed holds only retrieved facts; causes go in Inference, unknowns in Uncertain', () => {
    assert.match(skill, /\*\*Observed\*\*: only facts a tool result or artifact directly returned.*No cause/);
    assert.match(skill, /\*\*Inference\*\*: the causal interpretation/);
    assert.match(skill, /\*\*Uncertain\*\*: what the evidence leaves open/);
    assert.match(skill, /write two points: the fact as Observed, its meaning as Inference/);
    assert.match(skill, /conclusions go in Inference points, never in Observed ones/);
  });

  test('read-only rules, evidence order and classifications are unchanged', () => {
    assert.match(skill, /^disallowed-tools: Edit, Write, NotebookEdit$/m);
    assert.match(skill, /\*\*Read-only\.\*\* Do not edit files, rerun tests/);
    assert.match(skill, /\*\*Evidence only\.\*\* Every finding must cite an artifact or MCP result you actually obtained/);
    const order = ['1. **Test source.**', '2. **error-context.md.**', '3. **Screenshot.**', '4. **Trace, through `get_trace_summary`.**'];
    const at = order.map((o) => skill.indexOf(o));
    assert.ok(at.every((i, k) => i > 0 && (k === 0 || i > at[k - 1]!)), 'evidence priority order changed');
    for (const c of ['Test-code defect', 'Application defect', 'Environment issue', 'Inconclusive']) assert.match(skill, new RegExp(`- \\*\\*${c}\\*\\*: `));
  });

  test('route markers are observations: the old "_wasFulfilled means mocked" rule is gone', () => {
    assert.doesNotMatch(skill, /Mocked responses are not application defects/);
    assert.match(skill, /\*\*A status code or route marker never classifies a failure on its own\.\*\*/);
    assert.match(traceStep, /`fulfilled` means a route handler answered the request\. It does \*\*not\*\* mean the test invented the response/);
  });
});

// R5 Increment 3: the test-code assessment and attempt-level trace provenance. Text checks on the
// instruction contract only; whether a model follows them is a question for live runs.
describe('investigate-failure Skill: test-code assessment (R5 Increment 3)', () => {
  const classifyStep = section('## Step 4', '## Step 5');
  const assessment = section('**Assess the test code explicitly.**', '**Several defects.**');

  test('the assessment is explicit, evidence-based, and one of three outcomes besides a classified test-code defect', () => {
    assert.match(assessment, /State your conclusion about the test code in one analysis point, based on the evidence you inspected\./);
    assert.match(assessment, /For a Test-code defect, that is the defect you classified on\./);
    assert.match(assessment, /- \*\*Correct for this failure\*\* \(Inference\): /);
    assert.match(assessment, /- \*\*A specific test-code defect as well\*\* \(Inference\): name the line and the mistake, in its own point\./);
    assert.match(assessment, /- \*\*Not established\*\* \(Uncertain\): .*Name the missing evidence\./);
  });

  test('"correct" needs the checked steps and a source that matches the run; an application failure alone never shows it', () => {
    assert.match(assessment, /Correct for this failure\*\* \(Inference\): the steps on the failure path do what the application should support, the source matches the run, and nothing in the source or the artifacts points to a test mistake\. Say what you checked/);
    assert.match(assessment, /An application failure alone never shows that the test is correct\./);
    // The cases that leave correctness open: no source, a source/artifact mismatch, an uninspected route handler.
    assert.match(assessment, /Not established\*\* \(Uncertain\): .*the source wasn't available, it doesn't match the run, or a route handler's effect couldn't be inspected/);
  });

  test('evidence collection: reuse what is enough, no calls only for the assessment, never skip what the classification needs', () => {
    assert.match(assessment, /Use the evidence you already have when it is sufficient\. Avoid redundant tool calls, but don't skip evidence necessary to support your conclusions\./);
  });

  test('several defects keep the four classes and exactly one classification; an undecided cause stays Inconclusive', () => {
    const several = classifyStep.slice(classifyStep.indexOf('**Several defects.**'));
    assert.match(several, /Still pick exactly one classification: the one the evidence shows caused the observed failure\./);
    assert.match(several, /Describe any other defect in its own analysis point\./);
    assert.match(several, /If the evidence can't establish which defect caused the failure, classify \*\*Inconclusive\*\* and say what would decide it\./);
    assert.match(skill, /## Step 4: Classify\n\nPick exactly one:/);
  });

  test('the fix states that a correct test needs no change, and optional hardening is labelled as such', () => {
    assert.match(skill, /If the test is correct, say it needs no change; label any optional test hardening as optional and not a fix for this failure/);
  });
});

describe('investigate-failure Skill: attempt-level trace provenance (R5 Increment 3)', () => {
  const attribution = section('**Attribute trace facts to their attempt.**', '## Step 4');

  test('outcome, attachment and inspected contents are kept apart, each with its retry', () => {
    assert.match(attribution, /Keep three facts apart and name the retry for each: the attempt's outcome \(from `get_failure_details`\), whether it has a trace attachment \(Step 2\), and what `get_trace_summary` returned for it\./);
    assert.match(attribution, /Name the retry with every trace fact, in analysis points too/);
    assert.match(attribution, /Report an attempt without a trace as a fact about its attachments .*not as a statement about trace contents\./);
  });

  test('cross-attempt reasoning stays possible, but one attempt\'s findings are never observations about another', () => {
    assert.match(attribution, /Findings from one attempt must not be presented as observations about another attempt\./);
    assert.match(attribution, /Compare attempts when their own evidence supports it, and label a cross-attempt explanation as an Inference, or as Uncertain when an attempt's evidence is missing/);
    assert.doesNotMatch(skill, /says nothing about another attempt/);
  });

  test('the report template lists one trace row per retry called and names attempts without a trace', () => {
    assert.match(skill, /- ✅\/⚠️\/⏭️ Trace — `<path>` \(`get_trace_summary` retry N: <status>; .*one row per retry you called it for, and name the attempts that have no trace attachment\)/);
  });
});

describe('investigate-failure Skill: scenario-agnostic', () => {
  test('no scenario IDs, canaries or scenario fixture details (routes, names, texts) in the Skill', () => {
    assert.doesNotMatch(skill, /\bS\d{2}\b|TDCANARY|canary/i);
    assert.doesNotMatch(skill, /\/api\/|\/reports|monthly|profile|Dana|Acme|\.csv|Service Unavailable/i);
  });
});
