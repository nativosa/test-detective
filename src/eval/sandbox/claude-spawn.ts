import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { McpStdioServerConfig, SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { MCP_SERVER, TRACE_SUMMARY_FLAG } from '../../agent/config.ts';
import { runtimeDir } from './config.ts';
import type { SandboxConfig } from './config.ts';
import { ENV_ALLOWED, ENV_REFUSED, launchRestricted, RestrictedLaunchError } from './launcher.ts';
import type { LaunchHost, SandboxIdentity, SpawnFn } from './launcher.ts';

// R4b sandbox sessions: the SDK's `spawnClaudeCodeProcess` for an evaluation that runs Claude Code
// as the evaluation account at Low integrity. It reuses the validated launcher (launch-as.ps1, the
// job-object relay, stage2 and its identity handshake) and adds only what the SDK needs:
// - the CLI's arguments (about 3,500 characters: the output schema, settings, MCP config) exceed
//   what a logon launch accepts (MAX_LOGON_COMMAND_LINE), so they go over stdin as a sealed launch
//   spec, the line after the relay's job confirmation; stage2 validates it and starts the runtime's
//   claude.exe with it;
// - nothing the process prints reaches the SDK, and nothing the SDK writes reaches the process,
//   until stage2's identity (account, not the developer, Low integrity) is verified;
// - only the evaluation MCP server from the runtime, only allowlisted variables, never auth.

/** The largest launch spec line accepted (stage2 refuses anything longer), base64 and newline included. */
export const MAX_LAUNCH_SPEC_BYTES = 1_000_000;

/**
 * The sealed launch spec: one base64 line of { schema: 1, count, sha256, args, env }, sha256 over
 * JSON.stringify({ args, env }) (stage2 recomputes it). Refuses anything stage2 would refuse.
 */
export function claudeLaunchSpec(args: string[], env: Record<string, string>): string {
  if (args.length > 64 || args.some((a) => typeof a !== 'string' || a.includes('\0'))) throw new Error('Claude arguments must be at most 64 strings without NUL.');
  if (Object.keys(env).length > 32) throw new Error('At most 32 environment variables may be passed.');
  for (const [name, value] of Object.entries(env)) {
    if (!ENV_ALLOWED.test(name) || ENV_REFUSED.test(name) || value.includes('\0')) throw new Error(`Environment variable ${name} may not be passed to the evaluation account.`);
  }
  const body = { args, env };
  const sealed = { schema: 1, count: args.length, sha256: createHash('sha256').update(JSON.stringify(body), 'utf8').digest('hex'), ...body };
  const line = `${Buffer.from(JSON.stringify(sealed), 'utf8').toString('base64')}\n`;
  if (Buffer.byteLength(line) > MAX_LAUNCH_SPEC_BYTES) throw new Error(`The launch spec is ${Buffer.byteLength(line)} bytes; at most ${MAX_LAUNCH_SPEC_BYTES} are accepted.`);
  return line;
}

/** The evaluation MCP server inside the sandbox: the runtime's copy, run by the runtime's Low-labelled Node, rooted at the workspace. */
export function sandboxMcpServer(config: SandboxConfig, workspaceRoot: string): McpStdioServerConfig {
  const runtime = runtimeDir(config);
  return {
    type: 'stdio',
    command: path.win32.join(runtime, 'bin', 'node.exe'),
    args: [path.win32.join(runtime, 'app', 'src', 'mcp', 'main.ts'), TRACE_SUMMARY_FLAG],
    env: { TEST_DETECTIVE_REPO_ROOT: workspaceRoot },
  };
}

/**
 * The variables the session may pass on: the allowlisted ones only. An auth or provider variable in
 * the SDK's environment refuses the launch (the account authenticates with its own login only).
 */
export function sessionEnv(env: Record<string, string | undefined>): Record<string, string> {
  const refused = Object.keys(env).filter((name) => ENV_REFUSED.test(name) && env[name]);
  if (refused.length > 0) throw new Error(`Refusing a sandbox session with ${refused.join(', ')} set: the evaluation account authenticates only with its own login.`);
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) if (ENV_ALLOWED.test(name) && typeof value === 'string') out[name] = value;
  return out;
}

const sameServer = (a: unknown, b: McpStdioServerConfig) => {
  const s = a as Partial<McpStdioServerConfig> | null;
  return (
    !!s &&
    (s.type ?? 'stdio') === 'stdio' &&
    s.command === b.command &&
    JSON.stringify(s.args) === JSON.stringify(b.args) &&
    JSON.stringify(Object.entries(s.env ?? {}).sort()) === JSON.stringify(Object.entries(b.env ?? {}).sort())
  );
};

/**
 * What the SDK asks to start, checked before anything starts: the session's workspace as cwd,
 * exactly one MCP config naming only the sandbox server, strict MCP config and dontAsk. (The options
 * come from this repository's own code; these checks keep a change there from silently widening a
 * sandbox session.) Returns the arguments and variables for the launch spec.
 */
