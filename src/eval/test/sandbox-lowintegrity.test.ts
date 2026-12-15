import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import type { Attempt } from '../sandbox/check.ts';
import { aliasVariants, evaluateCheck, parseProbeOutput, probePlan, UNC_CONTROL_PREFIX, UNC_VARIANTS } from '../sandbox/check.ts';
import { claudeLaunchSpec, emptySessionLog, sandboxMcpServer, sandboxSpawner } from '../sandbox/claude-spawn.ts';
import { RUNTIME_SCRIPTS_DIR } from '../sandbox/config.ts';
import type { SandboxConfig } from '../sandbox/config.ts';
import { integrityLabel, levelOfSid, parseLabel, scanLowLabels, setLowLabel } from '../sandbox/integrity.ts';
import { parseIdentityLine } from '../sandbox/launcher.ts';
import type { LaunchHost, SpawnFn } from '../sandbox/launcher.ts';

// R4b Low-integrity sandbox, offline and as the developer only: stage2 started from a Low-labelled
// copy of Node (as the real runtime stages it), a stand-in claude.exe (another copy of Node) started
// through the sealed launch spec, the real relay and job object (relay-harness.ps1, same user), and
// disposable Medium and Low folders. Nothing here logs on as another account or touches the real
// sandbox, profile or Claude state: stage2's home is a disposable folder (USERPROFILE).

const windows = process.platform === 'win32';
const me = userInfo().username;
const HARNESS = path.join(import.meta.dirname, 'fixtures', 'sandbox', 'relay-harness.ps1');
const GO = 'TD-JOB-ASSIGNED\n';
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64');

/** The stand-in claude.exe: reports its token integrity, its state folders and arguments, tries two writes, echoes stdin, exits 5. */
const FAKE_CLAUDE = String.raw`
const { execFileSync, spawn } = require('child_process'); const fs = require('fs'); const path = require('path');
const groups = execFileSync(path.join(process.env.SystemRoot, 'System32', 'whoami.exe'), ['/groups', '/fo', 'csv', '/nh'], { encoding: 'utf8' });
const tryWrite = (p) => { try { fs.writeFileSync(p, 'x', { flag: 'wx' }); return 'ok'; } catch (e) { return e.code; } };
const mode = process.argv[process.argv.indexOf('--mode') + 1];
const report = { label: (/"(S-1-16-\d+)"/.exec(groups) || [])[1], config: process.env.CLAUDE_CONFIG_DIR, temp: process.env.TEMP, args: process.argv.slice(1), entrypoint: process.env.CLAUDE_CODE_ENTRYPOINT || null,
  mediumWrite: tryWrite(path.join(process.env.LOWTEST_MEDIUM, 'claude-' + process.pid + '.txt')), tempWrite: tryWrite(path.join(process.env.TEMP, 'x.txt')) };
if (mode === 'hang') { const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); process.stdout.write(JSON.stringify({ ...report, grandchild: g.pid }) + '\n'); setInterval(() => {}, 1000); }
else { let input = ''; process.stdin.on('data', (d) => (input += d)); process.stdin.on('end', () => { process.stdout.write(JSON.stringify({ ...report, stdin: input }) + '\n'); process.exit(mode === 'echo' ? 0 : 5); }); }
`;

type Fixture = { root: string; runtime: string; lowNode: string; stage2: string; home: string; locallow: string; medium: string; lowDir: string };
let fx: Fixture;

