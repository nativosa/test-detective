// R4b Step 1D: second stage of the sandbox launcher. Runs AS THE EVALUATION ACCOUNT (started by
// launch-as.ps1) from the runtime copy's bin/ folder: from the runtime's Low-labelled node.exe (Low
// integrity) for the probe and Claude Code, from the host's node.exe (Medium) for teardown. It waits
// for the relay's job confirmation (exit 95 without it), announces its identity (with its token's
// integrity) on stderr, refuses to continue under any other account or integrity, and starts one
// allowlisted target with inherited stdio:
//   - "claude": <runtime>/claude/claude.exe, its arguments and environment from a sealed launch spec
//     on stdin (the line after the job confirmation), with Claude's state in the account's own Low
//     folders (see claudeEnvironment);
//   - "script": node <runtime>/bin/{probe,teardown}.mjs with the given arguments.
// The header (argv[2]) is base64 JSON from the trusted host: { target, env, expect: { account, integrity } }.
// Only Node built-ins; nothing from the repo is imported.
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readSync, rmdirSync, rmSync, unlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BIN = path.dirname(fileURLToPath(import.meta.url));
const RUNTIME = path.dirname(BIN);
const SCRIPTS = new Set(['probe.mjs', 'teardown.mjs']);
/** Configuration variables the host may pass on; never auth or provider switches. */
const ENV_ALLOWED = /^(CLAUDE_CODE_[A-Z0-9_]+|CLAUDE_AGENT_SDK_[A-Z0-9_]+|DEBUG_CLAUDE_AGENT_SDK|MCP_TIMEOUT|MCP_TOOL_TIMEOUT)$/;
const ENV_REFUSED = /^(ANTHROPIC_|CLAUDE_CODE_OAUTH|CLAUDE_CODE_USE_|AWS_|GOOGLE_|AZURE_|VERTEX_)/;
const IDENTITY_PREFIX = 'TD-SANDBOX-IDENTITY ';
/** The launch spec line: at most this many bytes (base64 and newline included), arguments and variables. */
const MAX_SPEC_BYTES = 1_000_000;
const MAX_SPEC_ARGS = 64;
const MAX_SPEC_ENV = 32;
/** What survives between sessions in Claude's config folder: the account's login only. */
const KEEP_STATE = new Set(['.credentials.json', '.claude.json']);

const SYSTEM32 = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');

/** The integrity level of a mandatory-label SID (S-1-16-<rid>). */
function levelOf(rid) {
  return rid < 0x1000 ? 'untrusted' : rid < 0x2000 ? 'low' : rid < 0x3000 ? 'medium' : rid < 0x4000 ? 'high' : 'system';
}