export function checkSpawnOptions(options: Pick<SpawnOptions, 'args' | 'cwd' | 'env'>, config: SandboxConfig, workspaceRoot: string): { args: string[]; env: Record<string, string> } {
  const norm = (p: string) => path.win32.resolve(p).toLowerCase();
  if (!options.cwd || norm(options.cwd) !== norm(workspaceRoot)) throw new Error(`The sandbox session must run in its workspace ${workspaceRoot}, not ${options.cwd ?? '(none)'}.`);
  const args = options.args;
  const configs = args.flatMap((a, i) => (a === '--mcp-config' ? [args[i + 1]] : a.startsWith('--mcp-config=') ? [a.slice('--mcp-config='.length)] : []));
  if (configs.length !== 1) throw new Error(`Expected exactly one --mcp-config, got ${configs.length}.`);
  let parsed: { mcpServers?: Record<string, unknown> };
  try {
    parsed = JSON.parse(configs[0] ?? '') as typeof parsed;
  } catch {
    throw new Error('The --mcp-config argument is not JSON.');
  }
  const servers = Object.keys(parsed.mcpServers ?? {});
  if (servers.length !== 1 || servers[0] !== MCP_SERVER || !sameServer(parsed.mcpServers![MCP_SERVER], sandboxMcpServer(config, workspaceRoot))) {
    throw new Error(`The sandbox session may start only the runtime's ${MCP_SERVER} MCP server rooted at its workspace.`);
  }
  if (!args.includes('--strict-mcp-config')) throw new Error('The sandbox session needs --strict-mcp-config.');
  if (!args.includes('--permission-mode=dontAsk') && !(args.includes('--permission-mode') && args[args.indexOf('--permission-mode') + 1] === 'dontAsk')) throw new Error('The sandbox session needs permission mode dontAsk.');
  return { args: [...args], env: sessionEnv(options.env) };
}

/** What a sandbox session observed, for the run's outcome. */
export type SandboxSessionLog = {
  launched: boolean;
  identity: SandboxIdentity | null;
  /** Why the launch was refused or the process stopped being trusted; null when nothing went wrong. */
  failure: string | null;
  exitCode: number | null;
  diagnostics: string[];
};

export const emptySessionLog = (): SandboxSessionLog => ({ launched: false, identity: null, failure: null, exitCode: null, diagnostics: [] });

/**
 * The SDK's process, run through the restricted launcher. stdin and stdout are connected only after
 * the identity handshake passed; a refused handshake ends the launcher (and with it the job and
 * everything in it) and the SDK sees the process exit without output. kill() kills the launcher,
 * which closes the job. `log` records what happened.
 */
class SandboxedClaude extends EventEmitter implements SpawnedProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  #killed = false;
  #exitCode: number | null = null;
  readonly #kill: () => boolean;

  constructor(kill: () => boolean) {
    super();
    this.#kill = kill;
  }
  get killed(): boolean {
    return this.#killed;
  }
  get exitCode(): number | null {
    return this.#exitCode;
  }
  kill(): boolean {
    this.#killed = true;
    return this.#kill();
  }
  exited(code: number) {
    this.#exitCode = code;
    this.emit('exit', code, null);
  }
  failed(error: Error) {
    // An 'error' with no listener would throw; the SDK listens, tests may not.
    if (this.listenerCount('error') > 0) this.emit('error', error);
  }
}

export type SandboxSpawnerOptions = {
  config: SandboxConfig;
  host: LaunchHost;
  /** The session cwd (the workspace root under <sandbox>\work). */
  workspaceRoot: string;
  log: SandboxSessionLog;
  spawn?: SpawnFn;
  handshakeTimeoutMs?: number;
};

export function sandboxSpawner(options: SandboxSpawnerOptions): (spawnOptions: SpawnOptions) => SpawnedProcess {
  const { config, host, workspaceRoot, log } = options;
  return (spawnOptions) => {
    if (log.launched) throw new Error('A sandbox session starts Claude Code once.');
    const { args, env } = checkSpawnOptions(spawnOptions, config, workspaceRoot);
    const spec = claudeLaunchSpec(args, env);
    const launched = launchRestricted(config, host, { target: { kind: 'claude', args: [] }, env: {}, expect: { account: config.account, integrity: 'low' } }, workspaceRoot, {
      spawn: options.spawn,
      handshakeTimeoutMs: options.handshakeTimeoutMs,
    });
    log.launched = true;
    const child = launched.child;
    const proc = new SandboxedClaude(() => child.kill());
    child.stdin.on('error', () => {});
    proc.stdin.on('error', () => {});
    // The spec is the host's own data; the relay forwards it after the job confirmation.
    child.stdin.write(spec);

    let settled = false;
    let connected = false;
    let stdoutEnded = false;
    let exitCode: number | null | undefined;
    // The exit is reported once: after the launcher exited, the handshake settled (so a refusal is
    // logged first) and, for a trusted process, its stdout was fully passed on.
    const finish = () => {
      if (exitCode === undefined || !settled || (connected && !stdoutEnded) || proc.exitCode !== null) return;
      log.exitCode = exitCode;
      log.diagnostics = launched.diagnostics();
      const late = launched.lateIdentityProblems();
      if (late.length > 0 && !log.failure) log.failure = `the process stopped being trusted: ${late.join('; ')}`;
      if (!connected) proc.stdout.end();
      proc.exited(exitCode ?? 1);
    };
    launched.identity.then(
      (identity) => {
        log.identity = identity;
        settled = true;
        connected = true;
        child.stdout.on('end', () => {
          stdoutEnded = true;
          finish();
        });
        child.stdout.pipe(proc.stdout);
        proc.stdin.pipe(child.stdin);
      },
      (error: unknown) => {
        settled = true;
        log.failure = error instanceof Error ? error.message : String(error);
        if (error instanceof RestrictedLaunchError) log.diagnostics = error.diagnostics;
        proc.failed(error instanceof Error ? error : new Error(String(error)));
        finish();
      },
    );
    child.once('exit', (code) => {
      exitCode = code;
      // Before the handshake settles, the identity promise decides (it rejects on an early exit).
      finish();
    });
    child.once('error', (error) => {
      log.failure ??= `the launcher could not start (${error.message})`;
      proc.failed(error);
    });
    spawnOptions.signal?.addEventListener('abort', () => proc.kill(), { once: true });
    return proc;
  };
}
