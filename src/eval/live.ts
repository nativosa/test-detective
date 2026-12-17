import { execFile } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import type { McpServerStatus, Options, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { parseCliArgs } from '../agent/args.ts';
import { authFacts, checkSessionAuth } from '../agent/auth.ts';
import type { AuthFacts } from '../agent/auth.ts';
import { buildQueryOptions, MCP_SERVER } from '../agent/config.ts';
import type { CliArgs } from '../agent/args.ts';
import type { InvestigationResult } from '../agent/result.ts';
import { runInvestigation } from '../agent/run.ts';
import type { QueryFn } from '../agent/run.ts';
import { SERVER_VERSION } from '../mcp/server.ts';
import { defaultRepoState } from './generate.ts';
import { adaptOptions, describeDifferences, evalQuery, leakMarkers, sessionOptions } from './isolation.ts';
import type { IsolationContext } from './isolation.ts';
import { EvalId, listEvaluations, loadRunManifest, OUTCOME_FILE, RESULT_FILE, reportRun, RUN_FILE, RunManifest, RunOutcome, scoreRun, serialize, TRANSCRIPT_FILE } from './runs.ts';
import { structuredOutputDiagnostics, StructuredOutputCapture } from './output-diagnostics.ts';
import type { OutputDiagnostics } from './output-diagnostics.ts';
import { ScenarioId, SCENARIOS_DIR, scenarioDir, TRUTH_FILE } from './scenarios.ts';
import type { ScoreRecord } from './score.ts';
import { loadSnapshot, MANIFEST_FILE, sha256, SNAPSHOTS_DIR } from './snapshots.ts';
import { loadGroundTruth } from './truth.ts';
import { checkIntegrity, CONFIG_FILES, createWorkspace, defaultProtectedRoots, removeWorkspace, withShortNameAliases, WorkspaceRemovalError } from './workspace.ts';
import type { RemovalOptions, ShortPathLookup, Workspace } from './workspace.ts';
import { emptySessionLog, sandboxMcpServer, sandboxSpawner } from './sandbox/claude-spawn.ts';
import { DEFAULT_SANDBOX, readyFile, REPO_ROOT as SANDBOX_REPO_ROOT, workDir } from './sandbox/config.ts';
import type { SandboxConfig } from './sandbox/config.ts';
import { hostFromEnv, sanitizeDiagnostic } from './sandbox/launcher.ts';
import type { LaunchHost } from './sandbox/launcher.ts';
import { writePrivateJson } from './sandbox/private-state.ts';
import { developerSid } from './sandbox/run-check.ts';
import { grantWorkspace, prepareSandboxSession, sandboxOutcome, teardownAfter } from './sandbox/session.ts';
import type { SandboxOutcome, SandboxReady, SessionSeams } from './sandbox/session.ts';

// Live evaluation adapter: ONE scenario per invocation, one session, no retries.
//
//   preflight (truth hash, verified snapshot, Skill/settings hashes, session options)
//   -> fresh workspace (workspace.ts) -> runInvestigation (unchanged) via evalQuery (isolation.ts),
//      every SDK message appended to transcript.jsonl as it arrives
//   -> workspace integrity + repo state check -> workspace removed (always)
//   -> outcome.json / result.json saved -> offline score + report (runs.ts)
//
// With the real SDK this makes model requests on the user's account. Tests inject `query`.

export const RUNS_DIR = fileURLToPath(new URL('../../evals/runs/', import.meta.url));
/** Per evaluation, next to the transcript: output-diagnostics.ts's description of the StructuredOutput attempts. Not read by scoring. */
export const OUTPUT_DIAGNOSTICS_FILE = 'output-diagnostics.json';
/** Evaluation-specific ceiling, below the CLI's own --max-budget-usd limit (100). */
export const EVAL_MAX_BUDGET_USD = 2;

export const LIVE_USAGE = `Usage: npm run eval -- live --scenario <id> --max-budget-usd <n> [options]

Runs ONE live investigation of one scenario's snapshot with the Claude Agent SDK, saves it as a
run, then scores and reports it offline. This makes real model requests on your account.
No retries; there is no --all.

  --scenario <id>         Exactly one scenario ID, e.g. S02 (required)
  --max-budget-usd <n>    Required. The session stops when the SDK's estimated cost exceeds n.
                          At most ${EVAL_MAX_BUDGET_USD}.
  --max-turns <n>         Maximum agent turns, 1-100 (default 30)
  --timeout <seconds>     Wall-clock limit, 10-3600 (default 300)
  --model <id>            Model ID or alias (default: your account's default)
  --auth <mode>           subscription (default) or api, with the same checks as npm run investigate
  --run <dir>             Add this attempt to an existing live run directory (default: a new run
                          under evals/runs/)
  --sandbox               Run Claude Code as the evaluation account at Low integrity (R4b). Refused
                          until check --account and check --claude-init passed for the staged runtime
  --output-diagnostics    Also request partial messages and capture the raw StructuredOutput input
                          stream for ${OUTPUT_DIAGNOSTICS_FILE} (lengths, hash, error position,
                          redacted excerpts; never the payload). Off by default`;

export class LiveRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LiveRefusal';
  }
}

