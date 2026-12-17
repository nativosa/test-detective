import assert from 'node:assert/strict';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import type { McpServerStatus, Options, SDKUserMessage, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import type { QueryFn } from '../../agent/run.ts';
import { args } from '../../agent/test/helpers.ts';
import { claudeInitCheck, parseLiveArgs, runLiveEvaluation } from '../live.ts';
import type { LiveDeps } from '../live.ts';
import { OUTCOME_FILE, RunOutcome } from '../runs.ts';
import { judgeToken, plannedAttemptIds, prepareCheck } from '../sandbox/check.ts';
import type { TokenGroup } from '../sandbox/check.ts';
import { checkSpawnOptions, claudeLaunchSpec, emptySessionLog, sandboxMcpServer, sandboxSpawner, sessionEnv } from '../sandbox/claude-spawn.ts';
import { readyFile } from '../sandbox/config.ts';
import type { SandboxConfig } from '../sandbox/config.ts';
import type { LaunchHost, SandboxIdentity, SpawnFn } from '../sandbox/launcher.ts';
import { writePrivateJson } from '../sandbox/private-state.ts';
import { lowLabelItem } from '../sandbox/run-check.ts';
import type { RuntimeManifest } from '../sandbox/runtime.ts';
import { manifestSha256 } from '../sandbox/runtime.ts';
import { assertSandboxReady, prepareSandboxSession } from '../sandbox/session.ts';
import type { SandboxReady, SessionSeams } from '../sandbox/session.ts';
import { goldenSnapshot, REPO_ROOT, VARIANTS, variantQuery } from './golden.ts';
import { tempDir } from './helpers.ts';

// R4b sandbox sessions, offline: the SDK spawner, the gate, the no-inference initialization check
// and `eval live --sandbox`, with fake launcher processes and fake SDK streams only. Nothing is
// launched, no ACL is changed and no model is reached.

const CONFIG: SandboxConfig = { account: 'td-eval', group: 'td-eval-sandbox', root: 'C:\\td-eval' };
const WS = 'C:\\td-eval\\work\\ws-abc\\project';
const IDENTITY: SandboxIdentity = { username: 'td-eval', domain: 'TESTPC', home: 'C:\\Users\\td-eval', sid: 'S-1-5-21-1-2-3-2002', integrity: 'low' };
const host = (localAppData = 'C:\\Users\\dev\\AppData\\Local'): LaunchHost => ({ computer: 'TESTPC', localAppData, programFiles: 'C:\\Program Files', systemRoot: 'C:\\Windows', developer: { username: 'dev', home: 'C:\\Users\\dev', sid: 'S-1-5-21-1-2-3-1001' } });
const MANIFEST: RuntimeManifest = { schema: 1, claudeVersion: '2.1.302', packageLockSha256: 'x', files: [] };

class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed = false;
  received = '';
  constructor() {
    super();
    this.stdin.on('data', (d) => (this.received += d));
  }
  kill() {
    this.killed = true;
    return true;
  }
  identify(identity: unknown = IDENTITY) {
    this.stderr.write(`TD-SANDBOX-IDENTITY ${JSON.stringify(identity)}\n`);
  }
  exit(code: number) {
    this.stdout.end();
    this.emit('exit', code);
  }
}
const fakeLauncher = () => {
  const child = new FakeChild();
  const requests: { node: string; header: string }[] = [];
  const spawn: SpawnFn = (_command, _args, options) => {
    requests.push(JSON.parse(options.env.TD_LAUNCH_REQUEST!));
    return child as unknown as ChildProcessWithoutNullStreams;
  };
  return { child, requests, spawn };
};
const sdkArgs = (workspace = WS, config = CONFIG) => ['--output-format', 'stream-json', '--mcp-config', JSON.stringify({ mcpServers: { 'test-detective': sandboxMcpServer(config, workspace) } }), '--strict-mcp-config', '--permission-mode=dontAsk'];
const spawnOptions = (over: Partial<SpawnOptions> = {}): SpawnOptions => ({ command: 'C:\\GIT\\x\\claude.exe', args: sdkArgs(), cwd: WS, env: { CLAUDE_CODE_ENTRYPOINT: 'sdk-ts', PATH: 'C:\\x', USERPROFILE: 'C:\\Users\\dev' }, signal: new AbortController().signal, ...over });
const tick = () => new Promise((r) => setImmediate(r));

