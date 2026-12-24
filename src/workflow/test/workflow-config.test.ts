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
    assert.match(intro, /Any other argument that starts with `--checkpoint` \(anything but this prefix and the C0 prefix below\) is refused before Step 0\./);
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