/** `sandbox`: run the session as the evaluation account (R4b). Absent or false: as the developer, as before. */
export type LiveRequest = { scenarioId: string; args: CliArgs; runDir: string | null; sandbox?: boolean };

/** Validates `eval live` arguments. Limits and auth modes come from the production CLI parser. */
export function parseLiveArgs(argv: string[]): { kind: 'run'; request: LiveRequest } | { kind: 'help' } | { kind: 'error'; message: string } {
  if (argv.some((a) => a === '--all' || a.startsWith('--all='))) return { kind: 'error', message: 'there is no --all: live evaluation runs exactly one scenario per invocation' };
  let values: Record<string, string | string[] | boolean | undefined>;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        scenario: { type: 'string', multiple: true },
        'max-budget-usd': { type: 'string' },
        'max-turns': { type: 'string' },
        timeout: { type: 'string' },
        model: { type: 'string' },
        auth: { type: 'string' },
        run: { type: 'string' },
        sandbox: { type: 'boolean' },
        'output-diagnostics': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
  } catch (error) {
    return { kind: 'error', message: error instanceof Error ? error.message : String(error) };
  }
  if (values.help) return { kind: 'help' };
  if (positionals.length > 0) return { kind: 'error', message: `unexpected argument(s): ${positionals.join(' ')} (one --scenario only)` };
  const scenarios = (values.scenario as string[] | undefined) ?? [];
  if (scenarios.length !== 1) return { kind: 'error', message: `exactly one --scenario is required, got ${scenarios.length}` };
  const scenarioId = scenarios[0]!;
  if (!ScenarioId.safeParse(scenarioId).success) return { kind: 'error', message: `--scenario must be one scenario ID like S02, got ${JSON.stringify(scenarioId)}` };
  if (values['max-budget-usd'] === undefined) return { kind: 'error', message: '--max-budget-usd is required for a live evaluation' };

  const cli: string[] = ['--max-budget-usd', values['max-budget-usd'] as string];
  for (const [flag, key] of [['--max-turns', 'max-turns'], ['--timeout', 'timeout'], ['--model', 'model'], ['--auth', 'auth']] as const) {
    if (values[key] !== undefined) cli.push(flag, values[key] as string);
  }
  const parsed = parseCliArgs(cli);
  if (parsed.kind === 'error') return { kind: 'error', message: parsed.message };
  if (parsed.kind === 'help') return { kind: 'help' };
  try {
    assertLimits(parsed.args);
  } catch (error) {
    return { kind: 'error', message: (error as Error).message };
  }
  const args = values['output-diagnostics'] ? { ...parsed.args, outputDiagnostics: true } : parsed.args;
  return { kind: 'run', request: { scenarioId, args, runDir: (values.run as string | undefined) ?? null, ...(values.sandbox ? { sandbox: true } : {}) } };
}

