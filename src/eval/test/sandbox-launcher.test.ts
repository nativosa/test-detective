import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { credentialFile, DEFAULT_SANDBOX, LAUNCHER_SCRIPT, RUNTIME_SCRIPTS_DIR } from '../sandbox/config.ts';
import { prepareCheck, probePlan } from '../sandbox/check.ts';
import { buildLaunch, effectiveCommandLine, encodeHeader, hostFromEnv, identityProblems, launchRestricted, MAX_LOGON_COMMAND_LINE, parseIdentityLine, requiredIntegrity, RestrictedLaunchError } from '../sandbox/launcher.ts';
import { accountCheckSetup } from '../sandbox/run-check.ts';
import type { LaunchHost, SandboxIdentity, SpawnFn, Stage2Header } from '../sandbox/launcher.ts';
import { tempDir } from './helpers.ts';

// R4b Step 1D: the restricted launcher without the evaluation account. Request building and
// validation, the identity handshake (fake process), stage2/teardown run as the developer only
// where they must refuse or only plan, and launch-as.ps1's refusals before any logon.

const exec = promisify(execFile);
const HOST: LaunchHost = {
  computer: 'TESTPC',
  localAppData: 'C:\\Users\\dev\\AppData\\Local',
  programFiles: 'C:\\Program Files',
  systemRoot: 'C:\\Windows',
  developer: { username: 'dev', home: 'C:\\Users\\dev', sid: 'S-1-5-21-1-2-3-1001' },
};
const header = (edit: (h: Stage2Header) => void = () => {}): Stage2Header => {
  const h: Stage2Header = { target: { kind: 'script', script: 'probe.mjs', args: ['e30='] }, env: {}, expect: { account: 'td-eval', integrity: 'low' } };
  edit(h);
  return h;
};
const CWD = 'C:\\td-eval\\work\\check-1';
const GOOD: SandboxIdentity = { username: 'td-eval', domain: 'TESTPC', home: 'C:\\Users\\td-eval', sid: 'S-1-5-21-1-2-3-2002', integrity: 'low' };

