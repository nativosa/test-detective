import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, test } from 'node:test';

// Static checks on the local development workflow (Workflow Stage 1A): the issue-to-pr Skill, its three
// subagents, the handoff directory and the offline PR check. These are text checks on configuration
// files, not model behavior: they show the configuration says the right things, not that a session obeys.

const read = (p: string) => readFile(new URL(`../../../${p}`, import.meta.url), 'utf8');

/** Top-level `key: value` lines of a Markdown file's YAML frontmatter (the subset these files use). */
const frontmatter = (text: string) => {
  const block = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text)?.[1];
  assert.ok(block !== undefined, 'frontmatter block');
  const out: Record<string, string> = {};
  for (const line of block.split(/\r?\n/)) {
    const kv = /^([A-Za-z-]+):\s*(.*)$/.exec(line);
    if (kv) out[kv[1]!] = kv[2]!.replace(/^"(.*)"$/, '$1');
  }
  return out;
};
const list = (value: string | undefined) => (value ?? '').split(',').map((s) => s.trim()).filter(Boolean);

const skill = await read('.claude/skills/issue-to-pr/SKILL.md');
const skillFm = frontmatter(skill);
const pkg = JSON.parse(await read('package.json')) as { scripts: Record<string, string> };
const ci = await read('.github/workflows/offline-checks.yml');

/** The body of the `## …` section whose heading starts with `heading`, up to the next `## ` heading. */
const section = (heading: string) => {
  const start = skill.indexOf(`\n## ${heading}`);
  assert.ok(start >= 0, `section "${heading}"`);
  const next = skill.indexOf('\n## ', start + 1);
  return skill.slice(start, next < 0 ? undefined : next);
};

const GATES = ['typecheck', 'test:mcp', 'test:agent', 'test:eval', 'test:workflow'];
/** Gates the PR check can't run: the runner is an elevated administrator without 8.3 short names. */
const LOCAL_ONLY_GATES = ['test:eval'];
/** Commands that use the network, a browser or a model, or write evaluation artifacts. */
const FORBIDDEN_COMMANDS = [/^npm test\b/, /^npm run (investigate|eval|test:repeat|test:headed|test:ui|test:debug|report)\b/, /playwright/];
const WRITE_TOOLS = ['Edit', 'Write', 'NotebookEdit', 'Bash', 'PowerShell', 'Agent'];
const MAX_CORRECTION_CYCLES = 2;

describe('issue-to-pr Skill: invocation', () => {
  test('is a project Skill whose name matches its folder', () => {
    assert.equal(skillFm.name, 'issue-to-pr');
    assert.ok((skillFm.description ?? '').length > 40, 'has a description');
    assert.ok(skillFm['argument-hint'], 'documents its argument');
  });

  test('runs only on explicit user invocation and pre-approves no tool', () => {
    assert.equal(skillFm['disable-model-invocation'], 'true', 'Claude must not start it on its own');
    assert.notEqual(skillFm['user-invocable'], 'false', 'the user can still invoke it');
    assert.equal(skillFm['allowed-tools'], undefined, 'no tool is approved without a prompt');
  });
});