/** Refuses a session without an explicit budget within the evaluation ceiling, or with a test filter. */
export function assertLimits(args: CliArgs): void {
  if (args.maxBudgetUsd === null) throw new LiveRefusal('--max-budget-usd is required for a live evaluation');
  if (args.maxBudgetUsd > EVAL_MAX_BUDGET_USD) throw new LiveRefusal(`--max-budget-usd ${args.maxBudgetUsd} exceeds the evaluation limit of ${EVAL_MAX_BUDGET_USD}`);
  if (args.filter !== null) throw new LiveRefusal('a live evaluation investigates the whole snapshot; --test is not allowed');
}

// ---------------------------------------------------------------------------

export type LiveDeps = {
  repoRoot: string;
  scenariosRoot?: string;
  snapshotsRoot?: string;
  runsRoot?: string;
  /** Where workspaces are created. Default os.tmpdir(). */
  workParent?: string;
  /**
   * The SDK query. Default: the real SDK. Tests inject fake streams. Called at most once.
   * A run made with an injected query is labelled scorer_validation, never live.
   */
  query?: QueryFn;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
  now?: () => Date;
  /** Repo state fingerprint before/after the session (default: root artifacts, test-results, git status). */
  repoState?: () => Promise<string>;
  sdkVersion?: string | null;
  /** Workspace removal deadline and fs seams (tests). Default: removeWorkspace's own. */
  removal?: RemovalOptions;
  /** Short (8.3) path lookup for the protected roots. Default: windowsShortPaths. */
  shortPaths?: ShortPathLookup;
  /** Sandbox sessions only: the sandbox, the host facts and the test seams. Defaults: DEFAULT_SANDBOX, this host. */
  sandbox?: { config?: SandboxConfig; host?: LaunchHost; seams?: SessionSeams };
};

export type LiveResult = {
  runDir: string;
  evalId: string;
  outcome: RunOutcome;
  result: InvestigationResult | null;
  transcriptMessages: number;
  /** What was written to OUTPUT_DIAGNOSTICS_FILE; null when no session ran or the diagnostics failed. */
  outputDiagnostics: OutputDiagnostics | null;
  score: ScoreRecord | null;
  summaryMarkdown: string | null;
  scoreError: string | null;
};

