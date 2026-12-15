import { spawn as nodeSpawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { credentialFile, LAUNCHER_SCRIPT, NAME_PATTERN, runtimeDir } from './config.ts';
import type { SandboxConfig } from './config.ts';

// R4b Step 1D: the host side of the restricted process launcher. It builds a validated request for
// scripts/eval-sandbox/launch-as.ps1, which starts runtime/bin/stage2.mjs as the evaluation account
// (CreateProcessWithLogonW) inside a kill-on-close job object. The password never passes through
// here: launch-as.ps1 loads the DPAPI-protected credential itself. stage2 reports its identity on
// stderr before starting anything, and the launch is rejected (and killed) unless that identity is
// the evaluation account, not the developer, at the integrity the target requires. The account check
// (run-check.ts) and sandbox sessions (claude-spawn.ts) launch through it.

export const IDENTITY_PREFIX = 'TD-SANDBOX-IDENTITY ';
export const RUNTIME_SCRIPTS = ['probe.mjs', 'teardown.mjs'] as const;
export const ENV_ALLOWED = /^(CLAUDE_CODE_[A-Z0-9_]+|CLAUDE_AGENT_SDK_[A-Z0-9_]+|DEBUG_CLAUDE_AGENT_SDK|MCP_TIMEOUT|MCP_TOOL_TIMEOUT)$/;
export const ENV_REFUSED = /^(ANTHROPIC_|CLAUDE_CODE_OAUTH|CLAUDE_CODE_USE_|AWS_|GOOGLE_|AZURE_|VERTEX_)/;
const MAX_HEADER = 24_000;

/** Facts about the host the launch depends on (from the environment in production, fixed in tests). */
export type LaunchHost = {
  computer: string;
  localAppData: string;
  programFiles: string;
  systemRoot: string;
  developer: { username: string; home: string; sid: string | null };
};

/** A Claude target takes no arguments here: they arrive over stdin as a sealed launch spec (claude-spawn.ts). */
export type Stage2Target = { kind: 'claude'; args: [] } | { kind: 'script'; script: (typeof RUNTIME_SCRIPTS)[number]; args: string[] };
/**
 * `expect.integrity`: the token integrity stage2 must report. The probe and Claude Code run at Low
 * (stage2 starts from the runtime's Low-labelled node.exe); only teardown runs at Medium, because at
 * Low Windows hides other processes' owners from it and it could not count leftovers.
 */
export type Stage2Header = { target: Stage2Target; env: Record<string, string>; expect: { account: string; integrity: 'low' | 'medium' } };

/** The integrity a target must run at: Medium for teardown only. */
export const requiredIntegrity = (target: Stage2Target): 'low' | 'medium' => (target.kind === 'script' && target.script === 'teardown.mjs' ? 'medium' : 'low');

export type LaunchRequest = { account: string; node: string; credentialFile: string; runtime: string; cwd: string; header: string };
export type LaunchCommand = { command: string; args: string[]; env: Record<string, string>; request: LaunchRequest };

export function hostFromEnv(env: NodeJS.ProcessEnv, developer: LaunchHost['developer']): LaunchHost {
  const need = (name: string) => {
    const value = env[name];
    if (!value) throw new Error(`${name} is not set.`);
    return value;
  };
  return { computer: need('COMPUTERNAME'), localAppData: need('LOCALAPPDATA'), programFiles: need('ProgramFiles'), systemRoot: need('SystemRoot'), developer };
}

const isInsideWin = (parent: string, child: string) => {
  const rel = path.win32.relative(path.win32.resolve(parent), path.win32.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.win32.isAbsolute(rel));
};

/** Refuses anything stage2 would refuse, before a process starts; returns the header as base64. */
export function encodeHeader(header: Stage2Header): string {
  const { target } = header;
  if (target.kind !== 'claude' && !(target.kind === 'script' && (RUNTIME_SCRIPTS as readonly string[]).includes(target.script))) throw new Error('Unknown stage2 target.');
  if (target.kind === 'claude' && target.args.length > 0) throw new Error('Claude arguments go over stdin (the launch spec), never on the command line.');
  if (!target.args.every((a) => typeof a === 'string' && !a.includes('\0'))) throw new Error('Target arguments must be strings without NUL.');
  if (header.expect.integrity !== requiredIntegrity(target)) throw new Error(`The ${target.kind === 'script' ? target.script : 'claude'} target runs at ${requiredIntegrity(target)} integrity, not ${header.expect.integrity}.`);
  for (const [name, value] of Object.entries(header.env)) {
    if (!ENV_ALLOWED.test(name) || ENV_REFUSED.test(name)) throw new Error(`Environment variable ${name} may not be passed to the evaluation account.`);
    if (value.includes('\0')) throw new Error(`Environment variable ${name} contains NUL.`);
  }
  const encoded = Buffer.from(JSON.stringify(header), 'utf8').toString('base64');
  if (encoded.length > MAX_HEADER) throw new Error('The stage2 header is too long.');
  return encoded;
}

/**
 * CreateProcessWithLogonW takes at most 1024 characters of command line ("The parameter is
 * incorrect" otherwise, as the second real account check showed for an 8,859-character probe launch).
 * One character is kept for the terminator; anything longer is refused before a process starts.
 */
export const MAX_LOGON_COMMAND_LINE = 1023;

/** The command line launch-as.ps1's ProcessStartInfo hands to CreateProcessWithLogonW: "<node>" "<stage2>" <header>. */
export function effectiveCommandLine(request: LaunchRequest): string {
  return `"${request.node}" "${path.win32.join(request.runtime, 'bin', 'stage2.mjs')}" ${request.header}`;
}

/**
 * The exact process the host starts: Windows PowerShell running launch-as.ps1, with a minimal
 * environment (no credentials, no inherited Claude or API variables) plus TD_LAUNCH_REQUEST.
 * Refuses a request whose effective command line would exceed MAX_LOGON_COMMAND_LINE: large inputs
 * (the probe plan) go over stdin instead.
 */
export function buildLaunch(config: SandboxConfig, host: LaunchHost, header: Stage2Header, cwd: string): LaunchCommand {
  if (!NAME_PATTERN.test(config.account)) throw new Error(`Invalid account name ${config.account}.`);
  if (config.account.toLowerCase() === host.developer.username.toLowerCase()) throw new Error('The evaluation account cannot be the developer account.');
  if (header.expect.account !== config.account) throw new Error('The header must expect the configured account.');
  if (!path.win32.isAbsolute(cwd) || !isInsideWin(config.root, cwd)) throw new Error(`The working directory must be inside ${config.root}.`);
  const request: LaunchRequest = {
    account: config.account,
    // Low: the runtime's Low-labelled copy (its descendants inherit Low); Medium: the host's own installation.
    node: header.expect.integrity === 'low' ? path.win32.join(runtimeDir(config), 'bin', 'node.exe') : path.win32.join(host.programFiles, 'nodejs', 'node.exe'),
    credentialFile: credentialFile(host.localAppData),
    runtime: runtimeDir(config),
    cwd: path.win32.resolve(cwd),
    header: encodeHeader(header),
  };
  const length = effectiveCommandLine(request).length;
  if (length > MAX_LOGON_COMMAND_LINE) throw new Error(`The evaluation process's command line would be ${length} characters; CreateProcessWithLogonW takes at most ${MAX_LOGON_COMMAND_LINE}. Send large inputs over stdin.`);
  const powershell = path.win32.join(host.systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const keep: Record<string, string> = {
    SystemRoot: host.systemRoot,
    windir: host.systemRoot,
    ProgramFiles: host.programFiles,
    LOCALAPPDATA: host.localAppData,
    COMPUTERNAME: host.computer,
    USERNAME: host.developer.username,
    USERPROFILE: host.developer.home,
    TEMP: path.win32.join(host.localAppData, 'Temp'),
    TMP: path.win32.join(host.localAppData, 'Temp'),
    PATH: [path.win32.join(host.systemRoot, 'System32'), path.win32.join(host.systemRoot, 'System32', 'WindowsPowerShell', 'v1.0')].join(';'),
  };
  return {
    command: powershell,
    args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', LAUNCHER_SCRIPT],
    env: { ...keep, TD_LAUNCH_REQUEST: JSON.stringify(request) },
    request,
  };
}

/** `integrity`: the level of stage2's token, from whoami (its child inherits it exactly); null when unknown. */
export type SandboxIdentity = { username: string; domain: string | null; home: string; sid: string | null; integrity: string | null };

export function parseIdentityLine(line: string): SandboxIdentity | null {
  if (!line.startsWith(IDENTITY_PREFIX)) return null;
  try {
    const value = JSON.parse(line.slice(IDENTITY_PREFIX.length)) as Partial<SandboxIdentity>;
    if (typeof value.username !== 'string' || typeof value.home !== 'string') return null;
    return {
      username: value.username,
      domain: typeof value.domain === 'string' ? value.domain : null,
      home: value.home,
      sid: typeof value.sid === 'string' ? value.sid : null,
      integrity: typeof value.integrity === 'string' ? value.integrity : null,
    };
  } catch {
    return null;
  }
}

/**
 * Problems with a reported identity; empty means it is the evaluation account, nothing of the
 * developer's, and (when `integrity` is given) at exactly that token integrity level.
 */
export function identityProblems(identity: SandboxIdentity, config: SandboxConfig, host: LaunchHost, integrity?: 'low' | 'medium'): string[] {
  const problems: string[] = [];
  if (integrity !== undefined && identity.integrity !== integrity) problems.push(`runs at ${identity.integrity ?? 'an unknown'} integrity, expected ${integrity}`);
  const same = (a: string | null, b: string | null) => a !== null && b !== null && a.toLowerCase() === b.toLowerCase();
  if (!same(identity.username, config.account)) problems.push(`runs as ${identity.username}, expected ${config.account}`);
  if (same(identity.username, host.developer.username)) problems.push('runs as the developer');
  if (identity.domain !== null && !same(identity.domain, host.computer)) problems.push(`account domain ${identity.domain} is not this computer`);
  if (same(identity.sid, host.developer.sid)) problems.push('has the developer SID');
  if (identity.sid === null) problems.push('reported no SID');
  if (same(path.win32.resolve(identity.home), path.win32.resolve(host.developer.home))) problems.push('uses the developer profile');
  return problems;
}

/**
 * A refused launch. `identity` is true when stage2 reported a wrong identity (a BLOCKER), false for a
 * start failure or timeout. `diagnostics` holds the launcher's and the child's stderr (sanitized,
 * bounded) so a report can say why.
 */
export class RestrictedLaunchError extends Error {
  readonly identity: boolean;
  readonly diagnostics: string[];
  constructor(message: string, identity: boolean, diagnostics: string[] = []) {
    super(`Restricted launch refused: ${message}`);
    this.identity = identity;
    this.diagnostics = diagnostics;
  }
}

/** Bounds of the stderr kept for a report: lines and characters per line. */
export const DIAGNOSTIC_LIMITS = { lines: 40, lineLength: 300 } as const;

/**
 * One stderr line made safe for a report: control characters removed, anything that looks like a
 * secret value redacted (key=value pairs named like passwords, tokens or keys, Anthropic keys,
 * bearer tokens, long base64 or hex runs such as the stage2 header), and the length bounded. The
 * launcher never writes the password; this is defense in depth for whatever a child prints.
 */
export function sanitizeDiagnostic(line: string): string {
  let s = line.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').replace(/\t/g, ' ');
  s = s.replace(/\b(password|passwd|pwd|secret|token|api[_-]?key|authorization|credential)(\s*[:=]\s*)("[^"]*"|'[^']*'|\S+)/gi, '$1$2[redacted]');
  s = s.replace(/\bsk-ant-[A-Za-z0-9_-]+/g, '[redacted]').replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]');
  s = s.replace(/[A-Za-z0-9+/=_-]{40,}/g, '[redacted]');
  return s.length > DIAGNOSTIC_LIMITS.lineLength ? `${s.slice(0, DIAGNOSTIC_LIMITS.lineLength)}…` : s;
}

/** Collects sanitized stderr lines up to the limit and says how many were dropped. */
function diagnosticBuffer() {
  const lines: string[] = [];
  let dropped = 0;
  return {
    add(line: string) {
      if (line.trim() === '') return;
      if (lines.length < DIAGNOSTIC_LIMITS.lines) lines.push(sanitizeDiagnostic(line));
      else dropped++;
    },
    snapshot: () => (dropped > 0 ? [...lines, `(${dropped} more stderr lines not kept)`] : [...lines]),
  };
}

/** launch-as.ps1's own exit codes (its stderr lines start with "launch-as:"). */
const LAUNCHER_EXITS: Record<number, string> = {
  90: 'the launch request was refused by launch-as.ps1',
  91: 'the stored credential is missing, unreadable or for another account',
  92: 'the evaluation process could not be started (Process.Start / CreateProcessWithLogonW)',
  96: 'the evaluation process could not be contained in a job object and was killed',
};
/** stage2.mjs's own exit codes (its stderr lines start with "stage2:"). */
const STAGE2_EXITS: Record<number, string> = {
  90: 'stage2 refused the header, an environment variable or the target',
  92: 'stage2 could not start its target',
  95: 'stage2 got no job confirmation from the relay',
  97: 'stage2 runs under an unexpected account',
};
/** Windows error codes launch-as.ps1 reports for a failed start, by what they point at. */
const WIN32_CAUSES: [number[], string][] = [
  [[1058, 1062, 1068, 1079, 1722, 1753], 'the Secondary Logon service is unavailable'],
  [[1326, 1327, 1328, 1329, 1330, 1331, 1385, 1907, 1909], 'the account could not log on (credentials, restrictions or logon right)'],
  [[500, 1500], 'the account profile could not be loaded'],
  [[267], 'the working directory is not usable by the account'],
  [[5], 'access denied while starting the process'],
];

/**
 * What an exit before the handshake means, from the exit code and who said what on stderr: the
 * launcher (launch-as.ps1, with the Windows error code when it has one), stage2, or the restricted
 * process itself (for example Node failing to start, exit code 1, with its own error on stderr).
 */
export function explainLaunchExit(code: number | null, diagnostics: string[]): string {
  const launcherLine = diagnostics.find((l) => l.startsWith('launch-as:') && !l.startsWith('launch-as: the evaluation process exited with code'));
  const stage2Line = diagnostics.find((l) => l.startsWith('stage2:'));
  const relayLine = diagnostics.find((l) => l.startsWith('relay:'));
  const childExit = /^launch-as: the evaluation process exited with code (-?\d+)/.exec(diagnostics.find((l) => l.startsWith('launch-as: the evaluation process exited')) ?? '');
  if (code === 96 && relayLine) return `relay: ${relayLine.slice('relay: '.length)}`;
  if (code !== null && launcherLine && LAUNCHER_EXITS[code]) {
    const win32 = /\(Win32 error (\d+)\)/.exec(launcherLine)?.[1];
    const cause = win32 ? WIN32_CAUSES.find(([codes]) => codes.includes(Number(win32)))?.[1] : undefined;
    return `launcher: ${LAUNCHER_EXITS[code]}${win32 ? `; Win32 error ${win32}${cause ? ` (${cause})` : ''}` : ''}`;
  }
  if (code !== null && stage2Line && STAGE2_EXITS[code]) return `stage2: ${STAGE2_EXITS[code]}`;
  if (childExit || code !== null) return `the restricted process (stage2 under the evaluation account) exited with code ${childExit?.[1] ?? code} before announcing its identity${diagnostics.some((l) => !l.startsWith('launch-as:')) ? '; see its stderr' : '; it wrote nothing to stderr'}`;
  return 'the launcher ended without an exit code';
}

export type SpawnFn =(command: string, args: string[], options: { env: Record<string, string>; stdio: ['pipe', 'pipe', 'pipe']; windowsHide: boolean }) => ChildProcessWithoutNullStreams;

export type RestrictedProcess = {
  child: ChildProcessWithoutNullStreams;
  /** Resolves with the verified identity; rejects (after killing the launcher) on a mismatch, a missing handshake or an early exit. */
  identity: Promise<SandboxIdentity>;
  /** The sanitized, bounded stderr so far (launcher, relay and child), identity lines excluded. */
  diagnostics: () => string[];
  /** Identity problems seen after the handshake (a second, different identity line); empty when none. */
  lateIdentityProblems: () => string[];
};

/** How long an exited launcher's stderr may still be read before the exit counts as "no handshake". */
export const EXIT_DRAIN_MS = 2_000;

/**
 * Starts the launcher. The caller must await `identity` before trusting anything the process sends;
 * on any problem the launcher is killed, which closes its job object and ends the whole tree.
 * Every stderr line except the identity goes to `diagnostics()` (and to `onStderr`). An exit is
 * judged only after stderr was drained (closed, or EXIT_DRAIN_MS passed), so an identity written just
 * before the exit is still seen; a malformed identity line, a wrong identity or a second identity that
 * differs fails closed.
 */
export function launchRestricted(
  config: SandboxConfig,
  host: LaunchHost,
  header: Stage2Header,
  cwd: string,
  options: { spawn?: SpawnFn; handshakeTimeoutMs?: number; exitDrainMs?: number; onStderr?: (line: string) => void } = {},
): RestrictedProcess {
  const launch = buildLaunch(config, host, header, cwd);
  const spawn = options.spawn ?? (nodeSpawn as unknown as SpawnFn);
  const child = spawn(launch.command, launch.args, { env: launch.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const diagnostics = diagnosticBuffer();
  const late: string[] = [];
  let accepted: SandboxIdentity | null = null;
  const identity = new Promise<SandboxIdentity>((resolve, reject) => {
    let settled = false;
    let exitCode: number | null | undefined;
    let stderrClosed = false;
    let drainTimer: NodeJS.Timeout | undefined;
    const fail = (message: string, wrongIdentity = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(drainTimer);
      child.kill();
      reject(new RestrictedLaunchError(message, wrongIdentity, diagnostics.snapshot()));
    };
    const judgeExit = () => {
      if (settled || exitCode === undefined) return;
      fail(`launcher exited (${exitCode}) before the handshake: ${explainLaunchExit(exitCode, diagnostics.snapshot())}`);
    };
    const timer = setTimeout(() => fail('no identity handshake in time'), options.handshakeTimeoutMs ?? 30_000);
    child.once('error', (error) => fail(`launcher could not start (${error.message})`));
    child.once('exit', (code) => {
      exitCode = code;
      if (stderrClosed) judgeExit();
      else drainTimer = setTimeout(judgeExit, options.exitDrainMs ?? EXIT_DRAIN_MS);
    });
    const lines = createInterface({ input: child.stderr });
    lines.on('close', () => {
      stderrClosed = true;
      if (exitCode !== undefined) judgeExit();
    });
    lines.on('line', (line) => {
      if (line.startsWith(IDENTITY_PREFIX)) {
        const reported = parseIdentityLine(line);
        if (settled) {
          // After the handshake: a second identity must say the same, or the process is not trusted.
          if (!reported || !accepted || reported.username !== accepted.username || reported.sid !== accepted.sid || reported.integrity !== accepted.integrity || identityProblems(reported, config, host, header.expect.integrity).length > 0) {
            late.push(reported ? `a second, different identity was reported (${reported.username})` : 'a malformed second identity line was reported');
            child.kill();
          }
          return;
        }
        if (!reported) return fail('malformed identity handshake');
        const problems = identityProblems(reported, config, host, header.expect.integrity);
        if (problems.length > 0) return fail(problems.join('; '), true);
        settled = true;
        accepted = reported;
        clearTimeout(timer);
        clearTimeout(drainTimer);
        resolve(reported);
        return;
      }
      diagnostics.add(line);
      options.onStderr?.(line);
    });
  });
  return { child, identity, diagnostics: diagnostics.snapshot, lateIdentityProblems: () => [...late] };
}