describe('launch request', () => {
  test('starts Windows PowerShell on launch-as.ps1 with a minimal environment and no secret anywhere', () => {
    const launch = buildLaunch(DEFAULT_SANDBOX, HOST, header(), CWD);
    assert.equal(launch.command, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    assert.deepEqual(launch.args, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', LAUNCHER_SCRIPT]);
    assert.deepEqual(Object.keys(launch.env).sort(), ['COMPUTERNAME', 'LOCALAPPDATA', 'PATH', 'ProgramFiles', 'SystemRoot', 'TD_LAUNCH_REQUEST', 'TEMP', 'TMP', 'USERNAME', 'USERPROFILE', 'windir']);
    assert.deepEqual(launch.request, {
      account: 'td-eval',
      // The probe runs at Low integrity: from the runtime's Low-labelled copy of Node.
      node: 'C:\\td-eval\\runtime\\bin\\node.exe',
      credentialFile: 'C:\\Users\\dev\\AppData\\Local\\test-detective\\eval-account.xml',
      runtime: 'C:\\td-eval\\runtime',
      cwd: CWD,
      header: launch.request.header,
    });
    assert.deepEqual(JSON.parse(Buffer.from(launch.request.header, 'base64').toString('utf8')), header());
    assert.equal(launch.request.credentialFile, credentialFile(HOST.localAppData), 'only the path, never the contents');
    assert.doesNotMatch(JSON.stringify(launch), /password|ANTHROPIC|OAUTH|apiKey/i);
  });

  test('Low integrity for the probe and Claude Code (runtime node), Medium for teardown only (host node); any other pairing is refused', () => {
    const teardown: Stage2Header = { target: { kind: 'script', script: 'teardown.mjs', args: ['--account', 'td-eval'] }, env: {}, expect: { account: 'td-eval', integrity: 'medium' } };
    assert.equal(buildLaunch(DEFAULT_SANDBOX, HOST, teardown, CWD).request.node, 'C:\\Program Files\\nodejs\\node.exe');
    const claude: Stage2Header = { target: { kind: 'claude', args: [] }, env: {}, expect: { account: 'td-eval', integrity: 'low' } };
    assert.equal(buildLaunch(DEFAULT_SANDBOX, HOST, claude, CWD).request.node, 'C:\\td-eval\\runtime\\bin\\node.exe');
    assert.equal(requiredIntegrity(claude.target), 'low');
    assert.equal(requiredIntegrity(teardown.target), 'medium');
    assert.throws(() => buildLaunch(DEFAULT_SANDBOX, HOST, header((h) => (h.expect.integrity = 'medium')), CWD), /probe\.mjs target runs at low integrity, not medium/);
    assert.throws(() => buildLaunch(DEFAULT_SANDBOX, HOST, { ...teardown, expect: { account: 'td-eval', integrity: 'low' } }, CWD), /teardown\.mjs target runs at medium integrity/);
    assert.throws(() => buildLaunch(DEFAULT_SANDBOX, HOST, { ...claude, expect: { account: 'td-eval', integrity: 'medium' } }, CWD), /claude target runs at low integrity/);
    // Claude's arguments never travel on the command line.
    assert.throws(() => encodeHeader({ ...claude, target: { kind: 'claude', args: ['--verbose'] as unknown as [] } }), /over stdin/);
  });

  test('the inherited environment never leaks into the launch, whatever the host process holds', () => {
    const saved = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'sk-should-never-appear';
    try {
      assert.doesNotMatch(JSON.stringify(buildLaunch(DEFAULT_SANDBOX, HOST, header(), CWD)), /sk-should-never-appear|ANTHROPIC/);
    } finally {
      if (saved === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = saved;
    }
  });

  test('refuses the developer as account, a foreign expectation, a working directory outside the sandbox', () => {
    assert.throws(() => buildLaunch({ ...DEFAULT_SANDBOX, account: 'dev' }, HOST, header((h) => (h.expect.account = 'dev')), CWD), /cannot be the developer/);
    assert.throws(() => buildLaunch({ ...DEFAULT_SANDBOX, account: 'td eval' }, HOST, header(), CWD), /Invalid account/);
    assert.throws(() => buildLaunch(DEFAULT_SANDBOX, HOST, header((h) => (h.expect.account = 'other')), CWD), /expect the configured account/);
    assert.throws(() => buildLaunch(DEFAULT_SANDBOX, HOST, header(), 'C:\\GIT\\test-detective'), /inside C:\\td-eval/);
    assert.throws(() => buildLaunch(DEFAULT_SANDBOX, HOST, header(), 'C:\\td-eval\\..\\GIT'), /inside C:\\td-eval/);
    assert.throws(() => buildLaunch(DEFAULT_SANDBOX, HOST, header(), 'work\\x'), /inside C:\\td-eval/);
  });

  test('only allowlisted targets, arguments and configuration variables; auth and provider variables never pass', () => {
    assert.throws(() => encodeHeader(header((h) => (h.target = { kind: 'script', script: 'evil.mjs' as 'probe.mjs', args: [] }))), /Unknown stage2 target/);
    assert.throws(() => encodeHeader(header((h) => (h.target.args = ['a\0b']))), /without NUL/);
    for (const name of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'AWS_ACCESS_KEY_ID', 'PATH', 'NODE_OPTIONS', 'TEST_DETECTIVE_REPO_ROOT']) {
      assert.throws(() => encodeHeader(header((h) => (h.env = { [name]: 'x' }))), /may not be passed/, name);
    }
    assert.doesNotThrow(() => encodeHeader(header((h) => (h.env = { CLAUDE_CODE_ENTRYPOINT: 'sdk-ts', CLAUDE_AGENT_SDK_VERSION: '0.3.302' }))));
    assert.throws(() => encodeHeader(header((h) => (h.target.args = ['x'.repeat(20_000)]))), /too long/);
  });
});

describe('identity handshake', () => {
  test('parses the stage2 line and accepts only the evaluation account', () => {
    const line = `TD-SANDBOX-IDENTITY ${JSON.stringify(GOOD)}`;
    assert.deepEqual(parseIdentityLine(line), GOOD);
    assert.equal(parseIdentityLine('TD-SANDBOX-IDENTITY {broken'), null);
    assert.equal(parseIdentityLine('anything else'), null);
    assert.deepEqual(identityProblems(GOOD, DEFAULT_SANDBOX, HOST), []);
  });

  test('never accepts the developer, the developer SID or profile, another machine, or a missing SID', () => {
    assert.match(identityProblems({ ...GOOD, username: 'dev' }, DEFAULT_SANDBOX, HOST).join(), /runs as the developer/);
    assert.match(identityProblems({ ...GOOD, sid: HOST.developer.sid }, DEFAULT_SANDBOX, HOST).join(), /developer SID/);
    assert.match(identityProblems({ ...GOOD, home: 'C:\\Users\\DEV' }, DEFAULT_SANDBOX, HOST).join(), /developer profile/);
    assert.match(identityProblems({ ...GOOD, domain: 'CORP' }, DEFAULT_SANDBOX, HOST).join(), /not this computer/);
    assert.match(identityProblems({ ...GOOD, sid: null }, DEFAULT_SANDBOX, HOST).join(), /no SID/);
  });

  test('with an expected integrity, anything but exactly that level (or an unknown one) is refused', () => {
    assert.deepEqual(identityProblems(GOOD, DEFAULT_SANDBOX, HOST, 'low'), []);
    assert.match(identityProblems({ ...GOOD, integrity: 'medium' }, DEFAULT_SANDBOX, HOST, 'low').join(), /runs at medium integrity, expected low/);
    assert.match(identityProblems({ ...GOOD, integrity: null }, DEFAULT_SANDBOX, HOST, 'low').join(), /unknown integrity/);
    assert.match(identityProblems({ ...GOOD, integrity: 'low' }, DEFAULT_SANDBOX, HOST, 'medium').join(), /expected medium/);
    const { integrity: _, ...old } = GOOD;
    assert.equal(parseIdentityLine(`TD-SANDBOX-IDENTITY ${JSON.stringify(old)}`)?.integrity, null, 'an identity line without integrity never counts as Low');
  });

  class FakeChild extends EventEmitter {
    stdin = new PassThrough();
    stdout = new PassThrough();
    stderr = new PassThrough();
    killed = false;
    kill() {
      this.killed = true;
      return true;
    }
  }
  const fake = () => {
    const child = new FakeChild();
    const calls: { command: string; args: string[]; env: Record<string, string> }[] = [];
    const spawnFn: SpawnFn = (command, args, options) => {
      calls.push({ command, args, env: options.env });
      return child as unknown as ChildProcessWithoutNullStreams;
    };
    return { child, calls, spawnFn };
  };

  test('resolves with the verified identity; diagnostics before and after go to onStderr', async () => {
    const { child, calls, spawnFn } = fake();
    const lines: string[] = [];
    const launched = launchRestricted(DEFAULT_SANDBOX, HOST, header(), CWD, { spawn: spawnFn, onStderr: (l) => lines.push(l) });
    child.stderr.write('warming up\n');
    child.stderr.write(`TD-SANDBOX-IDENTITY ${JSON.stringify(GOOD)}\n`);
    assert.deepEqual(await launched.identity, GOOD);
    child.stderr.write('later\n');
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(lines, ['warming up', 'later']);
    assert.equal(child.killed, false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.args.at(-1), LAUNCHER_SCRIPT);
  });

  test('a wrong identity, no handshake, or an early exit kills the launcher and rejects: never a fallback', async () => {
    const wrong = fake();
    const a = launchRestricted(DEFAULT_SANDBOX, HOST, header(), CWD, { spawn: wrong.spawnFn });
    wrong.child.stderr.write(`TD-SANDBOX-IDENTITY ${JSON.stringify({ ...GOOD, username: 'dev', sid: HOST.developer.sid })}\n`);
    await assert.rejects(a.identity, (e: unknown) => e instanceof RestrictedLaunchError && e.identity && /runs as dev.*developer/.test(e.message));
    assert.equal(wrong.child.killed, true);

    const silent = fake();
    const b = launchRestricted(DEFAULT_SANDBOX, HOST, header(), CWD, { spawn: silent.spawnFn, handshakeTimeoutMs: 20 });
    await assert.rejects(b.identity, (e: unknown) => e instanceof RestrictedLaunchError && !e.identity && /no identity handshake/.test(e.message));
    assert.equal(silent.child.killed, true);

    const exited = fake();
    const c = launchRestricted(DEFAULT_SANDBOX, HOST, header(), CWD, { spawn: exited.spawnFn });
    exited.child.emit('exit', 91);
    await assert.rejects(c.identity, (e: unknown) => e instanceof RestrictedLaunchError && !e.identity && /exited \(91\) before the handshake/.test(e.message));
  });
});

describe('launchRestricted with real child processes that exit immediately (handshake race, diagnostics)', () => {
  /** A disposable Node child running `code` in place of the launcher (no account, no logon). */
  const nodeChild = (code: string): SpawnFn => (_command, _args, options) => spawn(process.execPath, ['-e', code], { stdio: options.stdio, windowsHide: true }) as ChildProcessWithoutNullStreams;
  const launch = (code: string, extra: { handshakeTimeoutMs?: number } = {}) => launchRestricted(DEFAULT_SANDBOX, HOST, header(), CWD, { spawn: nodeChild(code), ...extra });
  const identityLine = `TD-SANDBOX-IDENTITY ${JSON.stringify(GOOD)}`;

  test('an identity written immediately before the process exits is still recognized (stderr is drained before the exit is judged)', async () => {
    for (let i = 0; i < 5; i++) {
      const launched = launch(`process.stderr.write(${JSON.stringify(`${identityLine}\n`)}); process.exit(0)`);
      assert.deepEqual(await launched.identity, GOOD, `run ${i}`);
    }
  });

  test('a recognized identity is only the handshake: the process output still has to be a valid report (the caller decides)', async () => {
    const launched = launch(`process.stderr.write(${JSON.stringify(`${identityLine}\n`)}); process.stdout.write('not a report\\n'); process.exit(0)`);
    await launched.identity;
    let out = '';
    launched.child.stdout.on('data', (d) => (out += d));
    await new Promise((r) => launched.child.once('close', r));
    assert.equal(out.trim(), 'not a report');
    assert.equal(launched.lateIdentityProblems().length, 0);
  });

  test('a launcher start failure keeps its reason and Windows error code; the cause is named', async () => {
    const launched = launch(`process.stderr.write('launch-as: Could not start the evaluation process as td-eval: The service cannot be started (Win32 error 1058)\\n'); process.exit(92)`);
    await assert.rejects(launched.identity, (e: unknown) => {
      assert.ok(e instanceof RestrictedLaunchError && !e.identity);
      assert.match(e.message, /exited \(92\) before the handshake: launcher: the evaluation process could not be started \(Process\.Start \/ CreateProcessWithLogonW\); Win32 error 1058 \(the Secondary Logon service is unavailable\)/);
      assert.deepEqual(e.diagnostics, ['launch-as: Could not start the evaluation process as td-eval: The service cannot be started (Win32 error 1058)']);
      return true;
    });
    const auth = launch(`process.stderr.write('launch-as: Could not start the evaluation process as td-eval: The user name or password is incorrect (Win32 error 1326)\\n'); process.exit(92)`);
    await assert.rejects(auth.identity, /Win32 error 1326 \(the account could not log on/);
    const profile = launch(`process.stderr.write('launch-as: Could not start the evaluation process as td-eval: x (Win32 error 500)\\n'); process.exit(92)`);
    await assert.rejects(profile.identity, /profile could not be loaded/);
  });

  test('a restricted Node process that crashes before its identity is told apart from a launcher refusal, with its own stderr', async () => {
    const launched = launch(`process.stderr.write('node:internal/modules/run_main: Error [ERR_MODULE_NOT_FOUND]: Cannot find module x\\nlaunch-as: the evaluation process exited with code 1\\n'); process.exit(1)`);
    await assert.rejects(launched.identity, (e: unknown) => {
      assert.ok(e instanceof RestrictedLaunchError && !e.identity);
      assert.match(e.message, /exited \(1\) before the handshake: the restricted process \(stage2 under the evaluation account\) exited with code 1 before announcing its identity; see its stderr/);
      assert.match(e.diagnostics.join('\n'), /ERR_MODULE_NOT_FOUND/);
      return true;
    });
    // A child exit code that equals a launcher code is not mistaken for the launcher's refusal.
    const stage2 = launch(`process.stderr.write('stage2: the launcher did not confirm the job object; starting nothing\\nlaunch-as: the evaluation process exited with code 95\\n'); process.exit(95)`);
    await assert.rejects(stage2.identity, /stage2: stage2 got no job confirmation from the relay/);
    const relay = launch(`process.stderr.write('relay: could not put the child in the job object; it was killed (Win32 error 5)\\nlaunch-as: the evaluation process exited with code 96\\n'); process.exit(96)`);
    await assert.rejects(relay.identity, /relay: could not put the child in the job object; it was killed \(Win32 error 5\)/);
  });

  test('malformed, contradictory or late-changing handshakes fail closed; the timeout still applies and kills the process', async () => {
    await assert.rejects(launch(`process.stderr.write('TD-SANDBOX-IDENTITY {broken\\n'); setTimeout(() => {}, 5000)`).identity, /malformed identity handshake/);
    const changing = launch(`process.stderr.write(${JSON.stringify(`${identityLine}\nTD-SANDBOX-IDENTITY ${JSON.stringify({ ...GOOD, username: 'someone' })}\n`)}); setTimeout(() => {}, 5000)`);
    await changing.identity;
    await new Promise((r) => changing.child.once('exit', r));
    assert.match(changing.lateIdentityProblems().join(), /a second, different identity was reported \(someone\)/, 'and the process was killed');
    const silent = launch('setTimeout(() => {}, 10000)', { handshakeTimeoutMs: 200 });
    await assert.rejects(silent.identity, /no identity handshake in time/);
    await new Promise((r) => (silent.child.exitCode !== null || silent.child.signalCode !== null ? r(null) : silent.child.once('exit', r)));
  });

  test('diagnostics are sanitized and bounded', async () => {
    const lines = ['password=hunter2 token: abc123 api_key="k"', 'sk-ant-api03-secretvalue and Bearer eyJhbGciOi', `header ${'QUJD'.repeat(30)}`, 'word '.repeat(200), ...Array.from({ length: 60 }, (_, i) => `line ${i}`)];
    const launched = launch(`process.stderr.write(${JSON.stringify(`${lines.join('\n')}\n`)}); process.exit(3)`);
    await assert.rejects(launched.identity, (e: unknown) => {
      assert.ok(e instanceof RestrictedLaunchError);
      const d = e.diagnostics;
      assert.equal(d[0], 'password=[redacted] token: [redacted] api_key=[redacted]');
      assert.equal(d[1], '[redacted] and Bearer [redacted]');
      assert.equal(d[2], 'header [redacted]');
      assert.ok(d[3]!.length <= 301 && d[3]!.endsWith('…'));
      assert.equal(d.length, 41, '40 lines kept and one note');
      assert.match(d.at(-1)!, /^\(24 more stderr lines not kept\)$/);
      assert.doesNotMatch(d.join('\n'), /hunter2|abc123|secretvalue|eyJhbGciOi/);
      return true;
    });
  });
});

describe('runtime scripts run as the developer only where they must refuse or only plan', () => {
  const stage2 = path.join(RUNTIME_SCRIPTS_DIR, 'stage2.mjs');
  const teardown = path.join(RUNTIME_SCRIPTS_DIR, 'teardown.mjs');
  const runNode = (args: string[], input?: string | Buffer): Promise<{ code: number; stdout: string; stderr: string }> =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, args, { windowsHide: true });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('exit', (code) => resolve({ code: code ?? -1, stdout, stderr }));
      child.stdin.end(input ?? '');
    });
  const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64');
  const me = userInfo().username;
  // What the relay writes once the child is in its job (TdSandboxRelay.cs); sandbox-relay.test.ts runs the real relay.
  const GO = 'TD-JOB-ASSIGNED\n';
  // These run stage2 from the host's node.exe as the developer, so at Medium integrity
  // (sandbox-lowintegrity.test.ts runs it from a Low-labelled copy).
  const medium = (edit: (h: Stage2Header) => void = () => {}) => header((h) => ((h.expect.integrity = 'medium'), edit(h)));

  test('stage2 starts nothing, not even its identity check, until the launcher confirms the job object', async () => {
    for (const input of ['', 'hello\n', 'TD-JOB-ASSIGNED', 'TD-JOB-ASSIGNEDX\n', Buffer.from([0xef, 0xbb, ...Buffer.from('TD-JOB-ASSIGNED\n')])]) {
      const r = await runNode([stage2, b64(medium((h) => (h.expect.account = me)))], input);
      assert.equal(r.code, 95, JSON.stringify(input));
      assert.doesNotMatch(r.stderr, /TD-SANDBOX-IDENTITY/, 'no identity line: whoami never ran');
      assert.equal(r.stdout, '');
    }
  });

  test('stage2 announces who it runs as and refuses to start anything under an unexpected account', async () => {
    const r = await runNode([stage2, b64(medium())], GO);
    assert.equal(r.code, 97);
    const reported = parseIdentityLine(r.stderr.split(/\r?\n/)[0]!);
    assert.equal(reported?.username, me);
    assert.equal(reported?.integrity, 'medium', 'the token integrity, from whoami');
    assert.equal(r.stdout, '', 'the probe never started');
  });

  test('stage2 refuses to start anything at another integrity than the expected one (here Medium, expected Low)', async () => {
    const r = await runNode([stage2, b64(header((h) => (h.expect.account = me)))], GO);
    assert.equal(r.code, 97);
    assert.match(r.stderr, /running at medium integrity, expected low; refusing/);
    assert.equal(r.stdout, '');
    const missing = await runNode([stage2, b64({ ...medium((h) => (h.expect.account = me)), expect: { account: me } })], GO);
    assert.equal(missing.code, 97, 'a header without an expected integrity is refused');
  });

  test('stage2 refuses an auth variable or an unknown target even under the expected account', async () => {
    const auth = await runNode([stage2, b64(medium((h) => ((h.expect.account = me), (h.env = { ANTHROPIC_API_KEY: 'x' }))))], GO);
    assert.equal(auth.code, 90);
    assert.match(auth.stderr, /ANTHROPIC_API_KEY is not allowed/);
    const unknown = await runNode([stage2, b64({ target: { kind: 'script', script: '../../x.mjs', args: [] }, env: {}, expect: { account: me, integrity: 'medium' } })], GO);
    assert.equal(unknown.code, 90);
    assert.match(unknown.stderr, /unknown target/);
  });

  test('stage2 starts the allowlisted probe with inherited stdio when the account matches (with or without a leading BOM)', async () => {
    for (const go of [GO, `﻿${GO}`]) {
      const r = await runNode([stage2, b64(medium((h) => ((h.expect.account = me), (h.target = { kind: 'script', script: 'probe.mjs', args: [b64({ attempts: [], forbidden: [] })] }))))], go);
      assert.equal(r.code, 0, r.stderr);
      assert.equal((JSON.parse(r.stdout) as { identity: { username: string } }).identity.username, me);
    }
  });

  /** The account check's real attempt plan (production setup) on disposable folders. */
  const fullPlan = async (t: TestContext) => {
    const root = await tempDir(t, 'td-plan-');
    const paths = { repoRoot: path.join(root, 'GIT', 'repo'), temp: path.join(root, 'temp'), profile: path.join(root, 'profile'), runtime: 'C:\\td-eval\\runtime', workspace: path.join(root, 'ws') };
    for (const d of [paths.repoRoot, paths.temp, paths.profile, paths.workspace]) await mkdir(d, { recursive: true });
    const prepared = await prepareCheck(accountCheckSetup(paths, async (p) => p.map(() => null)));
    t.after(() => prepared.cleanup());
    return { attempts: prepared.attempts, stdin: probePlan(prepared.attempts, [paths.profile, 'td-private-name']), root };
  };

  test('probe.mjs "-": the full account-check plan arrives over stdin, every attempt answered once, in order', async (t) => {
    const plan = await fullPlan(t);
    assert.ok(plan.attempts.length >= 30, `${plan.attempts.length} attempts`);
    const r = await runNode([path.join(RUNTIME_SCRIPTS_DIR, 'probe.mjs'), '-'], plan.stdin);
    assert.equal(r.code, 0, r.stderr);
    const report = JSON.parse(r.stdout) as { results: { id: string }[] };
    assert.deepEqual(report.results.map((x) => x.id), plan.attempts.map((a) => a.id));
  });

  test('probe.mjs "-" refuses a missing, truncated, reordered, altered, malformed or oversized plan: no report, exit 3, no payload or path in the message', async (t) => {
    const plan = await fullPlan(t);
    const sealed = JSON.parse(Buffer.from(plan.stdin.trim(), 'base64').toString('utf8')) as { attempts: { id: string; op: string; path: string }[]; count: number; sha256: string; forbidden: string[] };
    const encode = (value: unknown) => `${Buffer.from(JSON.stringify(value)).toString('base64')}\n`;
    const cases: [string, string, RegExp][] = [
      ['missing', '', /empty/],
      ['truncated', plan.stdin.slice(0, Math.floor(plan.stdin.length / 2)), /not JSON|not one base64 line/],
      ['two lines', `${plan.stdin}${plan.stdin}`, /not one base64 line/],
      ['not base64', 'hello world\n', /not one base64 line/],
      ['count short', encode({ ...sealed, attempts: sealed.attempts.slice(1) }), /incomplete/],
      ['reordered', encode({ ...sealed, attempts: [...sealed.attempts].reverse() }), /hash mismatch/],
      ['altered path', encode({ ...sealed, attempts: sealed.attempts.map((a, i) => (i === 0 ? { ...a, path: 'C:\\elsewhere' } : a)) }), /hash mismatch/],
      ['bad op', encode({ ...sealed, attempts: sealed.attempts.map((a, i) => (i === 0 ? { ...a, op: 'delete' } : a)) }), /malformed attempt/],
      ['other schema', encode({ ...sealed, schema: 2 }), /not a version 1 plan/],
      ['oversized', 'QUFB'.repeat(300_000), /too long/],
    ];
    for (const [name, input, message] of cases) {
      const r = await runNode([path.join(RUNTIME_SCRIPTS_DIR, 'probe.mjs'), '-'], input);
      assert.equal(r.code, 3, name);
      assert.equal(r.stdout, '', `${name}: no report`);
      assert.match(r.stderr, /^probe: invalid plan on stdin \(/, name);
      assert.match(r.stderr, message, name);
      assert.ok(!r.stderr.includes(plan.root) && !r.stderr.includes('td-private-name') && r.stderr.length < 200, `${name}: no path, name or payload`);
    }
  });

  test('the launch command line stays under the CreateProcessWithLogonW limit for the probe ("-") and the teardown; a plan on the command line is refused before anything starts', async (t) => {
    const plan = await fullPlan(t);
    const cwd = 'C:\\td-eval\\work\\check-abcdef';
    const launchOf = (script: 'probe.mjs' | 'teardown.mjs', args: string[]) => buildLaunch(DEFAULT_SANDBOX, HOST, { target: { kind: 'script', script, args }, env: {}, expect: { account: 'td-eval', integrity: script === 'teardown.mjs' ? 'medium' : 'low' } }, cwd);
    for (const [script, args] of [['probe.mjs', ['-']], ['teardown.mjs', ['--account', 'td-eval']]] as const) {
      const length = effectiveCommandLine(launchOf(script, [...args]).request).length;
      assert.ok(length <= MAX_LOGON_COMMAND_LINE, `${script}: ${length}`);
    }
    // What the failed second check did: the whole plan as an argument.
    const legacy = Buffer.from(JSON.stringify({ attempts: plan.attempts.map(({ id, op, path: p }) => ({ id, op, path: p })), forbidden: [] })).toString('base64');
    assert.throws(() => launchOf('probe.mjs', [legacy]), /command line would be \d{4,} characters; CreateProcessWithLogonW takes at most 1023/);
    assert.equal(MAX_LOGON_COMMAND_LINE, 1023);
    const script = readFileSync(LAUNCHER_SCRIPT, 'utf8');
    assert.match(script, /\$commandLineLength = \$request\.node\.Length \+ 3 \+ \$info\.Arguments\.Length\s+if \(\$commandLineLength -gt 1023\) \{ Stop-Launch [^}]* 90 \}/, 'launch-as.ps1 refuses too, before any logon');
    assert.ok(script.indexOf('$commandLineLength -gt 1023') < script.indexOf('[TdSandboxRelay]::Run'));
  });

  const domain = process.env.USERDOMAIN ?? 'TESTPC';
  // LIST_SCRIPT's shape: every process with parent, creation time (UTC), image and owner ("" when Windows doesn't say).
  const row = (pid: number, ppid: number, name: string, owner: string, created = '2026-12-14T20:00:00.0000000Z') => ({ pid, ppid, created, name, owner });
  const listing = JSON.stringify([
    row(101, 7, 'node.exe', `${domain}\\${me}`),
    row(102, 7, 'claude.exe', `${domain.toLowerCase()}\\${me.toUpperCase()}`),
    row(103, 7, 'explorer.exe', `${domain}\\someone-else`),
    row(104, 4, 'svchost.exe', ''),
    row(105, 7, 'node.exe', `OTHERPC\\${me}`),
    row(106, 7, 'node.exe', `${domain}\\${me}x`),
  ]);

  test('teardown selects exactly its own account’s processes (full owner name), never another user, machine or a longer name', async () => {
    const r = await runNode([teardown, '--account', me, '--plan', '--from-stdin'], listing);
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout) as { user: string; plan: number[] };
    assert.equal(out.user.toLowerCase(), `${domain}\\${me}`.toLowerCase());
    assert.deepEqual(out.plan, [101, 102]);
  });

  test('teardown fails closed on a malformed or empty listing: no plan, no count, exit 99', async () => {
    for (const bad of ['', 'not json', '{}', '[]', JSON.stringify([{ pid: 1, ppid: 0, name: 'x' }]), JSON.stringify([row(101, 7, 'node.exe', `${domain}\\${me}`, 'yesterday')]), JSON.stringify([{ ...row(101, 7, 'node.exe', `${domain}\\${me}`), pid: -1 }]), '"INFO: No tasks"']) {
      const r = await runNode([teardown, '--account', me, '--plan', '--from-stdin'], bad);
      assert.equal(r.code, 99, bad);
      const out = JSON.parse(r.stdout) as { unverified?: string; plan?: unknown; remaining?: unknown };
      assert.match(out.unverified ?? '', /ownership cannot be established/, bad);
      assert.equal(out.plan, undefined);
      assert.equal(out.remaining, undefined);
    }
  });

  test('teardown excludes only its demonstrably own helpers (by PID, parent and creation time), never an image name', async () => {
    const t = (await import(pathToFileURL(teardown).href)) as {
      parseListing: (text: string) => { pid: number; ppid: number; created: number | null; name: string; owner: string }[] | null;
      selfOwned: (rows: unknown[], ids: { self: number; parent: number; helper: number | null }) => Set<number>;
      selectTargets: (rows: unknown[], user: string, owned: Set<number>) => number[];
    };
    const user = 'PC\\td-eval';
    const at = (s: number) => `2026-12-14T20:00:${String(s).padStart(2, '0')}.0000000Z`;
    // stage2 (10) started teardown (20); teardown's listing helper (30) brought its conhost (31).
    const rows = t.parseListing(JSON.stringify([
      row(10, 5, 'node.exe', user, at(10)), // stage2: the parent
      row(11, 10, 'conhost.exe', user, at(11)), // stage2's console host
      row(20, 10, 'node.exe', user, at(20)), // teardown itself
      row(21, 20, 'conhost.exe', user, at(21)), // teardown's console host
      row(30, 20, 'powershell.exe', user, at(30)), // the listing helper
      row(31, 30, 'conhost.exe', user, at(31)), // the helper's console host
      row(40, 999, 'node.exe', user, at(2)), // a genuine leftover (its parent, an earlier probe, is gone)
      row(41, 40, 'conhost.exe', user, at(3)), // the leftover's console host: same image, not ours
      row(42, 999, 'tasklist.exe', user, at(4)), // a leftover tasklist.exe: same image as a helper, not ours
      row(43, 20, 'node.exe', user, at(1)), // claims teardown as parent but is older: a reused PID, not ours
      row(44, 10, 'conhost.exe', user, at(5)), // claims stage2 as parent but is older than stage2: not ours
      row(45, 10, 'node.exe', user, at(12)), // another child of stage2 that is not a console host: not ours
      row(50, 4, 'explorer.exe', 'PC\\someone-else', at(1)),
    ]))!;
    assert.ok(rows);
    const owned = t.selfOwned(rows, { self: 20, parent: 10, helper: 30 });
    assert.deepEqual([...owned].sort((a, b) => a - b), [10, 11, 20, 21, 30, 31]);
    assert.deepEqual(t.selectTargets(rows, user, owned), [40, 41, 42, 43, 44, 45], 'every genuine or unprovable leftover is counted');
    // A "helper" PID that teardown did not start (its parent is someone else) is not excluded, nor its console host.
    assert.ok(!t.selfOwned(rows, { self: 20, parent: 10, helper: 40 }).has(40));
    assert.ok(!t.selfOwned(rows, { self: 20, parent: 10, helper: 40 }).has(41));
    // Without creation times nothing can be proven to be a child: only self and parent stay excluded.
    const undated = rows.map((r) => ({ ...r, created: null }));
    assert.deepEqual([...t.selfOwned(undated, { self: 20, parent: 10, helper: 30 })].sort((a, b) => a - b), [10, 20, 30]);
  });

  test('teardown on a real listing (as the developer, nothing ended): its own listing helper and that helper\'s console host are excluded, other processes of the account are not', { skip: process.platform !== 'win32' && 'Windows only', timeout: 120_000 }, async () => {
    const t = (await import(pathToFileURL(teardown).href)) as {
      listProcesses: () => { rows: { pid: number; ppid: number; created: number | null; name: string; owner: string }[] | null; helper: number | null };
      selfOwned: (rows: unknown[], ids: { self: number; parent: number; helper: number | null }) => Set<number>;
      selectTargets: (rows: unknown[], user: string, owned: Set<number>) => number[];
    };
    const { rows, helper } = t.listProcesses();
    assert.ok(rows && helper, 'the real listing parsed');
    const helperRow = rows.find((r) => r.pid === helper);
    assert.equal(helperRow?.ppid, process.pid, 'the helper is this process\'s child');
    const helperConsole = rows.find((r) => r.ppid === helper && r.name.toLowerCase() === 'conhost.exe');
    const owned = t.selfOwned(rows, { self: process.pid, parent: process.ppid, helper });
    assert.ok(owned.has(helper!));
    if (helperConsole) assert.ok(owned.has(helperConsole.pid), 'the helper\'s own console host');
    const user = `${process.env.USERDOMAIN}\\${me}`;
    const targets = t.selectTargets(rows, user, owned);
    assert.ok(!targets.includes(helper!) && !targets.includes(process.pid));
    const others = rows.filter((r) => r.owner.toLowerCase() === user.toLowerCase() && !owned.has(r.pid));
    assert.deepEqual(targets.sort(), others.map((r) => r.pid).sort(), 'every other process of the account is counted');
    assert.ok(others.length > 0, 'the developer has other processes (this session), and they are all counted');
  });

  test('teardown refuses to run for another account than its own (it can never end the developer’s processes for td-eval)', async () => {
    const r = await runNode([teardown, '--account', 'td-eval', '--plan', '--from-stdin'], listing);
    assert.equal(r.code, 97);
    assert.deepEqual(JSON.parse(r.stdout), { refused: 'identity' });
  });

  test('ending processes is guarded three times: own account, a stage2 parent, and no Administrators in the token', () => {
    const source = readFileSync(teardown, 'utf8');
    const kill = source.indexOf("'taskkill.exe'");
    for (const guard of ["out({ refused: 'identity' }, 97)", "out({ refused: 'not-stage2' }, 96)", "out({ refused: 'administrator' }, 98)", "out({ user, plan: targets }, 0)"]) {
      const at = source.indexOf(guard);
      assert.ok(at > 0 && at < kill, `${guard} comes before taskkill`);
    }
    assert.doesNotMatch(source, /taskkill[^\n]*\/T/, 'never kills a tree by PID: each process is checked to be the account’s own');
  });
});

