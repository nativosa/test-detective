import { execFile } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AuthFacts } from '../../agent/auth.ts';
import type { SandboxSessionLog } from './claude-spawn.ts';
import { readyFile, REPO_ROOT, runtimeDir, workDir } from './config.ts';
import type { SandboxConfig } from './config.ts';
import type { LaunchHost, SpawnFn } from './launcher.ts';
import { readPrivateJson } from './private-state.ts';
import { acquireSandboxLock, runTeardown } from './run-check.ts';
import { manifestSha256, verifyStagedRuntime } from './runtime.ts';
import type { TeardownReport } from './check.ts';

// R4b sandbox sessions, host side: the gate before any session, the per-run workspace grant, the
// teardown after it, and the outcome record. The no-inference initialization check that opens the
// gate (`check --claude-init`) lives in live.ts, which builds the session options (isolation.ts) and
// is the one eval module that loads the SDK; sandbox modules never reach ground truth or the SDK.

const exec = promisify(execFile);

/** What `check --claude-init` recorded; sandbox live sessions require it for the staged runtime. */
export type SandboxReady = {
  schema: 1;
  checkedAt: string;
  runtimeManifestSha256: string;
  claudeVersion: string | null;
  account: string;
  integrity: string;
  auth: AuthFacts;
  mcpServer: 'connected';
};

/**
 * The gate: live model sessions in the sandbox are refused until `check --claude-init` passed for
 * exactly the runtime staged now (so a restage closes the gate again). Returns the record.
 */
export async function assertSandboxReady(localAppData: string, runtimeManifest: string): Promise<SandboxReady> {
  const file = readyFile(localAppData);
  const loaded = await readPrivateJson(localAppData, file);
  const how = 'Run the non-model checks first: check --account (with its shadow inventories), then check --claude-init.';
  if ('missing' in loaded) throw new Error(`Sandbox sessions are gated until the real-account verification passed (no ${path.win32.basename(file)}). ${how} Nothing was started.`);
  if ('problem' in loaded) throw new Error(`The sandbox readiness record can't be used: ${loaded.problem}. Nothing was started.`);
  const ready = loaded.value as Partial<SandboxReady>;
  if (ready.schema !== 1 || ready.mcpServer !== 'connected' || ready.integrity !== 'low' || typeof ready.runtimeManifestSha256 !== 'string') throw new Error(`The sandbox readiness record is malformed. ${how} Nothing was started.`);
  if (ready.runtimeManifestSha256 !== runtimeManifest) throw new Error(`The sandbox readiness record is for another staged runtime (${ready.runtimeManifestSha256.slice(0, 8)}…, staged now ${runtimeManifest.slice(0, 8)}…). Run check --claude-init again. Nothing was started.`);
  return ready as SandboxReady;
}

/** Folders left in <sandbox>\work by an earlier session or check that did not clean up; a new session refuses to start next to them. */
export async function leftoverWorkspaces(workRoot: string): Promise<string[]> {
  return (await readdir(workRoot)).sort();
}

/** Lets the group read (never write) one per-run workspace container; the ACE goes with the folder. */
export async function grantWorkspace(container: string, config: SandboxConfig, host: LaunchHost): Promise<void> {
  const workRoot = workDir(config);
  if (path.win32.dirname(path.win32.resolve(container)).toLowerCase() !== workRoot.toLowerCase()) throw new Error(`${container} is not a workspace directly under ${workRoot}.`);
  await exec(path.win32.join(host.systemRoot, 'System32', 'icacls.exe'), [container, '/grant', `${host.computer}\\${config.group}:(OI)(CI)RX`], { windowsHide: true });
}

/**
 * Everything a sandbox session needs before it starts, checked in order; any problem throws before
 * a process starts: a staged runtime that matches the repo, the readiness record for it, no leftover
 * workspaces, and the sandbox lock (one session or check at a time). Returns the lock's release.
 */
export async function prepareSandboxSession(config: SandboxConfig, host: LaunchHost, seams: SessionSeams = {}, requireReady = true): Promise<{ release: () => Promise<void>; ready: SandboxReady | null; runtimeManifestSha256: string }> {
  const { trusted, problems } = await (seams.verifyRuntime ?? verifyStagedRuntime)(REPO_ROOT, runtimeDir(config));
  if (problems.length > 0) throw new Error(`The staged runtime does not match the repo: ${problems.slice(0, 5).join('; ')}. Nothing was started.`);
  const runtimeManifestSha256 = manifestSha256(trusted);
  const ready = requireReady ? await (seams.ready ?? assertSandboxReady)(host.localAppData, runtimeManifestSha256) : null;
  const release = await acquireSandboxLock(host.localAppData);
  try {
    const left = await leftoverWorkspaces(seams.workRoot ?? workDir(config));
    if (left.length > 0) throw new Error(`${seams.workRoot ?? workDir(config)} still holds ${left.join(', ')} from an earlier session; remove them first. Nothing was started.`);
  } catch (error) {
    await release();
    throw error;
  }
  return { release, ready, runtimeManifestSha256 };
}

export type SessionSeams = {
  verifyRuntime?: typeof verifyStagedRuntime;
  ready?: typeof assertSandboxReady;
  workRoot?: string;
  grant?: (container: string) => Promise<void>;
  teardown?: (cwd: string) => Promise<{ report: TeardownReport | null; problem: string | null; diagnostics: string[] }>;
  spawn?: SpawnFn;
};

/** The sandbox part of a run's outcome (runs.ts RunOutcome.sandbox). */
export type SandboxOutcome = {
  used: true;
  runtimeManifestSha256: string;
  account: string;
  identity: { username: string; integrity: string | null } | null;
  launched: boolean;
  exitCode: number | null;
  /** A launch, identity or trust failure: infrastructure, never a finding about the investigation. */
  failure: string | null;
  teardown: { remaining: number; killed: number } | null;
  teardownProblem: string | null;
  diagnostics: string[];
};

export function sandboxOutcome(config: SandboxConfig, runtimeManifestSha256: string, log: SandboxSessionLog, teardown: { report: TeardownReport | null; problem: string | null } | null): SandboxOutcome {
  return {
    used: true,
    runtimeManifestSha256,
    account: config.account,
    identity: log.identity ? { username: log.identity.username, integrity: log.identity.integrity } : null,
    launched: log.launched,
    exitCode: log.exitCode,
    failure: log.failure,
    teardown: teardown?.report ? { remaining: teardown.report.remaining, killed: teardown.report.killed } : null,
    teardownProblem: teardown ? teardown.problem : 'teardown not attempted',
    diagnostics: log.diagnostics,
  };
}

/** The teardown after a session: its result, or the launch error as a problem (never thrown). */
export async function teardownAfter(config: SandboxConfig, host: LaunchHost, cwd: string, seams: SessionSeams = {}): Promise<{ report: TeardownReport | null; problem: string | null; diagnostics: string[] }> {
  try {
    return await (seams.teardown ?? ((c: string) => runTeardown(config, host, c, { spawn: seams.spawn })))(cwd);
  } catch (error) {
    return { report: null, problem: `teardown could not run: ${error instanceof Error ? error.message : String(error)}`, diagnostics: [] };
  }
}