// The live tests' snapshot fixture, made before any test is registered.
const base = await mkdtemp(path.join(tmpdir(), 'td-live-sandbox-'));
after(() => rm(base, { recursive: true, force: true }));
await goldenSnapshot(path.join(base, 'fixture'));

describe('the sandbox spawner (fake launcher process)', () => {
  test('launches the claude target at Low through the runtime Node; the sealed spec is the first thing on stdin; nothing reaches the SDK before the identity', async () => {
    const { child, requests, spawn } = fakeLauncher();
    const log = emptySessionLog();
    const proc = sandboxSpawner({ config: CONFIG, host: host(), workspaceRoot: WS, log, spawn })(spawnOptions());
    assert.equal(requests[0]!.node, 'C:\\td-eval\\runtime\\bin\\node.exe');
    const header = JSON.parse(Buffer.from(requests[0]!.header, 'base64').toString('utf8'));
    assert.deepEqual(header, { target: { kind: 'claude', args: [] }, env: {}, expect: { account: 'td-eval', integrity: 'low' } });
    let seen = '';
    proc.stdout.on('data', (d) => (seen += d));
    proc.stdin.write('{"type":"control_request"}\n');
    child.stdout.write('{"early":true}\n');
    await tick();
    assert.equal(seen, '', 'no output before the handshake');
    const spec = child.received.split('\n')[0]!;
    assert.equal(child.received, `${spec}\n`, 'the SDK\'s input waits for the handshake');
    const sealed = JSON.parse(Buffer.from(spec, 'base64').toString('utf8')) as { args: string[]; env: Record<string, string>; sha256: string };
    assert.deepEqual(sealed.args, sdkArgs());
    assert.deepEqual(sealed.env, { CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' }, 'only allowlisted variables');
    assert.equal(sealed.sha256, createHash('sha256').update(JSON.stringify({ args: sealed.args, env: sealed.env })).digest('hex'));
    child.identify();
    await tick();
    await tick();
    assert.equal(seen, '{"early":true}\n');
    assert.match(child.received, /\{"type":"control_request"\}\n$/);
    const exited = new Promise((r) => proc.once('exit', r));
    child.exit(0);
    assert.equal(await exited, 0);
    assert.deepEqual({ launched: log.launched, integrity: log.identity?.integrity, failure: log.failure, exitCode: log.exitCode }, { launched: true, integrity: 'low', failure: null, exitCode: 0 });
  });

  test('a wrong identity (Medium, or the developer) never connects: the launcher is killed, no output, the reason is logged; the SDK sees an exit', async () => {
    for (const wrong of [{ ...IDENTITY, integrity: 'medium' }, { ...IDENTITY, username: 'dev' }]) {
      const { child, spawn } = fakeLauncher();
      const log = emptySessionLog();
      const proc = sandboxSpawner({ config: CONFIG, host: host(), workspaceRoot: WS, log, spawn })(spawnOptions());
      let seen = '';
      proc.stdout.on('data', (d) => (seen += d));
      child.stdout.write('{"untrusted":true}\n');
      child.identify(wrong);
      await tick();
      assert.equal(child.killed, true);
      const exited = new Promise((r) => proc.once('exit', r));
      child.exit(1);
      await exited;
      assert.equal(seen, '');
      assert.match(log.failure ?? '', /Restricted launch refused/);
      assert.equal(log.identity, null);
    }
  });

  test('kill() kills the launcher (closing the job); the SDK\'s abort signal does too; one launch per session', () => {
    const { child, spawn } = fakeLauncher();
    const controller = new AbortController();
    const spawner = sandboxSpawner({ config: CONFIG, host: host(), workspaceRoot: WS, log: emptySessionLog(), spawn });
    spawner(spawnOptions({ signal: controller.signal }));
    controller.abort();
    assert.equal(child.killed, true);
    assert.throws(() => spawner(spawnOptions()), /starts Claude Code once/);
  });

  test('refuses before anything starts: another cwd, a second or foreign MCP server, missing strict MCP or dontAsk, an auth variable', () => {
    const refuse = (over: Partial<SpawnOptions>, message: RegExp) => {
      const { requests, spawn } = fakeLauncher();
      assert.throws(() => sandboxSpawner({ config: CONFIG, host: host(), workspaceRoot: WS, log: emptySessionLog(), spawn })(spawnOptions(over)), message);
      assert.equal(requests.length, 0, 'nothing launched');
    };
    refuse({ cwd: 'C:\\GIT\\test-detective' }, /must run in its workspace/);
    refuse({ args: [...sdkArgs(), '--mcp-config', '{}'] }, /exactly one --mcp-config/);
    refuse({ args: sdkArgs().map((a) => (a.startsWith('{') ? JSON.stringify({ mcpServers: { 'test-detective': { type: 'stdio', command: 'C:\\Program Files\\nodejs\\node.exe', args: ['C:\\GIT\\test-detective\\src\\mcp\\main.ts'] } } }) : a)) }, /only the runtime's test-detective MCP server/);
    refuse({ args: sdkArgs().map((a) => (a.startsWith('{') ? JSON.stringify({ mcpServers: { 'test-detective': sandboxMcpServer(CONFIG, WS), other: { command: 'x' } } }) : a)) }, /only the runtime's/);
    refuse({ args: sdkArgs().filter((a) => a !== '--strict-mcp-config') }, /strict-mcp-config/);
    refuse({ args: sdkArgs().map((a) => (a === '--permission-mode=dontAsk' ? '--permission-mode=bypassPermissions' : a)) }, /dontAsk/);
    for (const name of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'AWS_PROFILE']) refuse({ env: { [name]: 'v' } }, new RegExp(`${name} set`));
  });

  test('the launch spec and the session environment: bounded, allowlisted, never auth', () => {
    assert.deepEqual(sessionEnv({ CLAUDE_CODE_ENTRYPOINT: 'sdk-ts', CLAUDE_AGENT_SDK_VERSION: '1', PATH: 'x', HOME: 'y', ANTHROPIC_API_KEY: '' }), { CLAUDE_CODE_ENTRYPOINT: 'sdk-ts', CLAUDE_AGENT_SDK_VERSION: '1' }, 'an empty auth variable is dropped, not refused');
    assert.throws(() => claudeLaunchSpec(['a\0'], {}), /without NUL/);
    assert.throws(() => claudeLaunchSpec(Array.from({ length: 65 }, () => 'x'), {}), /at most 64/);
    assert.throws(() => claudeLaunchSpec([], { NODE_OPTIONS: 'x' }), /may not be passed/);
    assert.throws(() => claudeLaunchSpec(['x'.repeat(800_000)], {}), /at most 1000000/);
    assert.match(claudeLaunchSpec(sdkArgs(), {}), /^[A-Za-z0-9+/]+=*\n$/);
    // The --flag=value spellings are checked as well.
    const config = JSON.stringify({ mcpServers: { 'test-detective': sandboxMcpServer(CONFIG, WS) } });
    assert.doesNotThrow(() => checkSpawnOptions(spawnOptions({ args: [`--mcp-config=${config}`, '--strict-mcp-config', '--permission-mode', 'dontAsk'] }), CONFIG, WS));
    // eval live --output-diagnostics adds one flag; the spawner passes it on unchanged (no sandbox change).
    assert.deepEqual(checkSpawnOptions(spawnOptions({ args: [...sdkArgs(), '--include-partial-messages'] }), CONFIG, WS).args.at(-1), '--include-partial-messages');
    assert.throws(() => checkSpawnOptions(spawnOptions({ args: [`--mcp-config=${config}`, '--mcp-config', config, '--strict-mcp-config', '--permission-mode', 'dontAsk'] }), CONFIG, WS), /exactly one/);
  });
});

describe('the gate (readiness record) and session preconditions', () => {
  test('missing, malformed or for another runtime: refused, nothing started; the matching record passes', async (t) => {
    const local = await tempDir(t, 'td-ready-');
    const sha = manifestSha256(MANIFEST);
    await assert.rejects(assertSandboxReady(local, sha), /gated until the real-account verification passed/);
    const ready: SandboxReady = { schema: 1, checkedAt: '2026-12-15T12:00:00.000Z', runtimeManifestSha256: sha, claudeVersion: '2.1.302', account: 'td-eval', integrity: 'low', auth: { apiKeySource: 'none', apiProvider: 'firstParty', subscriptionType: 'Claude Max', tokenSource: null }, mcpServer: 'connected' };
    await writePrivateJson(local, readyFile(local), { ...ready, integrity: 'medium' });
    await assert.rejects(assertSandboxReady(local, sha), /malformed/);
    await writePrivateJson(local, readyFile(local), { ...ready, runtimeManifestSha256: 'f'.repeat(64) });
    await assert.rejects(assertSandboxReady(local, sha), /for another staged runtime/);
    await writePrivateJson(local, readyFile(local), ready);
    assert.deepEqual(await assertSandboxReady(local, sha), ready);
  });

  test('a stale runtime or leftover workspaces refuse a session; the lock is released again', async (t) => {
    const local = await tempDir(t, 'td-prep-');
    const work = await tempDir(t, 'td-prep-work-');
    const seams = { verifyRuntime: async () => ({ trusted: MANIFEST, problems: ['stale: the staged manifest differs from the repo\'s'] }), workRoot: work };
    await assert.rejects(prepareSandboxSession(CONFIG, host(local), seams, false), /does not match the repo: stale/);
    await mkdir(path.join(work, 'ws-old'));
    await assert.rejects(prepareSandboxSession(CONFIG, host(local), { ...seams, verifyRuntime: async () => ({ trusted: MANIFEST, problems: [] }) }, false), /still holds ws-old/);
    assert.equal(existsSync(path.join(local, 'test-detective', 'sandbox.lock')), false, 'the lock was released');
  });
});

describe('check --claude-init (fake SDK query, fake launcher): no prompt, readiness recorded only on success', () => {
  /** `mcp`: one status for every read, a sequence (the last one repeats), or a function per read (1-based). */
  type McpScript = McpServerStatus['status'] | Partial<McpServerStatus>[] | ((read: number) => Promise<McpServerStatus[]>);
  const run = async (t: TestContext, init: { account: Record<string, unknown>; mcp: McpScript; identity?: unknown; timeoutMs?: number }) => {
    const local = await tempDir(t, 'td-init-');
    // A disposable sandbox root: the launch's working directory must be inside it.
    const root = await tempDir(t, 'td-init-root-');
    const work = path.join(root, 'work');
    await mkdir(work);
    const config: SandboxConfig = { ...CONFIG, root };
    const { child, spawn } = fakeLauncher();
    const written: SandboxReady[] = [];
    let promptYielded = false;
    let promptPending = true;
    let statusReads = 0;
    let teardowns = 0;
    let options: Options | null = null;
    let workspaceFiles: string[] = [];
    const statusFor = async (read: number): Promise<McpServerStatus[]> => {
      if (typeof init.mcp === 'function') return init.mcp(read);
      if (typeof init.mcp === 'string') return [{ name: 'test-detective', status: init.mcp } as McpServerStatus];
      return [{ name: 'test-detective', ...init.mcp[Math.min(read, init.mcp.length) - 1] } as McpServerStatus];
    };
    const query = ({ prompt, options: o }: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
      options = o;
      // The SDK would start Claude Code here: through the sandbox spawner.
      o.spawnClaudeCodeProcess!({ command: 'claude', args: sdkArgs(o.cwd!, config), cwd: o.cwd, env: o.env ?? {}, signal: new AbortController().signal });
      child.identify(init.identity ?? IDENTITY);
      void readdir(o.cwd!, { recursive: true, withFileTypes: true }).then((entries) => (workspaceFiles = entries.filter((e) => e.isFile()).map((e) => path.relative(o.cwd!, path.join(e.parentPath, e.name)).replaceAll('\\', '/'))));
      void (async () => {
        for await (const _ of prompt) promptYielded = true;
        promptPending = false;
      })();
      return {
        initializationResult: async () => ({ account: init.account, claude_code_version: '2.1.302' }),
        mcpServerStatus: () => statusFor(++statusReads),
        close: () => child.exit(0),
      };
    };
    const seams: SessionSeams & { writeReady: (r: SandboxReady) => Promise<void>; env: Record<string, string>; mcpReady: { deadlineMs: number; pollMs: number }; timeoutMs?: number } = {
      verifyRuntime: async () => ({ trusted: MANIFEST, problems: [] }),
      workRoot: work,
      grant: async () => {},
      teardown: async () => {
        teardowns++;
        return { report: { selected: 0, killed: 0, remaining: 0 }, problem: null, diagnostics: [] };
      },
      spawn,
      writeReady: async (r) => void written.push(r),
      env: {},
      mcpReady: { deadlineMs: 300, pollMs: 10 },
      ...(init.timeoutMs ? { timeoutMs: init.timeoutMs } : {}),
    };
    const report = await claudeInitCheck(config, host(local), query, seams);
    return { report, written, promptYielded, promptPending, work, statusReads: () => statusReads, teardowns, options: options as Options | null, workspaceFiles };
  };
  const SUBSCRIPTION = { apiProvider: 'firstParty', subscriptionType: 'Claude Max' };

  test('success: account checked, MCP connected, Low identity, teardown clean; the prompt stream never yields; readiness written for this runtime; workspace gone', async (t) => {
    const r = await run(t, { account: SUBSCRIPTION, mcp: 'connected' });
    assert.deepEqual(r.report.problems, []);
    assert.equal(r.report.ok, true);
    assert.equal(r.promptYielded, false, 'no user message was ever sent');
    assert.equal(r.report.sandbox.identity?.integrity, 'low');
    assert.equal(r.written.length, 1);
    assert.equal(r.written[0]!.runtimeManifestSha256, manifestSha256(MANIFEST));
    assert.doesNotMatch(JSON.stringify(r.written[0]), /@|email|organization/i, 'no account identity beyond the auth facts');
    assert.deepEqual(await readdir(r.work), [], 'the init workspace was removed');
  });

  test('a wrong provider, a missing subscription, a failed MCP server or a Medium process: not ready, nothing written', async (t) => {
    for (const [init, message] of [
      [{ account: { apiProvider: 'bedrock' }, mcp: 'connected' }, /Unexpected or unknown API provider/],
      [{ account: { apiProvider: 'firstParty' }, mcp: 'connected' }, /No eligible subscription/],
      [{ account: SUBSCRIPTION, mcp: 'failed' }, /MCP server is failed/],
      [{ account: SUBSCRIPTION, mcp: 'connected', identity: { ...IDENTITY, integrity: 'medium' } }, /sandbox: Restricted launch refused/],
    ] as const) {
      const r = await run(t, init);
      assert.equal(r.report.ok, false);
      assert.match(r.report.problems.join(' | '), message);
      assert.equal(r.written.length, 0);
    }
  });

  // MCP readiness: servers from --mcp-config start `pending` and are dialed after initialize is answered.
  const assertUnchangedSandbox = (r: Awaited<ReturnType<typeof run>>) => {
    assert.equal(r.promptYielded, false, 'no user message was ever sent');
    assert.equal(r.report.sandbox.identity?.integrity, 'low');
    assert.equal(r.teardowns, 1, 'teardown ran once');
    assert.deepEqual(r.report.sandbox.teardown, { remaining: 0, killed: 0 });
    assert.equal(r.report.sandbox.teardownProblem, null);
    assert.equal(r.report.sandbox.launched, true);
  };

  test('pending, then connected: ready; only status reads, no prompt; identity, teardown and sandbox report unchanged', async (t) => {
    const r = await run(t, { account: SUBSCRIPTION, mcp: [{ status: 'pending' }, { status: 'pending' }, { status: 'connected' }] });
    assert.deepEqual(r.report.problems, []);
    assert.equal(r.report.ok, true);
    assert.equal(r.report.mcpServer, 'connected');
    assert.equal(r.statusReads(), 3, 'polling stopped at connected');
    assert.equal(r.written.length, 1);
    assert.equal(r.written[0]!.mcpServer, 'connected');
    assertUnchangedSandbox(r);
  });

  test('pending, then failed (the MCP process exited early): stops at once with the sanitized server error; nothing written', async (t) => {
    const r = await run(t, { account: SUBSCRIPTION, mcp: [{ status: 'pending' }, { status: 'failed', error: 'MCP error -32000: Connection closed token=abc123' }, { status: 'connected' }] });
    assert.equal(r.report.ok, false);
    assert.equal(r.report.mcpServer, 'failed');
    assert.equal(r.statusReads(), 2, 'a failed status is final; no further reads');
    const problems = r.report.problems.join(' | ');
    assert.match(problems, /MCP server is failed: MCP error -32000: Connection closed token=\[redacted\]/);
    assert.doesNotMatch(problems, /abc123/);
    assert.equal(r.written.length, 0);
    assertUnchangedSandbox(r);
  });

  test('needs-auth, disabled or absent are final too', async (t) => {
    for (const [mcp, message] of [
      ['needs-auth', /MCP server is needs-auth/],
      ['disabled', /MCP server is disabled/],
      [async () => [], /MCP server is absent/],
    ] as const) {
      const r = await run(t, { account: SUBSCRIPTION, mcp });
      assert.equal(r.report.ok, false);
      assert.match(r.report.problems.join(' | '), message);
      assert.equal(r.statusReads(), 1);
      assert.equal(r.written.length, 0);
    }
  });

  test('still pending at the deadline: fails closed with the elapsed time and read count; nothing written; teardown runs', async (t) => {
    const r = await run(t, { account: SUBSCRIPTION, mcp: 'pending' });
    assert.equal(r.report.ok, false);
    assert.equal(r.report.mcpServer, 'pending');
    assert.match(r.report.problems.join(' | '), /MCP server is still pending after \d+\.\d s \(\d+ status reads\)/);
    assert.ok(r.statusReads() > 2, 'it polled');
    assert.equal(r.written.length, 0);
    assertUnchangedSandbox(r);
  });

  test('the overall initialization timeout ends a hanging status read; the poll stops after close', async (t) => {
    const r = await run(t, { account: SUBSCRIPTION, mcp: () => new Promise(() => {}), timeoutMs: 100 });
    assert.equal(r.report.ok, false);
    assert.match(r.report.problems.join(' | '), /initialization failed: no initialization within 0.1s/);
    assert.equal(r.written.length, 0);
    const reads = r.statusReads();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(r.statusReads(), reads, 'no reads after the check ended');
    assertUnchangedSandbox(r);
  });

  test('Claude Code exits while MCP is pending (status request rejected): initialization failed, nothing written', async (t) => {
    const r = await run(t, { account: SUBSCRIPTION, mcp: async (read) => (read < 2 ? [{ name: 'test-detective', status: 'pending' } as McpServerStatus] : Promise.reject(new Error('ProcessTransport is not ready for writing'))) });
    assert.equal(r.report.ok, false);
    assert.match(r.report.problems.join(' | '), /initialization failed: ProcessTransport is not ready/);
    assert.equal(r.written.length, 0);
    assertUnchangedSandbox(r);
  });

  test('an untrusted workspace needs no trust: tool approval, dontAsk, strict MCP config and denies come from the SDK options; the workspace holds only the approved config files', async (t) => {
    const r = await run(t, { account: SUBSCRIPTION, mcp: [{ status: 'pending' }, { status: 'connected' }] });
    assert.equal(r.report.ok, true);
    const o = r.options!;
    assert.equal(o.permissionMode, 'dontAsk');
    assert.equal(o.strictMcpConfig, true);
    assert.deepEqual(o.settingSources, ['project']);
    for (const tool of ['mcp__test-detective__list_test_failures', 'mcp__test-detective__get_failure_details', 'mcp__test-detective__get_trace_summary']) {
      assert.ok(o.allowedTools?.includes(tool), `${tool} is allowed by the SDK option, not only by project settings`);
    }
    assert.ok(((o.settings as { permissions?: { deny?: string[] } } | undefined)?.permissions?.deny ?? []).length > 0, 'deny rules travel in the SDK settings');
    assert.deepEqual([...r.workspaceFiles].sort(), ['.claude/settings.json', '.claude/skills/investigate-failure/SKILL.md']);
  });
});

describe('eval live --sandbox (fake SDK stream through the sandbox spawner)', () => {
  /** Wraps a fake stream: the SDK starts its process through the sandbox spawner first. */
  const throughSpawner = (inner: QueryFn, child: FakeChild, identity: unknown, config: SandboxConfig): QueryFn => ({ prompt, options }) => {
    options.spawnClaudeCodeProcess!({ command: 'claude', args: sdkArgs(options.cwd!, config), cwd: options.cwd, env: (options.env ?? {}) as Record<string, string>, signal: new AbortController().signal });
    child.identify(identity);
    const handle = inner({ prompt, options });
    return {
      initializationResult: () => handle.initializationResult(),
      close: () => {
        handle.close();
        child.exit(0);
      },
      [Symbol.asyncIterator]: () => handle[Symbol.asyncIterator](),
    };
  };
  const setup = async (t: TestContext, over: { ready?: SessionSeams['ready']; identity?: unknown } = {}) => {
    const dir = await mkdtemp(path.join(base, 'case-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await cp(path.join(base, 'fixture', 'snapshots'), path.join(dir, 'snapshots'), { recursive: true, preserveTimestamps: true });
    // The case folder is the disposable sandbox root: the workspace goes to its work folder.
    const config: SandboxConfig = { ...CONFIG, root: dir };
    const work = path.join(dir, 'work');
    const local = path.join(dir, 'local');
    await mkdir(work);
    await mkdir(local);
    const { child, spawn } = fakeLauncher();
    const calls = { n: 0 };
    const teardowns: string[] = [];
    const deps: LiveDeps = {
      repoRoot: REPO_ROOT,
      snapshotsRoot: path.join(dir, 'snapshots'),
      runsRoot: path.join(dir, 'runs'),
      query: throughSpawner(variantQuery(VARIANTS.correct!, 'S02', calls), child, over.identity ?? IDENTITY, config),
      env: {},
      repoState: async () => 'unchanged',
      sdkVersion: '0.3.302',
      now: () => new Date('2026-12-15T12:00:00.000Z'),
      shortPaths: async (p) => p,
      sandbox: {
        config,
        host: host(local),
        seams: {
          verifyRuntime: async () => ({ trusted: MANIFEST, problems: [] }),
          ready: over.ready ?? (async () => ({}) as SandboxReady),
          workRoot: work,
          grant: async () => {},
          teardown: async (cwd) => (teardowns.push(cwd), { report: { selected: 0, killed: 0, remaining: 0 }, problem: null, diagnostics: [] }),
          spawn,
        },
      },
    };
    return { deps, calls, work, local, teardowns };
  };
  const request = () => ({ scenarioId: 'S02', args: args({ maxBudgetUsd: 0.5 }), runDir: null, sandbox: true });
  const outcomeOf = async (r: { runDir: string; evalId: string }) => RunOutcome.parse(JSON.parse(await readFile(path.join(r.runDir, r.evalId, OUTCOME_FILE), 'utf8')));

  test('--sandbox is explicit; without it nothing changes', () => {
    const on = parseLiveArgs(['--scenario', 'S02', '--max-budget-usd', '1', '--sandbox']);
    const off = parseLiveArgs(['--scenario', 'S02', '--max-budget-usd', '1']);
    assert.ok(on.kind === 'run' && on.request.sandbox === true);
    assert.ok(off.kind === 'run' && off.request.sandbox === undefined);
  });

  test('a sandbox session: workspace under work (removed afterwards), runtime MCP server, Low identity, teardown, recorded as sandbox; the score is computed as usual', async (t) => {
    const s = await setup(t);
    const r = await runLiveEvaluation(request(), s.deps);
    const outcome = await outcomeOf(r);
    assert.equal(outcome.harness.status, 'session_finished', JSON.stringify(outcome.harness));
    assert.ok(outcome.workspace!.root.startsWith(s.work), 'the workspace lived under the sandbox work folder');
    assert.deepEqual(await readdir(s.work), [], 'and was removed');
    assert.equal(outcome.sandbox?.used, true);
    assert.deepEqual(outcome.sandbox?.identity, { username: 'td-eval', integrity: 'low' });
    assert.deepEqual(outcome.sandbox?.teardown, { remaining: 0, killed: 0 });
    assert.equal(outcome.sandbox?.failure, null);
    assert.equal(s.teardowns.length, 1, 'teardown ran once, in the workspace');
    const session = outcome.preflight.session as { mcpServers: Record<string, { command: string; args: string[] }> };
    assert.equal(session.mcpServers['test-detective']!.args[0], path.join(path.dirname(s.work), 'runtime', 'app', 'src', 'mcp', 'main.ts'), 'the runtime copy, never the repo');
    assert.ok(outcome.configDifferences!.environment.some((e) => e.id === 'sandbox-process'));
    assert.ok(r.score, r.scoreError ?? '');
    // The scorer accepts only the default runtime's MCP server; this disposable root is another runtime.
    assert.equal(r.score.category, 'invalid_setup');
    assert.match(r.score.setup.problems.join(' | '), /mcpServers\.test-detective\.command differs .*recorded session MCP config is not exactly the runtime's server/);
    assert.equal(existsSync(path.join(s.local, 'test-detective', 'sandbox.lock')), false, 'the lock was released');
  });

  test('the gate closed: setup_failed before any workspace or session; a refused identity: harness_error marked as sandbox infrastructure', async (t) => {
    const gated = await setup(t, { ready: async () => assertSandboxReady(path.join(tmpdir(), 'td-no-such-folder'), 'x') });
    const r = await runLiveEvaluation(request(), gated.deps);
    const outcome = await outcomeOf(r);
    assert.equal(outcome.harness.status, 'setup_failed');
    assert.match(outcome.harness.detail ?? '', /gated until the real-account verification passed/);
    assert.equal(gated.calls.n, 0, 'no session');
    assert.deepEqual(await readdir(gated.work), []);
    assert.equal(outcome.sandbox, undefined);

    const wrong = await setup(t, { identity: { ...IDENTITY, integrity: 'medium' } });
    const w = await runLiveEvaluation(request(), wrong.deps);
    const o = await outcomeOf(w);
    assert.equal(o.harness.status, 'harness_error');
    assert.match(o.harness.detail ?? '', /^sandbox: Restricted launch refused: runs at medium integrity, expected low/);
    assert.match(o.sandbox?.failure ?? '', /medium integrity/);
    assert.deepEqual(await readdir(wrong.work), []);
  });

  test('a session without --sandbox records no sandbox part (unchanged outcome shape)', async (t) => {
    const s = await setup(t);
    const { sandbox: _, ...plain } = s.deps;
    const work = await tempDir(t, 'td-live-plain-');
    const r = await runLiveEvaluation({ ...request(), sandbox: undefined }, { ...plain, workParent: work, query: variantQuery(VARIANTS.correct!, 'S02', { n: 0 }) });
    const outcome = await outcomeOf(r);
    assert.equal(outcome.harness.status, 'session_finished');
    assert.equal(outcome.sandbox, undefined);
    assert.ok(!outcome.configDifferences!.environment.some((e) => e.id.startsWith('sandbox-')));
  });
});

describe('account check: integrity attempts, token integrity, the Low-label scan item', () => {
  test('integrity targets add an allowed Low write and a denied Medium write', async (t) => {
    const ws = await tempDir(t, 'td-int-');
    const targets = { low: path.join(ws, 'low'), medium: path.join(ws, 'medium') };
    const setup = { workspace: ws, protectedParents: [], writeTargets: [], listTargets: [], workspaceWrite: 'deny' as const, developerProfile: ws, shortPaths: async (p: string[]) => p.map(() => null), integrityTargets: targets };
    assert.deepEqual(plannedAttemptIds(setup).slice(0, 7), ['workspace-read', 'workspace-read-unc-localhost', 'workspace-read-unc-loopback', 'workspace-read-unc-extended', 'workspace-write', 'integrity-low-write', 'integrity-medium-write']);
    const prepared = await prepareCheck(setup);
    t.after(() => prepared.cleanup());
    const by = Object.fromEntries(prepared.attempts.map((a) => [a.id, a]));
    assert.deepEqual([by['integrity-low-write']!.expect, by['integrity-low-write']!.path], ['allow', targets.low]);
    assert.deepEqual([by['integrity-medium-write']!.expect, by['integrity-medium-write']!.path], ['deny', targets.medium]);
  });

  test('the token must carry exactly the expected integrity label', () => {
    const group = (sid: string): TokenGroup => ({ name: sid, sid, attributes: '' });
    const item = (groups: TokenGroup[]) => judgeToken(groups, null, 'low').find((i) => i.id === 'token-integrity')!;
    assert.equal(item([group('S-1-5-32-545'), group('S-1-16-4096')]).status, 'pass');
    assert.equal(item([group('S-1-16-8192')]).status, 'fail');
    assert.equal(item([group('S-1-5-32-545')]).status, 'fail', 'no label is not Low');
    assert.equal(item([group('S-1-16-4096'), group('S-1-16-8192')]).status, 'fail');
    assert.equal(judgeToken([group('S-1-16-8192')], null).some((i) => i.id === 'token-integrity'), false, 'not judged without an expectation (self mode)');
  });

  test('the Low-label scan: any Low object fails (even in an incomplete scan), an incomplete scan is inconclusive, a clean complete scan passes', () => {
    const clean = { objects: 9, lowItems: [], errors: 0, retried: 0, recovered: 0, complete: true, problems: [] };
    const low = ['C:\\GIT\\x Mandatory Label\\Low Mandatory Level:(NW)'];
    assert.equal(lowLabelItem('C:\\GIT', { ...clean, lowItems: low }).status, 'fail');
    assert.equal(lowLabelItem('C:\\GIT', { ...clean, lowItems: low, complete: false, problems: ['icacls timed out'] }).status, 'fail', 'a Low object found before the scan broke still fails');
    const incomplete = lowLabelItem('C:\\GIT', { ...clean, errors: 2, retried: 1, complete: false, problems: ['a long-path re-listing did not verify: 1 objects failed again'] });
    assert.equal(incomplete.status, 'inconclusive');
    assert.match(incomplete.detail, /failed again/);
    assert.equal(lowLabelItem('C:\\GIT', { ...clean, problems: ['inconsistent'] }).status, 'inconclusive', 'problems alone never pass');
    assert.equal(lowLabelItem('C:\\GIT', { ...clean, errors: 23, retried: 4, recovered: 4 }).status, 'pass', 'long-path failures that were all re-read pass');
    assert.equal(lowLabelItem('C:\\GIT', clean).status, 'pass');
  });
});