export async function runLiveEvaluation(request: LiveRequest, deps: LiveDeps): Promise<LiveResult> {
  const { args } = request;
  assertLimits(args);
  const scenarioId = ScenarioId.parse(request.scenarioId);
  const scenariosRoot = deps.scenariosRoot ?? SCENARIOS_DIR;
  const snapshotsRoot = deps.snapshotsRoot ?? SNAPSHOTS_DIR;
  const now = deps.now ?? (() => new Date());
  const env = deps.env ?? process.env;
  const repoState = deps.repoState ?? (() => defaultRepoState(deps.repoRoot));

  // Only the real SDK produces a live (agent-performance) run; anything injected is scorer validation.
  const source: RunManifest['source'] = deps.query === undefined ? 'live' : 'scorer_validation';
  const { runDir, attempt } = await prepareRun(request, source, deps.runsRoot ?? RUNS_DIR, now());
  const evalId = EvalId.parse(`${scenarioId}-${String(attempt).padStart(2, '0')}`);
  const evalDir = path.join(runDir, evalId);
  await mkdir(evalDir);

  const outcome: RunOutcome = {
    formatVersion: 1,
    evalId,
    scenarioId,
    attempt,
    startedAt: now().toISOString(),
    finishedAt: now().toISOString(),
    harness: { status: 'setup_failed', detail: 'setup did not complete' },
    args,
    preflight: { capturedAt: null, truthSha256: null, skillSha256: null, settingsSha256: null, sdkVersion: null, mcpServerVersion: null, nodeVersion: process.version, session: null },
    snapshot: null,
    workspace: null,
    repo: { unchanged: null },
    cleanup: { removed: true, error: null },
    configDifferences: null,
  };
  let workspace: Workspace | null = null;
  let result: InvestigationResult | null = null;
  let transcriptMessages = 0;
  let outputDiagnostics: OutputDiagnostics | null = null;
  // Partial messages exist only with --output-diagnostics; their StructuredOutput input deltas go to
  // this bounded capture and nowhere else (never the transcript).
  const capture = args.outputDiagnostics === true ? new StructuredOutputCapture() : null;
  let phase: 'setup' | 'session' | 'after' = 'setup';
  // Sandbox sessions (R4b): the gate, the lock, the session log and the teardown result.
  const sandboxConfig = deps.sandbox?.config ?? DEFAULT_SANDBOX;
  const sandboxSeams = deps.sandbox?.seams ?? {};
  let sandbox: { host: LaunchHost; release: () => Promise<void>; runtimeManifestSha256: string; log: ReturnType<typeof emptySessionLog>; teardown: Awaited<ReturnType<typeof teardownAfter>> | null } | null = null;

  try {
    if (request.sandbox) {
      // Before anything else: a matching staged runtime, the readiness record (the gate), no leftovers, the lock.
      const host = deps.sandbox?.host ?? hostFromEnv(process.env, { username: userInfo().username, home: homedir(), sid: await developerSid() });
      const prepared = await prepareSandboxSession(sandboxConfig, host, sandboxSeams);
      sandbox = { host, release: prepared.release, runtimeManifestSha256: prepared.runtimeManifestSha256, log: emptySessionLog(), teardown: null };
    }
    // Preflight: everything the score depends on is fixed before the session starts.
    const truthText = await readFile(path.join(scenarioDir(scenarioId, scenariosRoot), TRUTH_FILE), 'utf8');
    await loadGroundTruth(scenarioId, scenariosRoot);
    outcome.preflight.truthSha256 = sha256(truthText);
    outcome.preflight.capturedAt = now().toISOString();
    outcome.preflight.sdkVersion = deps.sdkVersion !== undefined ? deps.sdkVersion : await installedSdkVersion(deps.repoRoot);
    outcome.preflight.mcpServerVersion = SERVER_VERSION;
    const [skill, settings] = await Promise.all(CONFIG_FILES.map((rel) => readFile(path.join(deps.repoRoot, ...rel.split('/')))));
    outcome.preflight.skillSha256 = sha256(skill!);
    outcome.preflight.settingsSha256 = sha256(settings!);

    const snapshot = await loadSnapshot(scenarioId, snapshotsRoot);
    outcome.snapshot = { reportFingerprint: snapshot.manifest.reportFingerprint, manifestSha256: sha256(await readFile(path.join(snapshot.dir, MANIFEST_FILE))) };
    const markers = await leakMarkers(scenariosRoot);
    // Every 8.3 spelling of the protected roots gets its own deny rule and audit root; a failed lookup is a setup failure.
    const protectedRoots = await withShortNameAliases(defaultProtectedRoots(deps.repoRoot), deps.shortPaths ?? windowsShortPaths);
    const parent = sandbox ? (sandboxSeams.workRoot ?? workDir(sandboxConfig)) : deps.workParent;
    workspace = await createWorkspace(snapshot, { repoRoot: deps.repoRoot, parent, protectedRoots }, markers);
    outcome.workspace = { root: workspace.root, protectedRoots: workspace.protectedRoots, auditBefore: { ok: true, problems: [] }, integrityAfter: null };
    const context: IsolationContext = { repoRoot: deps.repoRoot, workspace };
    if (sandbox) {
      // The group may read (never write) this one workspace; the ACE goes with the folder.
      await (sandboxSeams.grant ?? ((c: string) => grantWorkspace(c, sandboxConfig, sandbox!.host)))(workspace.container);
      context.sandbox = {
        mcpServer: sandboxMcpServer(sandboxConfig, workspace.root),
        spawn: sandboxSpawner({ config: sandboxConfig, host: sandbox.host, workspaceRoot: workspace.root, log: sandbox.log, spawn: sandboxSeams.spawn }),
      };
    }
    outcome.configDifferences = describeDifferences(args, context, env);
    outcome.preflight.session = sanitizeOptions(sessionOptions(args, context, env).evaluation);
    const before = await repoState();

    // The session: exactly one runInvestigation call, never retried. Every message is appended as
    // it arrives, so a crash or interruption still leaves the partial transcript.
    phase = 'session';
    const transcriptFile = path.join(evalDir, TRANSCRIPT_FILE);
    await writeFile(transcriptFile, '');
    const record = (message: SDKMessage) => {
      if (message.type === 'stream_event') return capture?.add(message);
      appendFileSync(transcriptFile, `${JSON.stringify(message)}\n`);
      transcriptMessages++;
    };
    try {
      result = await runInvestigation(args, { repoRoot: workspace.root, query: evalQuery(deps.query ?? (sdkQuery as QueryFn), context, record), env, signal: deps.signal });
      outcome.harness = { status: 'session_finished', detail: null };
    } catch (error) {
      outcome.harness = { status: 'harness_error', detail: `runInvestigation threw: ${message(error)}` };
    }

    phase = 'after';
    // Every process of the account ends before the workspace is checked and removed.
    if (sandbox?.log.launched) sandbox.teardown = await teardownAfter(sandboxConfig, sandbox.host, workspace.root, sandboxSeams);
    outcome.workspace.integrityAfter = await checkIntegrity(workspace);
    outcome.repo.unchanged = (await repoState()) === before;
  } catch (error) {
    outcome.harness =
      phase === 'setup'
        ? { status: 'setup_failed', detail: message(error) }
        : { status: 'harness_error', detail: `${outcome.harness.status === 'session_finished' ? 'after the session' : 'during the session'}: ${message(error)}` };
  } finally {
    if (sandbox) {
      if (workspace && !sandbox.teardown && sandbox.log.launched) sandbox.teardown = await teardownAfter(sandboxConfig, sandbox.host, workspace.root, sandboxSeams);
      outcome.sandbox = sandboxOutcome(sandboxConfig, sandbox.runtimeManifestSha256, sandbox.log, sandbox.teardown);
      // A refused launch or an untrusted process is infrastructure, never a finding about the investigation.
      if (sandbox.log.failure) outcome.harness = { status: 'harness_error', detail: `sandbox: ${sandbox.log.failure}` };
    }
    if (workspace) {
      // close() does not wait for the CLI and its MCP server to exit; removeWorkspace allows them
      // a bounded grace period and records every retried attempt (see REMOVAL_DEADLINE_MS).
      try {
        outcome.cleanup = { removed: true, error: null, ...(await removeWorkspace(workspace, deps.removal)) };
      } catch (error) {
        outcome.cleanup = { removed: false, error: message(error), ...(error instanceof WorkspaceRemovalError ? error.removal : {}) };
      }
    }
    if (sandbox) await sandbox.release();
    outcome.finishedAt = now().toISOString();
    await writeFile(path.join(evalDir, OUTCOME_FILE), serialize(RunOutcome.parse(outcome)));
    if (result) await writeFile(path.join(evalDir, RESULT_FILE), serialize(result));
  }

  // Diagnostics of the StructuredOutput attempts, from the saved transcript (and the capture). Best
  // effort: a failure here leaves the run, its outcome and its score exactly as they are.
  if (phase !== 'setup') {
    try {
      const messages = (await readFile(path.join(evalDir, TRANSCRIPT_FILE), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as unknown);
      outputDiagnostics = structuredOutputDiagnostics(messages, { capture, roots: outcome.workspace ? [outcome.workspace.root] : [] });
      await writeFile(path.join(evalDir, OUTPUT_DIAGNOSTICS_FILE), serialize(outputDiagnostics), { flag: 'wx' });
    } catch {
      outputDiagnostics = null;
    }
  }

  // Offline scoring of the saved files. A scoring problem never loses the saved run.
  let score: ScoreRecord | null = null;
  let summaryMarkdown: string | null = null;
  let scoreError: string | null = null;
  try {
    const { records } = await scoreRun(runDir, { scenariosRoot, snapshotsRoot });
    score = records.find((r) => r.evalId === evalId) ?? null;
    summaryMarkdown = (await reportRun(runDir)).markdown;
  } catch (error) {
    scoreError = message(error);
  }
  return { runDir, evalId, outcome, result, transcriptMessages, outputDiagnostics, score, summaryMarkdown, scoreError };
}

/** A new live run directory, or the next attempt number in an existing one. */
async function prepareRun(request: LiveRequest, source: RunManifest['source'], runsRoot: string, now: Date): Promise<{ runDir: string; attempt: number }> {
  if (request.runDir) {
    const runDir = path.resolve(request.runDir);
    const manifest = await loadRunManifest(runDir);
    if (manifest.source !== source) throw new LiveRefusal(`${runDir} is a ${manifest.source} run; this attempt is ${source} and cannot be mixed into it`);
    const attempts = (await listEvaluations(runDir)).filter((id) => id.startsWith(`${request.scenarioId}-`)).map((id) => Number(id.slice(4)));
    const attempt = Math.max(0, ...attempts) + 1;
    if (attempt > 99) throw new LiveRefusal(`${runDir} already has 99 attempts of ${request.scenarioId}`);
    return { runDir, attempt };
  }
  const runId = `${source === 'live' ? 'live' : 'validation'}-${request.scenarioId}-${now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}`;
  const runDir = path.join(runsRoot, runId);
  if (await stat(runDir).then(() => true, () => false)) throw new LiveRefusal(`${runDir} already exists`);
  await mkdir(runDir, { recursive: true });
  const description =
    source === 'live'
      ? `Live evaluation of ${request.scenarioId}`
      : `Adapter run of ${request.scenarioId} with an injected (fake) SDK query: scorer validation, not agent performance`;
  const manifest: RunManifest = { formatVersion: 1, runId, createdAt: now.toISOString(), source, description };
  await writeFile(path.join(runDir, RUN_FILE), serialize(RunManifest.parse(manifest)), { flag: 'wx' });
  return { runDir, attempt: 1 };
}

/**
 * The evaluation session options as metadata: no env values (only the count), no abort controller,
 * and the long output schema and system prompt append replaced by their hashes.
 */
export function sanitizeOptions(options: Options): Record<string, unknown> {
  const { abortController: _abort, env, outputFormat, systemPrompt, ...rest } = options;
  const prompt = systemPrompt && typeof systemPrompt === 'object' && 'append' in systemPrompt ? systemPrompt : null;
  return JSON.parse(
    JSON.stringify({
      ...rest,
      envVariableCount: env ? Object.keys(env).length : 0,
      outputFormatSha256: outputFormat ? sha256(JSON.stringify(outputFormat)) : null,
      systemPrompt: prompt ? { type: prompt.type, preset: prompt.preset, appendSha256: sha256(prompt.append ?? '') } : systemPrompt,
    }),
  ) as Record<string, unknown>;
}

/**
 * Asks Windows for the short (8.3) path of each absolute drive path through Scripting.FileSystemObject
 * (GetShortPathName). The script is a constant and the paths travel as JSON in an environment
 * variable, so no path text is ever parsed as a command. Empty input or a non-Windows host needs no
 * lookup; anything unexpected throws, and the evaluation fails closed before its session.
 */
export async function windowsShortPaths(paths: string[]): Promise<(string | null)[]> {
  if (paths.length === 0) return [];
  if (process.platform !== 'win32') return paths.map(() => null);
  for (const p of paths) {
    if (!/^[A-Za-z]:\\/.test(p) || /[\u0000-\u001f]/.test(p)) throw new Error(`Short path lookup refuses ${JSON.stringify(p)}: not an absolute drive path.`);
  }
  const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await promisify(execFile)(powershell, ['-NoProfile', '-NonInteractive', '-Command', SHORT_PATH_SCRIPT], {
    env: { ...process.env, [SHORT_PATHS_ENV]: JSON.stringify(paths) },
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
  });
  const answers: unknown = JSON.parse(stdout.replace(/^\uFEFF/, ''));
  if (!Array.isArray(answers) || answers.length !== paths.length || !answers.every((a) => typeof a === 'string')) {
    throw new Error('Short path lookup returned unexpected output.');
  }
  return answers.map((a: string) => (a === '' ? null : a));
}

const SHORT_PATHS_ENV = 'TD_SHORT_PATHS';
const SHORT_PATH_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false',
  '$fso = New-Object -ComObject Scripting.FileSystemObject',
  `$out = @(foreach ($p in (ConvertFrom-Json $env:${SHORT_PATHS_ENV})) { if ($fso.FolderExists($p)) { $fso.GetFolder($p).ShortPath } elseif ($fso.FileExists($p)) { $fso.GetFile($p).ShortPath } else { '' } })`,
  'ConvertTo-Json -Compress -InputObject $out',
].join('\n');