function identity() {
  let sid = null;
  let integrity = null;
  try {
    const out = execFileSync(path.join(SYSTEM32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
    sid = /"(S-1-[0-9-]+)"/.exec(out)?.[1] ?? null;
  } catch {
    sid = null;
  }
  try {
    // whoami inherits this process's token integrity exactly (a child never runs higher than its
    // parent, and whoami.exe carries no lower label), so its mandatory label is this process's.
    const out = execFileSync(path.join(SYSTEM32, 'whoami.exe'), ['/groups', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
    const labels = [...out.matchAll(/"S-1-16-(\d+)"/g)].map((m) => Number(m[1]));
    integrity = labels.length === 1 ? levelOf(labels[0]) : null;
  } catch {
    integrity = null;
  }
  return { username: os.userInfo().username, domain: process.env.USERDOMAIN ?? null, home: os.homedir(), sid, integrity };
}

function fail(message, code = 90) {
  process.stderr.write(`stage2: ${message}\n`);
  process.exit(code);
}

/**
 * The launcher's relay (TdSandboxRelay.cs) writes this line on stdin only after this process is in its
 * kill-on-close job. Read byte by byte, so nothing after it is consumed: the target inherits the
 * rest of stdin untouched. Until then nothing is started (not even whoami), so no descendant can
 * exist outside the job. .NET Framework's Process.Start may write a UTF-8 BOM to the redirected stdin
 * first (when the console code page is UTF-8); it is consumed here, so the target never sees it.
 */
const JOB_CONFIRMATION = 'TD-JOB-ASSIGNED';
const BOM = [0xef, 0xbb, 0xbf];

function jobConfirmed() {
  const byte = Buffer.alloc(1);
  let line = '';
  let bom = 0;
  while (line.length <= JOB_CONFIRMATION.length) {
    let n;
    try {
      n = readSync(0, byte, 0, 1, null);
    } catch (error) {
      if (error?.code === 'EAGAIN') continue;
      return false;
    }
    if (n === 0) return false;
    if (line === '' && bom < BOM.length && byte[0] === BOM[bom]) {
      bom++;
      continue;
    }
    if (bom > 0 && bom < BOM.length) return false;
    if (byte[0] === 0x0a) return line === JOB_CONFIRMATION;
    line += String.fromCharCode(byte[0]);
  }
  return false;
}

/**
 * The Claude target's launch spec: the line after the job confirmation, read byte by byte so the
 * rest of stdin (the SDK's stream-json) reaches Claude Code untouched. One base64 line of
 * { schema: 1, count, sha256, args, env }, sha256 over JSON.stringify({ args, env }). Anything
 * missing, oversized, truncated, altered or malformed is refused before Claude Code starts.
 */
function readLaunchSpec() {
  const byte = Buffer.alloc(1);
  const chunks = [];
  let size = 0;
  for (;;) {
    let n;
    try {
      n = readSync(0, byte, 0, 1, null);
    } catch (error) {
      if (error?.code === 'EAGAIN') continue;
      return { problem: 'stdin is unreadable' };
    }
    if (n === 0) return { problem: 'no launch spec (stdin ended)' };
    if (byte[0] === 0x0a) break;
    if (++size > MAX_SPEC_BYTES) return { problem: 'the launch spec is too long' };
    chunks.push(byte[0]);
  }
  const line = Buffer.from(chunks).toString('latin1').replace(/\r$/, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(line)) return { problem: 'the launch spec is not one base64 line' };
  let spec;
  try {
    spec = JSON.parse(Buffer.from(line, 'base64').toString('utf8'));
  } catch {
    return { problem: 'the launch spec is not JSON' };
  }
  if (!spec || typeof spec !== 'object' || spec.schema !== 1) return { problem: 'the launch spec has an unknown schema' };
  const { args, env } = spec;
  if (!Array.isArray(args) || args.length > MAX_SPEC_ARGS || args.some((a) => typeof a !== 'string' || a.includes('\0'))) return { problem: 'the launch spec arguments are malformed' };
  if (spec.count !== args.length) return { problem: 'the launch spec is incomplete' };
  if (!env || typeof env !== 'object' || Array.isArray(env) || Object.keys(env).length > MAX_SPEC_ENV) return { problem: 'the launch spec environment is malformed' };
  for (const [name, value] of Object.entries(env)) {
    if (!ENV_ALLOWED.test(name) || ENV_REFUSED.test(name) || typeof value !== 'string' || value.includes('\0')) return { problem: `environment variable ${name} is not allowed` };
  }
  const digest = createHash('sha256').update(JSON.stringify({ args, env }), 'utf8').digest('hex');
  if (spec.sha256 !== digest) return { problem: 'the launch spec hash does not match' };
  return { args, env };
}

/** Removes `p` without following links: a link (symlink or junction) is unlinked, never entered. */
function removeEntry(p) {
  const info = lstatSync(p);
  if (info.isSymbolicLink()) {
    try {
      unlinkSync(p);
    } catch {
      rmdirSync(p);
    }
  } else {
    rmSync(p, { recursive: true, force: true });
  }
}

/** A plain folder (created if missing; never a link), or a refusal. */
function plainFolder(p) {
  mkdirSync(p, { recursive: true });
  const info = lstatSync(p);
  if (info.isSymbolicLink() || !info.isDirectory()) fail(`${path.basename(p)} is not a plain folder`);
  return p;
}

/**
 * Claude Code's writable state, in the account's own profile under AppData\LocalLow (labelled Low by
 * Windows, so writable at Low integrity; everything else in the profile is Medium and stays
 * unwritable): CLAUDE_CONFIG_DIR keeps only the login (KEEP_STATE) between sessions, so no
 * transcript, todo, plan, shell snapshot or cache of one evaluation reaches the next; TEMP is a
 * fresh folder per session, removed afterwards (and stale ones at the next start).
 */
function claudeEnvironment() {
  const base = plainFolder(path.join(os.homedir(), 'AppData', 'LocalLow', 'td-eval'));
  const config = plainFolder(path.join(base, 'claude'));
  const tmpRoot = plainFolder(path.join(base, 'tmp'));
  try {
    for (const name of readdirSync(config)) if (!KEEP_STATE.has(name)) removeEntry(path.join(config, name));
    for (const name of readdirSync(tmpRoot)) removeEntry(path.join(tmpRoot, name));
  } catch (error) {
    fail(`could not reset Claude's state from an earlier session (${error.code ?? error.message}); starting nothing`);
  }
  const temp = plainFolder(path.join(tmpRoot, randomBytes(8).toString('hex')));
  return { vars: { CLAUDE_CONFIG_DIR: config, TEMP: temp, TMP: temp }, temp };
}

function main() {
  if (!jobConfirmed()) fail('the launcher did not confirm the job object; starting nothing', 95);
  let header;
  try {
    header = JSON.parse(Buffer.from(process.argv[2] ?? '', 'base64').toString('utf8'));
  } catch {
    fail('the header is not base64 JSON');
  }
  const me = identity();
  process.stderr.write(`${IDENTITY_PREFIX}${JSON.stringify(me)}\n`);
  const expected = header?.expect?.account;
  if (typeof expected !== 'string' || me.username.toLowerCase() !== expected.toLowerCase()) fail('running under an unexpected account; refusing', 97);
  const integrity = header?.expect?.integrity;
  if ((integrity !== 'low' && integrity !== 'medium') || me.integrity !== integrity) fail(`running at ${me.integrity ?? 'an unknown'} integrity, expected ${integrity}; refusing`, 97);
  // The account's own environment must not carry credentials or provider switches: nothing may
  // authenticate the session except the account's separate login.
  const inherited = Object.keys(process.env).filter((name) => ENV_REFUSED.test(name) && process.env[name]);
  if (inherited.length > 0) fail(`the account's environment sets ${inherited.join(', ')}; refusing`);

  const env = { ...process.env, TD_SANDBOX_STAGE2: '1' };
  for (const [name, value] of Object.entries(header.env ?? {})) {
    if (!ENV_ALLOWED.test(name) || ENV_REFUSED.test(name) || typeof value !== 'string' || value.includes('\0')) fail(`environment variable ${name} is not allowed`);
    env[name] = value;
  }
  const target = header.target ?? {};
  const args = target.args ?? [];
  if (!Array.isArray(args) || args.some((a) => typeof a !== 'string' || a.includes('\0'))) fail('arguments must be strings');
  let command;
  let argv;
  let temp = null;
  if (target.kind === 'claude') {
    if (integrity !== 'low') fail('Claude Code runs only at Low integrity');
    if (args.length > 0) fail('Claude arguments come only from the launch spec');
    const spec = readLaunchSpec();
    if (spec.problem) fail(`invalid launch spec on stdin (${spec.problem}); starting nothing`);
    const state = claudeEnvironment();
    Object.assign(env, spec.env, state.vars);
    temp = state.temp;
    command = path.join(RUNTIME, 'claude', 'claude.exe');
    argv = spec.args;
  } else if (target.kind === 'script' && SCRIPTS.has(target.script)) {
    command = process.execPath;
    argv = [path.join(BIN, target.script), ...args];
  } else {
    fail('unknown target');
  }
  const child = spawn(command, argv, { stdio: 'inherit', env, cwd: process.cwd(), windowsHide: true });
  child.on('error', (error) => fail(`could not start the target: ${error.code ?? error.message}`, 92));
  child.on('exit', (code, signal) => {
    if (temp) {
      try {
        removeEntry(temp);
      } catch {
        // Removed at the next session's start (claudeEnvironment).
      }
    }
    process.exit(code ?? (signal ? 1 : 0));
  });
}

main();