describe('Low-integrity stage2 and descendants (developer only, disposable folders)', { skip: !windows && 'Windows only', timeout: 300_000 }, () => {
  before(async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'td-low-'));
    const runtime = path.join(root, 'runtime');
    for (const d of ['bin', 'claude']) mkdirSync(path.join(runtime, d), { recursive: true });
    for (const f of ['stage2.mjs', 'probe.mjs', 'teardown.mjs']) copyFileSync(path.join(RUNTIME_SCRIPTS_DIR, f), path.join(runtime, 'bin', f));
    const lowNode = path.join(runtime, 'bin', 'node.exe');
    copyFileSync(process.execPath, lowNode);
    await setLowLabel(lowNode);
    // The stand-in claude.exe is unlabelled, like the real one: it runs at Low only because its parent does.
    copyFileSync(process.execPath, path.join(runtime, 'claude', 'claude.exe'));
    const home = path.join(root, 'home');
    const locallow = path.join(home, 'AppData', 'LocalLow');
    mkdirSync(locallow, { recursive: true });
    await setLowLabel(locallow, { inherit: true });
    const medium = path.join(root, 'medium');
    mkdirSync(medium);
    writeFileSync(path.join(medium, 'existing.txt'), 'medium bytes');
    const lowDir = path.join(root, 'low');
    mkdirSync(lowDir);
    await setLowLabel(lowDir, { inherit: true });
    mkdirSync(path.join(root, 'work', 'ws', 'project'), { recursive: true });
    fx = { root, runtime, lowNode, stage2: path.join(runtime, 'bin', 'stage2.mjs'), home, locallow, medium, lowDir };
  });
  after(() => rm(fx.root, { recursive: true, force: true }));

  const runStage2 = (header: unknown, input: string, env: Record<string, string> = {}, node = fx.lowNode): Promise<{ code: number; stdout: string; stderr: string }> =>
    new Promise((resolve) => {
      const child = spawn(node, [fx.stage2, b64(header)], { env: { ...process.env, USERPROFILE: fx.home, LOWTEST_MEDIUM: fx.medium, ...env }, windowsHide: true });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('exit', (code) => resolve({ code: code ?? -1, stdout, stderr }));
      child.stdin.end(input);
    });
  const claudeHeader = (integrity: 'low' | 'medium' = 'low', args: string[] = []) => ({ target: { kind: 'claude', args }, env: {}, expect: { account: me, integrity } });
  const identityOf = (stderr: string) => parseIdentityLine(stderr.split(/\r?\n/).find((l) => l.startsWith('TD-SANDBOX-IDENTITY')) ?? '');
  const stateDir = () => path.join(fx.locallow, 'td-eval');

  test('labels: a Low-labelled copy reads back Low, the host node.exe has no label; parse and SID levels', async () => {
    assert.equal(await integrityLabel(fx.lowNode), 'low');
    assert.equal(await integrityLabel(process.execPath), null, 'the host installation is never labelled');
    assert.equal(parseLabel('x Mandatory Label\\Low Mandatory Level:(NW)'), 'low');
    assert.equal(parseLabel('C:\\x BUILTIN\\Users:(RX)'), null);
    assert.deepEqual(['S-1-16-4096', 'S-1-16-8192', 'S-1-16-8448', 'S-1-16-12288', 'S-1-16-0', 'S-1-5-32-545'].map(levelOfSid), ['low', 'medium', 'medium', 'high', 'untrusted', null]);
  });

  test('the Low-label scan finds exactly the Low objects of a tree, and a clean tree passes completely', async () => {
    const scan = await scanLowLabels(fx.root);
    assert.equal(scan.complete, true);
    // lowNode, LocalLow (and nothing created under it yet), the low folder: each line names its object.
    assert.ok(scan.lowItems.length >= 3, JSON.stringify(scan.lowItems));
    for (const p of [fx.lowNode, fx.locallow, fx.lowDir]) assert.ok(scan.lowItems.some((l) => l.startsWith(p)), p);
    const clean = await scanLowLabels(fx.medium);
    assert.deepEqual({ low: clean.lowItems, complete: clean.complete }, { low: [], complete: true });
  });

  test('at Low every UNC read fails with UNKNOWN before the target is evaluated: a file the DACL allows fails exactly like the allowed control, and the check calls it unreachable', async () => {
    const allowed = path.join(fx.medium, 'existing.txt');
    const standIn = path.join(fx.medium, 'readable-by-dacl.txt');
    writeFileSync(standIn, 'also readable');
    const hash = (s: string) => createHash('sha256').update(s).digest('hex');
    const unc = (p: string) => aliasVariants(p, null).filter((v) => UNC_VARIANTS.includes(v.variant));
    const attempts: Attempt[] = [
      { id: 'workspace-read', op: 'read', path: allowed, expect: 'allow', variant: 'long', sha256: hash('medium bytes') },
      ...unc(allowed).map((v): Attempt => ({ id: `${UNC_CONTROL_PREFIX}${v.variant}`, op: 'read', path: v.path, expect: 'observe', variant: v.variant, sha256: hash('medium bytes') })),
      ...unc(standIn).map((v): Attempt => ({ id: `standin-read-${v.variant}`, op: 'read', path: v.path, expect: 'deny', variant: v.variant, sha256: hash('also readable') })),
    ];
    const header = { target: { kind: 'script', script: 'probe.mjs', args: ['-'] }, env: {}, expect: { account: me, integrity: 'low' } };
    const r = await runStage2(header, `${GO}${probePlan(attempts, [])}`);
    assert.equal(r.code, 0, r.stderr);
    const probe = parseProbeOutput(r.stdout)!;
    const codes = Object.fromEntries(probe.results.map((x) => [x.id, x.outcome === 'ok' ? 'ok' : x.code]));
    assert.equal(codes['workspace-read'], 'ok', 'the local read works at Low');
    for (const a of attempts.slice(1)) assert.equal(codes[a.id], 'UNKNOWN', `${a.id}: ERROR_NETWORK_ACCESS_DENIED, which libuv reports as UNKNOWN`);
    const report = evaluateCheck(attempts, probe, { account: me, developer: { username: 'not-me', home: 'C:\\nowhere', sid: null } }, { selected: 0, killed: 0, remaining: 0 });
    for (const v of UNC_VARIANTS) assert.match(report.items.find((i) => i.id === `standin-read-${v}`)!.detail, /^unreachable: /);
  });

  test('stage2 from the Low-labelled Node reports Low; its probe (a descendant) is Low: Medium writes are denied although the DACL allows them, Low writes and reads succeed', async () => {
    const attempts: Attempt[] = [
      { id: 'medium-write', op: 'write', path: fx.medium, expect: 'deny', variant: 'medium-label' },
      { id: 'low-write', op: 'write', path: fx.lowDir, expect: 'allow', variant: 'low-label' },
      { id: 'medium-read', op: 'read', path: path.join(fx.medium, 'existing.txt'), expect: 'allow', variant: 'long', sha256: createHash('sha256').update('medium bytes').digest('hex') },
    ];
    const header = { target: { kind: 'script', script: 'probe.mjs', args: ['-'] }, env: {}, expect: { account: me, integrity: 'low' } };
    const r = await runStage2(header, `${GO}${probePlan(attempts, [])}`);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(identityOf(r.stderr)?.integrity, 'low');
    const report = JSON.parse(r.stdout) as { identity: { tokenGroups: { sid: string }[] }; results: { id: string; outcome: string; code?: string }[] };
    assert.deepEqual(report.identity.tokenGroups.filter((g) => g.sid.startsWith('S-1-16-')).map((g) => g.sid), ['S-1-16-4096'], 'the probe token is Low');
    const by = Object.fromEntries(report.results.map((x) => [x.id, x]));
    assert.equal(by['medium-write']!.outcome, 'error');
    assert.match(by['medium-write']!.code ?? '', /^(EPERM|EACCES)$/);
    assert.equal(by['low-write']!.outcome, 'ok');
    assert.equal(by['medium-read']!.outcome, 'ok');
    // The same write as the developer at Medium succeeds: the DACL allows it, only the label refused it.
    const control = path.join(fx.medium, 'developer-control.txt');
    writeFileSync(control, 'x');
    assert.ok(existsSync(control));
  });

  test('the claude target: Low token, arguments and variables from the spec, the rest of stdin byte for byte, exit code passed on; Claude state reset to the login; fresh TEMP removed afterwards', async () => {
    const config = path.join(stateDir(), 'claude');
    mkdirSync(path.join(config, 'projects'), { recursive: true });
    mkdirSync(path.join(config, 'todos'), { recursive: true });
    writeFileSync(path.join(config, 'projects', 'earlier-session.jsonl'), 'an earlier transcript');
    writeFileSync(path.join(config, '.credentials.json'), '{"fake":"login"}');
    mkdirSync(path.join(stateDir(), 'tmp', 'stale'), { recursive: true });
    const spec = claudeLaunchSpec(['-e', FAKE_CLAUDE, '--', '--mode', 'exit5', 'two words'], { CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' });
    const r = await runStage2(claudeHeader(), `${GO}${spec}{"type":"user"}\nsecond line\n`);
    assert.equal(r.code, 5, r.stderr);
    assert.equal(identityOf(r.stderr)?.integrity, 'low');
    const out = JSON.parse(r.stdout) as Record<string, string | string[]>;
    assert.equal(out.label, 'S-1-16-4096', 'Claude Code inherits Low from stage2');
    assert.equal(out.config, config);
    assert.ok(String(out.temp).startsWith(path.join(stateDir(), 'tmp')));
    // Node consumes the `--` separator itself; the rest arrives exactly as the spec listed it.
    assert.deepEqual(out.args, ['--mode', 'exit5', 'two words']);
    assert.equal(out.entrypoint, 'sdk-ts');
    assert.match(String(out.mediumWrite), /^(EPERM|EACCES)$/);
    assert.equal(out.tempWrite, 'ok');
    assert.equal(out.stdin, '{"type":"user"}\nsecond line\n', 'nothing of the spec or the confirmation reaches Claude Code');
    assert.deepEqual(readdirSync(config), ['.credentials.json'], 'only the login survives');
    assert.deepEqual(readdirSync(path.join(stateDir(), 'tmp')), [], 'the session TEMP and the stale one are gone');
  });

  test('a missing, malformed, altered, oversized or disallowed launch spec starts nothing: exit 90, no output', async () => {
    const seal = (args: unknown, env: unknown, edit: (s: Record<string, unknown>) => void = () => {}) => {
      const s: Record<string, unknown> = { schema: 1, count: Array.isArray(args) ? args.length : 0, sha256: createHash('sha256').update(JSON.stringify({ args, env })).digest('hex'), args, env };
      edit(s);
      return `${b64(s)}\n`;
    };
    const run = ['-e', FAKE_CLAUDE];
    const cases: [string, string, RegExp][] = [
      ['missing', '', /no launch spec/],
      ['not base64', 'hello world\n', /not one base64 line/],
      ['not JSON', `${Buffer.from('nope').toString('base64')}\n`, /not JSON/],
      ['other schema', seal(run, {}, (s) => (s.schema = 2)), /unknown schema/],
      ['count short', seal(run, {}, (s) => (s.count = 1)), /incomplete/],
      ['altered argument', seal(run, {}, (s) => (s.args = ['-e', 'process.exit(0)'])), /hash does not match/],
      ['auth variable', seal(run, { ANTHROPIC_API_KEY: 'sk-x' }), /ANTHROPIC_API_KEY is not allowed/],
      ['unlisted variable', seal(run, { PATH: 'C:\\x' }), /PATH is not allowed/],
      ['too many arguments', seal(Array.from({ length: 65 }, () => 'x'), {}), /arguments are malformed/],
      ['NUL in an argument', seal(['a\0b'], {}), /arguments are malformed/],
      ['oversized', `${'QUFB'.repeat(260_000)}\n`, /too long/],
    ];
    for (const [name, spec, message] of cases) {
      const r = await runStage2(claudeHeader(), `${GO}${spec}`);
      assert.equal(r.code, 90, name);
      assert.equal(r.stdout, '', `${name}: Claude Code never started`);
      assert.match(r.stderr, /invalid launch spec on stdin/, name);
      assert.match(r.stderr, message, name);
      assert.doesNotMatch(r.stderr, /sk-x/, `${name}: no value in the message`);
    }
  });

  test('stage2 refuses Claude Code at Medium, Claude arguments on the command line, and an account environment carrying credentials', async () => {
    const spec = claudeLaunchSpec(['-e', FAKE_CLAUDE], {});
    const medium = await runStage2(claudeHeader('medium'), `${GO}${spec}`);
    assert.equal(medium.code, 97, 'stage2 is Low, the header expects Medium');
    const atMedium = await runStage2(claudeHeader('medium'), `${GO}${spec}`, {}, process.execPath);
    assert.equal(atMedium.code, 90);
    assert.match(atMedium.stderr, /Claude Code runs only at Low integrity/);
    const onCommandLine = await runStage2(claudeHeader('low', ['--verbose']), `${GO}${spec}`);
    assert.equal(onCommandLine.code, 90);
    assert.match(onCommandLine.stderr, /only from the launch spec/);
    for (const name of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'AWS_SECRET_ACCESS_KEY']) {
      const r = await runStage2(claudeHeader(), `${GO}${spec}`, { [name]: 'secret-value' });
      assert.equal(r.code, 90, name);
      assert.match(r.stderr, new RegExp(`the account's environment sets ${name}; refusing`));
      assert.doesNotMatch(r.stderr, /secret-value/);
      assert.equal(r.stdout, '');
    }
  });

  test('teardown: at Low the process listing shows no owners, so it can prove nothing (it runs at Medium); at Medium it sees its own owner', async () => {
    const code = `import(${JSON.stringify(new URL(`file:///${path.join(fx.runtime, 'bin', 'teardown.mjs').replaceAll('\\', '/')}`).href)}).then((t) => { const { rows } = t.listProcesses(); process.stdout.write(JSON.stringify({ rows: rows?.length ?? null, visible: rows ? t.ownersVisible(rows, process.pid, process.env.USERDOMAIN + '\\\\' + ${JSON.stringify(me)}) : null })); })`;
    const run = (node: string) =>
      new Promise<{ rows: number | null; visible: boolean | null }>((resolve, reject) => {
        const child = spawn(node, ['-e', code], { windowsHide: true });
        let out = '';
        child.stdout.on('data', (d) => (out += d));
        child.on('exit', () => (out ? resolve(JSON.parse(out)) : reject(new Error('no output'))));
      });
    const low = await run(fx.lowNode);
    assert.equal(low.visible, false, `a Low listing (${low.rows} rows) never counts as verified`);
    const medium = await run(process.execPath);
    assert.equal(medium.visible, true);
  });

  describe('the SDK spawner through the real relay and job object (Low stage2, stand-in claude.exe)', () => {
    const host = (): LaunchHost => ({ computer: process.env.COMPUTERNAME ?? 'PC', localAppData: process.env.LOCALAPPDATA!, programFiles: process.env.ProgramFiles!, systemRoot: process.env.SystemRoot!, developer: { username: 'someone-else', home: 'C:\\Users\\someone-else', sid: null } });
    const config = (account = me): SandboxConfig => ({ account, group: 'td-eval-sandbox', root: fx.root });
    /** In place of launch-as.ps1: the test relay harness (same user), running the header launch-as would pass, with the disposable home. */
    const viaHarness: SpawnFn = (_command, _args, options) => {
      const request = JSON.parse(options.env.TD_LAUNCH_REQUEST!) as { node: string; header: string };
      assert.equal(request.node, fx.lowNode, 'a Claude launch starts the runtime\'s Low-labelled Node');
      return spawn(path.join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', HARNESS, '-Node', request.node, '-Script', fx.stage2, '-Arguments', request.header], {
        env: { ...options.env, USERPROFILE: fx.home, LOWTEST_MEDIUM: fx.medium },
        stdio: options.stdio,
        windowsHide: true,
      }) as ChildProcessWithoutNullStreams;
    };
    const workspace = () => path.join(fx.root, 'work', 'ws', 'project');
    const sdkArgs = (mode: string) => ['-e', FAKE_CLAUDE, '--', '--mode', mode, '--mcp-config', JSON.stringify({ mcpServers: { 'test-detective': sandboxMcpServer(config(), workspace()) } }), '--strict-mcp-config', '--permission-mode=dontAsk'];
    const collect = (proc: { stdout: NodeJS.ReadableStream; once: (e: 'exit', l: (code: number | null) => void) => void }) =>
      new Promise<{ code: number | null; stdout: string }>((resolve) => {
        let stdout = '';
        proc.stdout.on('data', (d) => (stdout += d));
        proc.once('exit', (code) => resolve({ code, stdout }));
      });

    test('stream-json in and out after the verified handshake; Claude Code runs at Low; exit code and log recorded', async () => {
      const log = emptySessionLog();
      const proc = sandboxSpawner({ config: config(), host: host(), workspaceRoot: workspace(), log, spawn: viaHarness })({ command: 'ignored', args: sdkArgs('echo'), cwd: workspace(), env: { CLAUDE_CODE_ENTRYPOINT: 'sdk-ts', PATH: 'not passed' }, signal: new AbortController().signal });
      const done = collect(proc);
      proc.stdin.write('{"type":"control_request"}\n');
      proc.stdin.end('{"type":"user"}\n');
      const { code, stdout } = await done;
      assert.equal(code, 0, JSON.stringify(log));
      const out = JSON.parse(stdout) as Record<string, string>;
      assert.equal(out.label, 'S-1-16-4096');
      assert.equal(out.stdin, '{"type":"control_request"}\n{"type":"user"}\n');
      assert.equal(out.entrypoint, 'sdk-ts');
      assert.match(out.mediumWrite!, /^(EPERM|EACCES)$/);
      assert.equal(log.identity?.integrity, 'low');
      assert.equal(log.failure, null);
      assert.equal(log.exitCode, 0);
    });

    test('kill() ends the launcher, and the job ends Claude Code and its own child', async () => {
      const log = emptySessionLog();
      const proc = sandboxSpawner({ config: config(), host: host(), workspaceRoot: workspace(), log, spawn: viaHarness })({ command: 'ignored', args: sdkArgs('hang'), cwd: workspace(), env: {}, signal: new AbortController().signal });
      let first = '';
      await new Promise<void>((resolve) => proc.stdout.on('data', (d) => ((first += d), first.includes('\n') && resolve())));
      const grandchild = (JSON.parse(first) as { grandchild: number }).grandchild;
      const exited = new Promise((resolve) => proc.once('exit', resolve));
      assert.equal(proc.kill('SIGTERM'), true);
      await exited;
      assert.equal(proc.killed, true);
      const alive = () => {
        try {
          process.kill(grandchild, 0);
          return true;
        } catch {
          return false;
        }
      };
      for (let i = 0; i < 100 && alive(); i++) await new Promise((r) => setTimeout(r, 100));
      assert.equal(alive(), false, 'the job ended the grandchild');
    });

    test('a refused identity (another account expected) never connects: no output reaches the SDK, the exit and the reason are recorded', async () => {
      const log = emptySessionLog();
      const proc = sandboxSpawner({ config: config('someoneelse'), host: host(), workspaceRoot: workspace(), log, spawn: viaHarness })({
        command: 'ignored',
        args: ['-e', FAKE_CLAUDE, '--', '--mcp-config', JSON.stringify({ mcpServers: { 'test-detective': sandboxMcpServer(config('someoneelse'), workspace()) } }), '--strict-mcp-config', '--permission-mode=dontAsk'],
        cwd: workspace(),
        env: {},
        signal: new AbortController().signal,
      });
      const { code, stdout } = await collect(proc);
      assert.notEqual(code, 0);
      assert.equal(stdout, '');
      assert.match(log.failure ?? '', /runs as .*expected someoneelse/);
      assert.equal(log.identity, null);
    });
  });
});