describe('issue-to-pr Skill: sequence and handoffs', () => {
  test('defines the stages in the required order', () => {
    const steps = [...skill.matchAll(/^## Step (\d+) — (.+)$/gm)].map((m) => [Number(m[1]), m[2]]);
    assert.deepEqual(steps, [
      [0, 'Preflight'],
      [1, 'Requirement'],
      [2, 'Planning'],
      [3, 'Plan validation'],
      [4, 'Implementation'],
      [5, 'Independent review'],
      [6, 'Deterministic test gates'],
      [7, 'Decision and bounded correction'],
      [8, 'Draft PR'],
    ]);
  });

  test('delegates each role to its own subagent', () => {
    assert.match(section('Step 2'), /`workflow-planner` subagent/);
    assert.match(section('Step 4'), /`workflow-implementer` subagent/);
    assert.match(section('Step 5'), /`workflow-reviewer` subagent/);
    assert.match(section('Step 7'), /`workflow-implementer`/);
    assert.doesNotMatch(section('Step 5'), /workflow-implementer/, 'the reviewer is never the implementer');
  });

  test('writes every documented handoff file in a step', () => {
    const files = [...section('Handoff files').matchAll(/^\| `([^`]+)` \|/gm)].map((m) => m[1]!);
    assert.deepEqual(files, ['requirement.md', 'plan.md', 'implementation.md', 'changed-files.txt', 'diff.patch', 'review.md', 'gates.md', 'pr-body.md', 'status.json']);
    const steps = skill.slice(skill.indexOf('\n## Step 0'));
    for (const file of files) assert.ok(steps.includes(file), `${file} is written or read in a step`);
  });

  test('documents a status.json example that parses and names every field the steps use', () => {
    const example = /`status\.json`[^\n]*\n\n```json\n([\s\S]*?)\n```/.exec(skill)?.[1];
    assert.ok(example, 'status.json example');
    const status = JSON.parse(example) as Record<string, unknown>;
    for (const key of ['runId', 'requirementSource', 'branch', 'baseCommit', 'stage', 'state', 'cycle', 'planValidation', 'approvals', 'reviewVerdicts', 'gates', 'guards', 'stopReason', 'prUrl', 'updatedAt']) {
      assert.ok(key in status, `status.json has ${key}`);
    }
  });

  test('keeps the handoff directory gitignored', async () => {
    assert.match(await read('.gitignore'), /^\.workflow\/$/m);
    assert.match(section('Step 0'), /git check-ignore -q \.workflow\//);
  });
});

describe('issue-to-pr Skill: policies', () => {
  test('gates are exactly the offline scripts, each defined in package.json', () => {
    const block = /### Gate commands\n\n```sh\n([\s\S]*?)\n```/.exec(skill)?.[1];
    assert.ok(block, 'gate command block');
    const commands = block.split('\n');
    assert.deepEqual(commands, GATES.map((s) => `npm run ${s}`));
    for (const s of GATES) assert.ok(pkg.scripts[s], `package.json defines ${s}`);
    for (const c of commands) for (const f of FORBIDDEN_COMMANDS) assert.doesNotMatch(c, f);
  });

  test('test:workflow runs only node:test files outside Playwright\'s testDir', () => {
    assert.equal(pkg.scripts['test:workflow'], 'node --test --test-reporter=spec "src/workflow/test/*.test.ts"');
  });

  test(`allows at most ${MAX_CORRECTION_CYCLES} correction cycles and stops on repeated failures`, () => {
    assert.match(section('Policies'), /\*\*At most two correction cycles\.\*\*/);
    assert.match(section('Policies'), /There is never a cycle 3\./);
    const decision = section('Step 7');
    assert.match(decision, new RegExp(`\`cycle\` < ${MAX_CORRECTION_CYCLES}`));
    assert.match(decision, /correction limit reached/);
    assert.match(decision, /repeated failure/);
  });

  test('stops on every documented failure condition', () => {
    const stopping = section('Stopping');
    for (const trigger of [/preflight check fails/, /BLOCKED or fails validation/, /doesn't approve/, /deleted, skipped or weakened/, /security concern/, /guard changed/, /correction limit/, /failure repeats/, /permission prompt is denied/]) {
      assert.match(stopping, trigger);
    }
    assert.match(stopping, /never reset, revert, stash or delete the work/);
  });

  test('blocks implementation on unresolved critical requirements and asks before implementing', () => {
    assert.match(section('Policies'), /No implementation with unresolved critical requirements/);
    const validation = section('Step 3');
    assert.match(validation, /no `\[Critical\]` item/);
    assert.match(validation, /Proceed only on an explicit yes/);
  });

  test('runs agents sequentially and never treats self-reports as evidence', () => {
    assert.match(section('Policies'), /Never run them in parallel or in the background\./);
    assert.match(section('Policies'), /An agent's claim that tests pass is never test evidence\./);
  });

  test('ends at a draft PR after explicit approval, and never merges or deploys', () => {
    const pr = section('Step 8');
    assert.match(pr, /ask for explicit approval to commit, push the branch and open a draft PR/);
    assert.match(pr, /gh pr create --draft /);
    assert.match(pr, /`git add -- <paths>` \(never `git add -A` or `git add \.`\)/, 'stages explicit paths only');
    for (const line of skill.split('\n').filter((l) => /gh pr merge|gh pr ready|deploy/i.test(l))) {
      assert.match(line, /Never/, `only forbidden: ${line}`);
    }
  });

  test('never modifies secrets or credentials', () => {
    assert.match(section('Policies'), /\*\*Never modify secrets or credentials\*\*/);
  });
});

/** Step n's text up to the next `## Step` heading (Step 1's template contains its own `## ` lines). */
const step = (n: number) => skill.slice(skill.indexOf(`\n## Step ${n} `), skill.indexOf(`\n## Step ${n + 1} `));

describe('issue-to-pr Skill: checkpoint C1', () => {
  const C1_LINE = 'Checkpoint C1 reached. Review PASS. No quality gates have run. Reply resume C1 to continue, or stop.';
  const intro = skill.slice(0, skill.indexOf('\n## Policies'));

  test('is opt-in through an exact argument prefix and recorded only in status.json', () => {
    assert.match(intro, /starts with exactly `--checkpoint C1`/);
    assert.match(intro, /A run without the prefix never writes `checkpoint`/);
    assert.match(step(1), /in a C1 run, also `checkpoint: \{ id: "C1", state: "requested"/);
    assert.doesNotMatch(step(1).split('```')[1] ?? '', /checkpoint/i, 'the requirement.md template never mentions it');
    for (const n of [2, 4, 5, 7]) {
      const tasks = step(n).split('\n').filter((l) => l.trimStart().startsWith('> '));
      assert.ok(tasks.length > 0, `Step ${n} has an agent task`);
      for (const task of tasks) assert.doesNotMatch(task, /checkpoint/i, `Step ${n} agent task`);
    }
  });

  test('status.json documents the checkpoint states, written only in C1 runs', () => {
    const example = /`status\.json`[^\n]*\n\n```json\n([\s\S]*?)\n```/.exec(skill)?.[1];
    const cp = (JSON.parse(example!) as { checkpoint?: { id: string; state: string } }).checkpoint;
    assert.deepEqual(cp && { id: cp.id, state: cp.state }, { id: 'C1', state: 'requested | pending | resumed' });
    assert.match(section('Handoff files'), /`checkpoint` exists only in runs that requested C1/);
  });

  test('pauses after review.md is saved and before Step 6, by ending the turn', () => {
    const review = step(5);
    const saved = review.indexOf('Append its final message to `review.md`');
    const pause = review.indexOf('**Checkpoint C1.**');
    assert.ok(saved >= 0 && pause > saved, 'review.md is saved before the pause');
    assert.ok(review.includes(C1_LINE), 'the fixed checkpoint line');
    assert.match(review, /end your turn without another tool call/);
    assert.match(review, /`checkpoint\.state: "pending"`/);
    assert.match(review, /If the verdict is not PASS, stop/);
  });

  test('resumes only on the exact reply and records it before Step 6', () => {
    const review = step(5);
    assert.match(review, /Only the reply `resume C1` continues: set `checkpoint\.state: "resumed"`[^\n]*then go to Step 6/);
    assert.match(review, /The reply `stop` stops/);
    assert.match(review, /Any other reply leaves the checkpoint pending/);
  });

  test('Step 6 runs no gate while a checkpoint is not resumed', () => {
    const gates = step(6);
    const guard = gates.indexOf("whose `state` isn't `resumed`, don't run any gate");
    assert.ok(guard >= 0 && guard < gates.indexOf('Run each gate command') && guard < gates.indexOf('### Gate commands'));
    assert.match(section('Stopping'), /checkpoint C1/);
  });

  test('leaves the correction cycle unchanged', () => {
    assert.doesNotMatch(step(7), /checkpoint/i);
  });
});

describe('issue-to-pr Skill: checkpoint C0', () => {
  const C0_LINE = 'Checkpoint C0 reached. Implementation checks passed. No review has run. Reply resume C0 to continue, or stop.';
  const REVIEW_TASK = '> Review cycle <n> of `.workflow/<run-id>/`: requirement.md, plan.md, implementation.md, changed-files.txt and diff.patch (base commit <sha>)<, and gates.md from the previous cycle>. Follow your output format exactly.';
  const intro = skill.slice(0, skill.indexOf('\n## Policies'));

  test('is opt-in through an exact argument prefix, and every other --checkpoint argument is refused', () => {
    assert.match(intro, /starts with exactly `--checkpoint C0`/);
    assert.match(intro, /Any other argument that starts with `--checkpoint` \(anything but this prefix and the C0 and CR prefixes below\) is refused before Step 0\./);
    assert.match(intro, /A run has at most one checkpoint/);
  });

  test('is recorded only in status.json, with its own id', () => {
    assert.match(step(1), /in a C0 run, also `checkpoint: \{ id: "C0", state: "requested"/);
    assert.match(section('Handoff files'), /`checkpoint` exists only in runs that requested C1 or C0/);
    assert.match(section('Handoff files'), /Its `id` is the requested checkpoint, `C1` or `C0`\./);
  });

  test('pauses after the cycle 0 implementation checks and before the review, by ending the turn', () => {
    const impl = step(4);
    const pause = impl.indexOf('**Checkpoint C0.**');
    assert.ok(pause > impl.indexOf('5. Look for weakened tests') && pause > impl.indexOf('If the implementer\'s status is BLOCKED'), 'after checks 1–5');
    assert.match(impl, /\{ id: "C0", state: "requested" \}`, only in cycle 0, and only after checks 1–5 passed/);
    assert.ok(impl.includes(C0_LINE), 'the fixed checkpoint line');
    assert.match(impl.slice(pause), /`checkpoint\.state: "pending"`[^\n]*end your turn without another tool call/);
    assert.ok(!skill.slice(skill.indexOf('\n## Step 5 ')).includes('**Checkpoint C0.**'), 'not after the review');
  });

  test('resumes only on the exact reply, reruns checks 1–5, then reviews with the unchanged task', () => {
    const impl = step(4);
    assert.match(impl, /Only the reply `resume C0` continues: set `checkpoint\.state: "resumed"`[^\n]*then rerun checks 1–5 above \(rewriting `changed-files\.txt` and `diff\.patch`\), then go to Step 5 and use its task exactly as written\./);
    assert.match(impl, /The reply `stop` stops with `stopReason: "stopped at checkpoint C0"`/);
    assert.match(impl, /Any other reply leaves the checkpoint pending/);
    assert.deepEqual(step(5).split('\n').filter((l) => l.startsWith('> ')), [REVIEW_TASK], 'the reviewer task is unchanged');
  });

  test('Step 5 starts no reviewer while C0 is not resumed, and only C1 stops on a non-PASS verdict', () => {
    const review = step(5);
    const guard = review.indexOf("`checkpoint` with `id: \"C0\"` whose `state` isn't `resumed`, don't start the reviewer");
    assert.ok(guard >= 0 && guard < review.indexOf('Delegate to the `workflow-reviewer` subagent'), 'guard before the delegation');
    assert.match(review, /stop with `stopReason: "checkpoint C0 not resumed"`/);
    assert.match(review, /\*\*Checkpoint C1\.\*\* Only in a run whose `status\.json` has `checkpoint` `\{ id: "C1", state: "requested" \}`/);
    assert.match(review, /a C0 run skips this block/);
  });

  test('is listed under Stopping and leaves the correction cycle unchanged', () => {
    assert.match(section('Stopping'), /`stop` at checkpoint C0, or a requested checkpoint C0 wasn't resumed/);
    assert.doesNotMatch(step(7), /checkpoint|C0/i);
  });
});

describe('issue-to-pr Skill: checkpoint CR', () => {
  const CR_LINE = 'Checkpoint CR reached (cycle <n>). Implementation checks passed. No review has run for this cycle. Reply resume CR <n> to continue, or stop.';
  const REVIEW_TASK = '> Review cycle <n> of `.workflow/<run-id>/`: requirement.md, plan.md, implementation.md, changed-files.txt and diff.patch (base commit <sha>)<, and gates.md from the previous cycle>. Follow your output format exactly.';
  const intro = skill.slice(0, skill.indexOf('\n## Policies'));
  const impl = step(4);
  const block = impl.slice(impl.indexOf('**Checkpoint CR.**'));

  test('is opt-in through an exact argument prefix, with one checkpoint per run', () => {
    const paragraph = intro.slice(intro.indexOf('**Checkpoint CR'));
    assert.match(paragraph, /starts with exactly `--checkpoint CR` followed by a space or a line break/);
    assert.match(paragraph, /pauses at checkpoint CR \(Step 4\) in every cycle, after that cycle's implementation checks and before its independent review/);
    assert.match(paragraph, /If the rest still starts with `--checkpoint`, refuse it before Step 0\./);
    assert.match(paragraph, /A run without this prefix behaves exactly as without this paragraph\./);
  });

  test('is recorded only in status.json, with one entry per cycle from cycle 0 on', () => {
    assert.match(step(1), /in a CR run, also `checkpoint: \{ id: "CR", requestedAt: <now>, cycles: \[\{ cycle: 0, state: "requested", requestedAt: <now>, pendingAt: null, resumedAt: null \}\] \}`/);
    const example = /In a CR run, `checkpoint` has[^\n]*\n\n```json\n([\s\S]*?)\n```/.exec(skill)?.[1];
    assert.ok(example, 'CR status.json example');
    const cp = (JSON.parse(example) as { checkpoint: { id: string; cycles: { cycle: number; state: string }[] } }).checkpoint;
    assert.equal(cp.id, 'CR');
    assert.deepEqual(cp.cycles.map((e) => e.cycle), [0, 1]);
    assert.equal(cp.cycles[0]!.state, 'resumed', 'every entry but the last is resumed');
    assert.match(section('Handoff files'), /the last entry is the \*\*current entry\*\*\. Entries exist only for cycles 0, 1 and 2\./);
    for (const n of [2, 4, 5, 7]) {
      for (const task of step(n).split('\n').filter((l) => l.trimStart().startsWith('> '))) assert.doesNotMatch(task, /\bCR\b|checkpoint/i, `Step ${n} agent task`);
    }
  });

  test('rearms before check 1, at most once per correction cycle, and never above cycle 2', () => {
    const pointer = impl.indexOf('In a CR run, apply rule 1 of checkpoint CR (below) before check 1.');
    assert.ok(pointer > impl.indexOf('Append its final message to `implementation.md`') && pointer < impl.indexOf('1. `git branch --show-current`'), 'after the report is saved, before check 1');
    assert.match(block, /in every cycle, including the corrections, where Step 7 repeats checks 1–5/);
    assert.match(block, /`\{ cycle: <n>, state: "requested" \}`, or `\{ cycle: <n>, state: "resumed" \}` \(the checks rerun after a resume\): change nothing;/);
    assert.match(block, /in cycle 1 or 2, `\{ cycle: <n−1>, state: "resumed" \}`: these are the cycle's first checks, so append `\{ cycle: <n>, state: "requested"/);
    assert.match(block, /This is the only place an entry is appended: at most once per cycle, and never for a cycle above 2;/);
    assert.match(block, /anything else \(no `cycles`, an entry whose `cycle` isn't its position, an earlier entry that isn't `resumed`, a `pending` current entry, or a current entry for another cycle\): stop with `stopReason: "checkpoint CR inconsistent"` before any check\./);
  });

  test('pauses after checks 1–5 by ending the turn, and not again after a resume', () => {
    const pause = impl.indexOf('**Checkpoint CR.**');
    assert.ok(pause > impl.indexOf('5. Look for weakened tests') && pause > impl.indexOf('If the implementer\'s status is BLOCKED'), 'after checks 1–5');
    assert.ok(block.includes(CR_LINE), 'the fixed checkpoint line');
    assert.match(block, /\*\*After checks 1–5 passed\*\*, if the current entry is `\{ cycle: <n>, state: "requested" \}`: set its `state: "pending"` and `pendingAt`/);
    assert.match(block, /`stage: implementation` \(cycle 0\) or `stage: correction` \(cycles 1 and 2\) and `state: awaiting-approval`/);
    assert.match(block, /with `<n>` replaced by the cycle number, and end your turn without another tool call/);
    assert.match(block, /If the current entry is already `resumed`, don't pause again: go to Step 5\./);
  });

  test('resumes only on the current cycle\'s exact reply, reruns checks 1–5, then reviews with the unchanged task', () => {
    assert.match(block, /Only the reply `resume CR <n>` with the current entry's cycle number continues: set the entry's `state: "resumed"` and `resumedAt`[^\n]*then rerun checks 1–5 above \(rewriting `changed-files\.txt` and `diff\.patch`; rule 1 changes nothing then\), then go to Step 5 and use its task exactly as written\./);
    assert.match(block, /The reply `stop` stops with `stopReason: "stopped at checkpoint CR \(cycle <n>\)"`/);
    assert.match(block, /Any other reply leaves the checkpoint pending, including `resume CR` with another cycle number \(a stale or duplicated resume from an earlier pause\), `resume CR` without a number, `resume C0` and `resume C1`/);
    assert.match(block, /A `resume CR` message that doesn't answer the line of a pending entry never changes the checkpoint\./);
    assert.deepEqual(step(5).split('\n').filter((l) => l.startsWith('> ')), [REVIEW_TASK], 'the reviewer task is unchanged');
  });

  test('Steps 5 and 6 start no reviewer and run no gate before the current cycle has resumed', () => {
    const notResumed = (verb: string) => `In a CR run, if the current entry of \`checkpoint.cycles\` isn't \`{ cycle: <n>, state: "resumed" }\` for this cycle, don't ${verb}: stop with \`stopReason: "checkpoint CR not resumed (cycle <n>)"\`.`;
    const review = step(5);
    const g5 = review.indexOf(notResumed('start the reviewer'));
    assert.ok(g5 >= 0 && g5 < review.indexOf('Delegate to the `workflow-reviewer` subagent'), 'Step 5 guard before the delegation');
    const gates = step(6);
    const g6 = gates.indexOf(notResumed('run any gate'));
    assert.ok(g6 >= 0 && g6 < gates.indexOf('Run each gate command') && g6 < gates.indexOf('### Gate commands'), 'Step 6 guard before any gate');
    assert.match(gates, /First, if `status\.json` has a C1 or C0 `checkpoint` whose `state` isn't `resumed`, don't run any gate/, 'the single-state guard covers C1 and C0 only');
  });

  test('is listed under Stopping and leaves Step 7 unchanged', () => {
    assert.match(section('Stopping'), /`stop` at checkpoint CR, a requested checkpoint CR wasn't resumed for the current cycle before the review or the gates, or its record is inconsistent/);
    const decision = step(7);
    assert.doesNotMatch(decision, /\bCR\b|checkpoint/i);
    assert.match(decision, /Then repeat Steps 4 \(checks 1–5\), 5 and 6 for the new cycle\./, 'corrections reach the CR rules through Step 4');
    assert.match(decision, /- \*\*Otherwise:\*\* stop with `stopReason: "correction limit reached"`\./);
  });

  test('keeps C0, C1 and ordinary runs on their own rules', () => {
    const c0 = impl.slice(impl.indexOf('**Checkpoint C0.**'), impl.indexOf('**Checkpoint CR.**'));
    const c1 = step(5).slice(step(5).indexOf('**Checkpoint C1.**'));
    assert.ok(c0.length > 0 && c1.length > 0);
    for (const b of [c0, c1]) assert.doesNotMatch(b, /\bCR\b/);
    for (const n of [4, 5, 6]) {
      const outside = step(n).replace(block, '').split(/\n\n/).filter((p) => /\bCR\b/.test(p));
      for (const p of outside) assert.match(p.trim(), /^In a CR run, /, `Step ${n}: CR text outside its block is scoped to CR runs`);
    }
  });

  // A reference model of the CR rules above (Steps 1, 4, 5 and 6), run over the design's transition table. It checks
  // that the rules, as written, give the intended transitions. It is not the orchestrator: it can't show that a
  // session follows them.
  type CrState = 'requested' | 'pending' | 'resumed';
  type CrEntry = { cycle: number; state: CrState };
  type Cycles = readonly CrEntry[] | undefined;
  const INCONSISTENT = 'checkpoint CR inconsistent';
  const line = (n: number) => CR_LINE.replaceAll('<n>', String(n));
  const model = {
    start: (): CrEntry[] => [{ cycle: 0, state: 'requested' }],
    /** Rule 1, before check 1. */
    arm(cycles: Cycles, n: number): { cycles: Cycles; stop?: string } {
      const valid = Array.isArray(cycles) && cycles.length > 0 && cycles.every((e, i) => e.cycle === i && ['requested', 'pending', 'resumed'].includes(e.state) && (i === cycles.length - 1 || e.state === 'resumed'));
      const cur = valid ? cycles.at(-1)! : undefined;
      if (cur?.cycle === n && cur.state !== 'pending') return { cycles };
      if (cur && n >= 1 && n <= 2 && cur.cycle === n - 1 && cur.state === 'resumed') return { cycles: [...cycles!, { cycle: n, state: 'requested' }] };
      return { cycles, stop: INCONSISTENT };
    },
    /** Rule 2, after checks 1–5 passed (rule 1 has passed, so the current entry is this cycle's). */
    afterChecks(cycles: readonly CrEntry[], n: number): { cycles: readonly CrEntry[]; shown?: string; next?: 'Step 5' } {
      const cur = cycles.at(-1)!;
      if (cur.state === 'requested') return { cycles: [...cycles.slice(0, -1), { cycle: n, state: 'pending' }], shown: line(n) };
      return { cycles, next: 'Step 5' };
    },
    /** Rule 3, a reply while the line is shown. */
    reply(cycles: readonly CrEntry[], n: number, text: string): { cycles: readonly CrEntry[]; shown?: string; stop?: string; next?: 'rerun checks 1–5' } {
      const cur = cycles.at(-1)!;
      if (cur.cycle !== n || cur.state !== 'pending') return { cycles };
      if (text === `resume CR ${n}`) return { cycles: [...cycles.slice(0, -1), { cycle: n, state: 'resumed' }], next: 'rerun checks 1–5' };
      if (text === 'stop') return { cycles, stop: `stopped at checkpoint CR (cycle ${n})` };
      return { cycles, shown: line(n) };
    },
    /** The Step 5 and Step 6 guards. */
    guard(cycles: Cycles, n: number): { stop?: string } {
      const cur = cycles?.at(-1);
      return cur?.cycle === n && cur.state === 'resumed' ? {} : { stop: `checkpoint CR not resumed (cycle ${n})` };
    },
    /** Step 7, unchanged (no checkpoint rule). */
    decide(n: number, passed: boolean): { cycle?: number; stop?: string; next?: 'Step 8' } {
      if (passed) return { next: 'Step 8' };
      return n < 2 ? { cycle: n + 1 } : { stop: 'correction limit reached' };
    },
  };

  /** One cycle through the CR rules with a valid resume: arm, checks, pause, resume, rerun, guards. */
  const cycle = (cycles: Cycles, n: number) => {
    const armed = model.arm(cycles, n);
    assert.equal(armed.stop, undefined, `cycle ${n} arms`);
    const paused = model.afterChecks(armed.cycles!, n);
    assert.equal(paused.shown, line(n), `cycle ${n} pauses with its own line`);
    assert.deepEqual(model.guard(paused.cycles, n), { stop: `checkpoint CR not resumed (cycle ${n})` }, 'no review or gate while pending');
    const resumed = model.reply(paused.cycles, n, `resume CR ${n}`);
    assert.equal(resumed.next, 'rerun checks 1–5');
    const rerun = model.arm(resumed.cycles, n);
    assert.deepEqual(rerun, { cycles: resumed.cycles }, 'the rerun changes nothing');
    assert.deepEqual(model.afterChecks(resumed.cycles, n), { cycles: resumed.cycles, next: 'Step 5' }, 'no second pause');
    assert.deepEqual(model.guard(resumed.cycles, n), {}, 'review and gates may run');
    return resumed.cycles;
  };

  test('transitions: initialization, pause and resume in cycle 0, then exactly one rearm in cycles 1 and 2', () => {
    let cycles: Cycles = model.start();
    assert.deepEqual(cycles, [{ cycle: 0, state: 'requested' }]);
    cycles = cycle(cycles, 0);
    assert.deepEqual(cycles, [{ cycle: 0, state: 'resumed' }]);
    assert.deepEqual(model.decide(0, false), { cycle: 1 });
    cycles = cycle(cycles, 1);
    assert.deepEqual(cycles.map((e) => e.cycle), [0, 1], 'one entry added for cycle 1');
    assert.deepEqual(model.decide(1, false), { cycle: 2 });
    cycles = cycle(cycles, 2);
    assert.deepEqual(cycles, [0, 1, 2].map((c) => ({ cycle: c, state: 'resumed' })));
    assert.deepEqual(model.decide(2, false), { stop: 'correction limit reached' }, 'Step 7 ends the run after cycle 2');
    assert.deepEqual(model.arm(cycles, 3), { cycles, stop: INCONSISTENT }, 'no cycle 3 entry can be created');
  });

  test('transitions: stale, duplicate and wrong-cycle resumes leave the pause unchanged', () => {
    const pending = (n: number): CrEntry[] => [...Array.from({ length: n }, (_, c) => ({ cycle: c, state: 'resumed' as const })), { cycle: n, state: 'pending' }];
    const rows: [number, string][] = [
      [0, 'resume CR 1'], [0, 'resume CR'], [0, 'resume C0'], [0, 'resume C1'], [0, 'Resume CR 0'], [0, 'resume CR 0 now'],
      [1, 'resume CR 0'], [1, 'resume CR 2'],
      [2, 'resume CR 1'], [2, 'resume CR 0'], [2, 'resume CR 3'],
    ];
    for (const [n, text] of rows) assert.deepEqual(model.reply(pending(n), n, text), { cycles: pending(n), shown: line(n) }, `cycle ${n} pause, reply "${text}"`);
    const resumed: CrEntry[] = [{ cycle: 0, state: 'resumed' }, { cycle: 1, state: 'resumed' }];
    assert.deepEqual(model.reply(resumed, 1, 'resume CR 1'), { cycles: resumed }, 'a duplicate after the resume answers no pause');
    assert.deepEqual(model.reply(pending(1), 1, 'stop'), { cycles: pending(1), stop: 'stopped at checkpoint CR (cycle 1)' });
  });

  test('transitions: a missing or inconsistent record stops before any check', () => {
    const rows: [string, Cycles, number][] = [
      ['no cycles', undefined, 0],
      ['empty cycles', [], 0],
      ['cycle 0 still pending at cycle 1', [{ cycle: 0, state: 'pending' }], 1],
      ['cycle 0 never resumed at cycle 1', [{ cycle: 0, state: 'requested' }], 1],
      ['a gap: cycle 0 resumed at cycle 2', [{ cycle: 0, state: 'resumed' }], 2],
      ['checks while paused', [{ cycle: 0, state: 'resumed' }, { cycle: 1, state: 'pending' }], 1],
      ['an entry out of position', [{ cycle: 1, state: 'resumed' }], 2],
      ['an earlier entry not resumed', [{ cycle: 0, state: 'requested' }, { cycle: 1, state: 'requested' }], 1],
      ['a current entry for a later cycle', [{ cycle: 0, state: 'resumed' }, { cycle: 1, state: 'requested' }], 0],
      ['an unknown state', [{ cycle: 0, state: 'done' as CrState }], 0],
    ];
    for (const [name, cycles, n] of rows) assert.equal(model.arm(cycles, n).stop, INCONSISTENT, name);
  });

  test('transitions: no reviewer and no gate before the current cycle has resumed', () => {
    const rows: [string, Cycles, number][] = [
      ['cycle 0 requested', [{ cycle: 0, state: 'requested' }], 0],
      ['cycle 0 pending', [{ cycle: 0, state: 'pending' }], 0],
      ['cycle 1 requested', [{ cycle: 0, state: 'resumed' }, { cycle: 1, state: 'requested' }], 1],
      ['cycle 1 pending', [{ cycle: 0, state: 'resumed' }, { cycle: 1, state: 'pending' }], 1],
      ['cycle 1 never armed', [{ cycle: 0, state: 'resumed' }], 1],
      ['cycle 2 pending', [{ cycle: 0, state: 'resumed' }, { cycle: 1, state: 'resumed' }, { cycle: 2, state: 'pending' }], 2],
      ['no record', undefined, 0],
    ];
    for (const [name, cycles, n] of rows) assert.deepEqual(model.guard(cycles, n), { stop: `checkpoint CR not resumed (cycle ${n})` }, name);
  });
});

describe('workflow subagents', async () => {
  const agents = Object.fromEntries(
    await Promise.all(['workflow-planner', 'workflow-implementer', 'workflow-reviewer'].map(async (name) => [name, frontmatter(await read(`.claude/agents/${name}.md`))] as const)),
  );

  test('each has a valid configuration whose name matches its file', () => {
    for (const [file, fm] of Object.entries(agents)) {
      assert.equal(fm.name, file);
      assert.ok((fm.description ?? '').includes('issue-to-pr'), `${file} is scoped to the workflow`);
      assert.ok(list(fm.tools).length > 0, `${file} has an explicit tool allowlist`);
      assert.equal(fm.model, 'inherit');
      assert.equal(fm.skills, undefined, `${file} preloads no Skill`);
      assert.ok(!list(fm.tools).some((t) => t.startsWith('mcp__')), `${file} gets no investigation MCP tool`);
    }
  });

  for (const name of ['workflow-planner', 'workflow-reviewer']) {
    test(`${name} is read-only: no tool that writes files or runs commands`, () => {
      const fm = agents[name]!;
      assert.deepEqual(list(fm.tools).sort(), ['Glob', 'Grep', 'Read']);
      for (const t of WRITE_TOOLS) assert.ok(list(fm.disallowedTools).includes(t), `${name} disallows ${t}`);
      assert.equal(fm.permissionMode, 'dontAsk');
    });
  }

  test('workflow-implementer can edit but runs under normal permission controls', () => {
    const fm = agents['workflow-implementer']!;
    for (const t of ['Read', 'Edit', 'Write']) assert.ok(list(fm.tools).includes(t), `has ${t}`);
    assert.ok(!list(fm.tools).includes('Agent'), 'spawns no further agents');
    assert.ok(list(fm.disallowedTools).includes('Agent'));
    assert.equal(fm.permissionMode, undefined, 'no permission mode override');
  });
});

describe('offline PR check', () => {
  test('runs the Skill\'s gates in order after npm ci, on Windows, except the local-only ones', () => {
    const runs = [...ci.matchAll(/^\s+- run: (.+)$/gm)].map((m) => m[1]!);
    assert.deepEqual(runs, ['npm ci', ...GATES.filter((s) => !LOCAL_ONLY_GATES.includes(s)).map((s) => `npm run ${s}`)]);
    for (const s of LOCAL_ONLY_GATES) assert.match(ci, new RegExp(`^# .*${s} is a local-only gate`, 'm'), `${s}'s absence is explained`);
    assert.match(ci, /^\s+runs-on: windows-latest$/m);
  });

  test('has read-only permissions, uses no secrets and runs no network or browser tests', () => {
    assert.match(ci, /^permissions:\n {2}contents: read$/m);
    assert.doesNotMatch(ci, /\bsecrets\.\w/, 'no ${{ secrets.NAME }} expression');
    assert.doesNotMatch(ci, /npm test|playwright (test|install)|npm run (investigate|eval)\b/);
  });
});