// ---------------------------------------------------------------------------
// check --claude-init: start Claude Code in the sandbox, read its initialization (account, auth
// source) and MCP server status, and close it, without ever sending a prompt (no model request).

export type InitQuery = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
  initializationResult(): Promise<{ account?: Parameters<typeof authFacts>[0]; claude_code_version?: string }>;
  mcpServerStatus(): Promise<McpServerStatus[]>;
  close(): void;
};

export type ClaudeInitReport = {
  ok: boolean;
  problems: string[];
  auth: AuthFacts | null;
  claudeVersion: string | null;
  mcpServer: string | null;
  sandbox: SandboxOutcome;
};

/** How long check --claude-init waits for the MCP server to leave `pending`, and how often it asks. */
export const MCP_READY = { deadlineMs: 30_000, pollMs: 250 } as const;

/**
 * Waits for the test-detective MCP server to settle. Servers given through the SDK's mcpServers start
 * as `pending` and are dialed after `initialize` is answered (Claude Code 2.1.302: a no-account,
 * no-prompt probe read `pending` right after initializationResult() and `connected` about 330 ms
 * later), so a single read can be early. Stops on `connected` or any other definitive status (with
 * the server's error, sanitized), or when the signal is aborted; still `pending` at the deadline fails.
 * Only status requests are sent, never a prompt.
 */