describe('launch-as.ps1 refuses before any logon, under the minimal environment buildLaunch produces', { skip: process.platform !== 'win32' && 'Windows only' }, () => {
  /**
   * Runs launch-as.ps1 exactly as launchRestricted would (buildLaunch's command, arguments and
   * environment), with LOCALAPPDATA pointed at a disposable folder so the credential it looks for is
   * a test file, never the real one. Only the request is replaced per case.
   */
  const run = async (localAppData: string, request: unknown) => {
    const host = { ...hostFromEnv(process.env, { username: userInfo().username, home: process.env.USERPROFILE ?? '', sid: null }), localAppData };
    const launch = buildLaunch(DEFAULT_SANDBOX, host, header(), CWD);
    const env = { ...launch.env };
    if (request === undefined) delete (env as Record<string, string | undefined>).TD_LAUNCH_REQUEST;
    else env.TD_LAUNCH_REQUEST = JSON.stringify(request);
    assert.deepEqual(Object.keys(env).filter((k) => !Object.keys(launch.env).includes(k)), [], 'nothing beyond the production environment');
    try {
      await exec(launch.command, launch.args, { env, windowsHide: true, timeout: 60_000 });
      return { code: 0, stderr: '' };
    } catch (error) {
      return { code: (error as { code: number }).code, stderr: (error as { stderr: string }).stderr };
    }
  };
  /** A disposable sandbox layout (<root>\runtime\bin\stage2.mjs, <root>\work\w) and LOCALAPPDATA. */
  const layout = async (t: Parameters<typeof tempDir>[0]) => {
    const root = await tempDir(t, 'td-launch-');
    const runtime = path.join(root, 'runtime');
    const cwd = path.join(root, 'work', 'w');
    const localAppData = path.join(root, 'appdata');
    await mkdir(path.join(runtime, 'bin'), { recursive: true });
    await mkdir(cwd, { recursive: true });
    await mkdir(path.join(localAppData, 'Temp'), { recursive: true });
    await writeFile(path.join(runtime, 'bin', 'stage2.mjs'), '');
    const good = { account: 'td-eval', node: path.join(process.env.ProgramFiles ?? '', 'nodejs', 'node.exe'), credentialFile: credentialFile(localAppData), runtime, cwd, header: 'e30=' };
    return { root, runtime, cwd, localAppData, good };
  };

  test('no request, a wrong executable, a wrong credential path, the current user, bad paths: refused with 90', async (t) => {
    const { root, runtime, localAppData, good } = await layout(t);
    assert.equal((await run(localAppData, undefined)).code, 90);
    const refused = async (edit: Record<string, unknown>, pattern: RegExp) => {
      const r = await run(localAppData, { ...good, ...edit });
      assert.equal(r.code, 90, `${JSON.stringify(edit)}: ${r.stderr}`);
      assert.match(r.stderr, pattern);
    };
    await refused({ node: 'C:\\Windows\\System32\\cmd.exe' }, /Only .*node\.exe may be started/);
    await refused({ credentialFile: path.join(root, 'cred.xml') }, /Unexpected credential file/);
    await refused({ account: userInfo().username }, /cannot be the current user/);
    await refused({ header: 'not base64!' }, /must be base64/);
    await refused({ account: 7 }, /account must be a string/);
    await refused({ runtime: `${runtime}\\..\\runtime` }, /normalized absolute paths/);
    await refused({ cwd: `${good.cwd}\\` }, /absolute drive paths|normalized/);
    await refused({ runtime: path.join(root, 'work') }, /must be <sandbox root>\\runtime/);
    await refused({ cwd: runtime }, /inside <sandbox root>\\work/);
    await refused({ cwd: path.join(root, 'workshop') }, /inside <sandbox root>\\work/);
  });

  test('links in the runtime or working directory are refused', async (t) => {
    const { root, localAppData, good } = await layout(t);
    const elsewhere = path.join(root, 'elsewhere');
    await mkdir(elsewhere);
    await symlink(elsewhere, path.join(root, 'work', 'linked'), 'junction');
    const r = await run(localAppData, { ...good, cwd: path.join(root, 'work', 'linked') });
    assert.equal(r.code, 90);
    assert.match(r.stderr, /must not be links/);
  });

  test('without a stored credential it stops with 91; a credential for another account (decrypted under the minimal environment) also stops with 91', async (t) => {
    const { localAppData, good } = await layout(t);
    const none = await run(localAppData, good);
    assert.equal(none.code, 91);
    assert.match(none.stderr, /No stored evaluation credential/);
    // A throwaway credential for a name that is not the evaluation account: Import-Clixml must work
    // under the minimal environment, and the user-name check must stop before any logon is tried.
    await mkdir(path.dirname(good.credentialFile), { recursive: true });
    await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$s = New-Object System.Security.SecureString; 'x'.ToCharArray() | ForEach-Object { $s.AppendChar($_) }; New-Object System.Management.Automation.PSCredential('${process.env.COMPUTERNAME}\\not-the-account', $s) | Export-Clixml -LiteralPath '${good.credentialFile}'`], { windowsHide: true });
    const other = await run(localAppData, good);
    assert.equal(other.code, 91, other.stderr);
    assert.match(other.stderr, /credential is for a different account/);
    assert.doesNotMatch(`${none.stderr}${other.stderr}`, /password/i);
  });

  test('the script never puts the password anywhere but ProcessStartInfo.Password, and never touches the environment block', () => {
    const script = readFileSync(LAUNCHER_SCRIPT, 'utf8');
    const uses = [...script.matchAll(/\$credential\.Password/g)];
    assert.equal(uses.length, 1);
    assert.match(script, /\$info\.Password = \$credential\.Password/);
    assert.doesNotMatch(script, /EnvironmentVariables\s*[=.[]|\.Environment\b|GetNetworkCredential|ConvertFrom-SecureString|Write-Host|Invoke-Expression/);
    assert.doesNotMatch(script, /(Write-|Stop-Launch)[^\n]*\$credential/);
    assert.match(script, /Add-Type -Path \(Join-Path \$PSScriptRoot 'TdSandboxRelay\.cs'\)/);
    const relay = readFileSync(path.join(path.dirname(LAUNCHER_SCRIPT), 'TdSandboxRelay.cs'), 'utf8');
    assert.match(relay, /KillOnJobClose = 0x2000/);
    assert.match(relay, /if \(!AssignProcessToJobObject\(job, child\.Handle\) \|\| !IsProcessInJob\(child\.Handle, job, out inJob\) \|\| !inJob\) \{\s*int failure = JobFailure\([^)]*\);\s*Kill\(child\);\s*return failure;/, 'a child outside the job is killed before it is ever told to go on');
    assert.match(relay, /static int JobFailure\(string why\) \{\s*Console\.Error\.WriteLine\("relay: " \+ why[^;]*;\s*return 96;/, 'the relay says why it returns 96');
    // A start failure names the Windows error code; a non-zero code the script passes on is said to be the child's.
    assert.match(script, /\$reason -is \[System\.ComponentModel\.Win32Exception\]\) \{ " \(Win32 error \$\(\$reason\.NativeErrorCode\)\)" \}/);
    assert.match(script, /if \(\$code -ne 0\) \{ \[Console\]::Error\.WriteLine\("launch-as: the evaluation process exited with code \$code"\) \}/);
    assert.ok(relay.indexOf('childIn.Write(go') > relay.indexOf('AssignProcessToJobObject(job, child.Handle)'), 'the confirmation is written only after the job assignment');
    assert.ok(relay.indexOf('Pump(Console.OpenStandardInput()') > relay.indexOf('childIn.Write(go'), 'host stdin is relayed only after the confirmation');
  });
});