export async function waitForMcpServer(
  handle: Pick<ReturnType<InitQuery>, 'mcpServerStatus'>,
  limits: { deadlineMs: number; pollMs: number } = MCP_READY,
  signal?: AbortSignal,
): Promise<{ status: string; problem: string | null }> {
  const started = Date.now();
  let reads = 0;
  for (;;) {
    const entry = (await handle.mcpServerStatus()).find((s) => s.name === MCP_SERVER);
    reads++;
    const status = entry?.status ?? 'absent';
    if (status === 'connected') return { status, problem: null };
    if (status !== 'pending') return { status, problem: `the ${MCP_SERVER} MCP server is ${status}${entry?.error ? `: ${sanitizeDiagnostic(entry.error)}` : ''}` };
    const elapsed = Date.now() - started;
    if (elapsed >= limits.deadlineMs || signal?.aborted) {
      return { status, problem: `the ${MCP_SERVER} MCP server is still pending after ${(elapsed / 1000).toFixed(1)} s (${reads} status reads)` };
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(limits.pollMs, limits.deadlineMs - elapsed)));
  }
}

/**
 * The no-inference initialization test. Never sends a prompt: the prompt stream stays open and empty
 * until close(). On success it records the readiness for the staged runtime, which opens the gate
 * for `eval live --sandbox`. Needs the account's separate Claude login (subscription mode).
 */
export async function claudeInitCheck(
  config: SandboxConfig,
  host: LaunchHost,
  query: InitQuery,
  seams: SessionSeams & { timeoutMs?: number; mcpReady?: { deadlineMs: number; pollMs: number }; writeReady?: (ready: SandboxReady) => Promise<void>; env?: Record<string, string | undefined> } = {},
): Promise<ClaudeInitReport> {
  // The readiness record is what this check produces, so it is not required here.
  const { release, runtimeManifestSha256 } = await prepareSandboxSession(config, host, seams, false);
  const log = emptySessionLog();
  const problems: string[] = [];
  let auth: AuthFacts | null = null;
  let claudeVersion: string | null = null;
  let mcpServer: string | null = null;
  let teardown: Awaited<ReturnType<typeof teardownAfter>> | null = null;
  try {
    const container = await mkdtemp(path.join(seams.workRoot ?? workDir(config), 'init-'));
    try {
      const root = path.join(container, 'project');
      await mkdir(root);
      // The approved config files only (Skill and project settings), as in an evaluation workspace.
      for (const rel of CONFIG_FILES) await cp(path.join(SANDBOX_REPO_ROOT, ...rel.split('/')), path.join(root, ...rel.split('/')), { errorOnExist: true, force: false });
      await (seams.grant ?? ((c: string) => grantWorkspace(c, config, host)))(container);
      const workspace: Workspace = { container, root, scenarioId: 'init', reportFingerprint: '', files: [], configFiles: [], protectedRoots: defaultProtectedRoots(SANDBOX_REPO_ROOT) };
      const parsed = parseCliArgs([]);
      if (parsed.kind !== 'run') throw new Error('default CLI arguments did not parse');
      const controller = new AbortController();
      const spawn = sandboxSpawner({ config, host, workspaceRoot: root, log, spawn: seams.spawn });
      const options = adaptOptions(buildQueryOptions(parsed.args, root, controller, seams.env ?? process.env), { repoRoot: SANDBOX_REPO_ROOT, workspace, sandbox: { mcpServer: sandboxMcpServer(config, root), spawn } });
      let endPrompt!: () => void;
      const held = new Promise<void>((resolve) => (endPrompt = resolve));
      // The prompt stream: empty, held open until close(), so no user message is ever sent.
      async function* never(): AsyncGenerator<SDKUserMessage> {
        await held;
      }
      const handle = query({ prompt: never(), options });
      const timeoutMs = seams.timeoutMs ?? 120_000;
      const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`no initialization within ${timeoutMs / 1000}s`)), timeoutMs).unref());
      try {
        const init = await Promise.race([handle.initializationResult(), timeout]);
        auth = authFacts(init.account);
        claudeVersion = init.claude_code_version ?? null;
        const verdict = checkSessionAuth(auth, 'subscription');
        if (!verdict.ok) problems.push(verdict.reason);
        const waiting = waitForMcpServer(handle, seams.mcpReady ?? MCP_READY, controller.signal);
        waiting.catch(() => {}); // the overall timeout may win the race; the loop then ends on abort or close
        const ready = await Promise.race([waiting, timeout]);
        mcpServer = ready.status;
        if (ready.problem) problems.push(ready.problem);
      } catch (error) {
        problems.push(`initialization failed: ${message(error)}`);
      } finally {
        endPrompt();
        handle.close();
        controller.abort();
      }
      if (log.failure) problems.push(`sandbox: ${log.failure}`);
      if (log.launched && log.identity?.integrity !== 'low') problems.push(`Claude Code ran at ${log.identity?.integrity ?? 'an unverified'} integrity`);
      teardown = await teardownAfter(config, host, root, seams);
      if (teardown.problem) problems.push(teardown.problem);
      else if (teardown.report && teardown.report.remaining > 0) problems.push(`${teardown.report.remaining} processes of the account remained after teardown`);
    } finally {
      await rm(container, { recursive: true, force: true });
    }
  } finally {
    await release();
  }
  const sandbox = sandboxOutcome(config, runtimeManifestSha256, log, teardown);
  const ok = problems.length === 0 && log.launched;
  if (!log.launched) problems.push('Claude Code was never started in the sandbox');
  if (ok && auth) {
    const ready: SandboxReady = { schema: 1, checkedAt: new Date().toISOString(), runtimeManifestSha256, claudeVersion, account: config.account, integrity: 'low', auth, mcpServer: 'connected' };
    await (seams.writeReady ?? ((r: SandboxReady) => writePrivateJson(host.localAppData, readyFile(host.localAppData), r)))(ready);
  }
  return { ok, problems, auth, claudeVersion, mcpServer, sandbox };
}

/** `check --claude-init` with the real SDK (live.ts is the one eval module that loads it). */
export async function sandboxInitCheck(config: SandboxConfig = DEFAULT_SANDBOX): Promise<ClaudeInitReport> {
  const host = hostFromEnv(process.env, { username: userInfo().username, home: homedir(), sid: await developerSid() });
  return claudeInitCheck(config, host, sdkQuery as unknown as InitQuery);
}

async function installedSdkVersion(repoRoot: string): Promise<string | null> {
  try {
    const pkg = JSON.parse(await readFile(path.join(repoRoot, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'package.json'), 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : null;
  } catch {
    return null;
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
