import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

// R4b Low-integrity sandbox: Windows mandatory integrity labels, read and set through icacls (Node
// has no API for them). The evaluation account's probe and Claude Code run at Low integrity: Windows
// then refuses every write to an object whose label is higher (unlabelled files count as Medium), on
// top of the DACL. A Low-labelled object the account's DACL lets it write is therefore a write
// surface; `scanLowLabels` finds them under a folder (the repository's parent).

export type IntegrityLevel = 'untrusted' | 'low' | 'medium' | 'high' | 'system';

const icacls = (systemRoot: string) => path.win32.join(systemRoot, 'System32', 'icacls.exe');
const LABEL = /Mandatory Label\\(Untrusted|Low|Medium|High|System) Mandatory Level/i;

/** The explicit label in icacls output for one object, or null when it has none (implicitly Medium). */
export function parseLabel(icaclsOutput: string): IntegrityLevel | null {
  const m = LABEL.exec(icaclsOutput);
  return m ? (m[1]!.toLowerCase() as IntegrityLevel) : null;
}

/** The explicit integrity label of a file or folder, or null when it has none. Throws when icacls fails. */
export async function integrityLabel(target: string, systemRoot = process.env.SystemRoot ?? 'C:\\Windows'): Promise<IntegrityLevel | null> {
  const { stdout } = await promisify(execFile)(icacls(systemRoot), [target], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  return parseLabel(stdout);
}

/**
 * Labels a file (or a folder, `inherit` passing it on to new children) Low, No-Write-Up. The owner may
 * lower a label without privileges. Verified afterwards; throws if the label is not Low.
 */
export async function setLowLabel(target: string, options: { inherit?: boolean; systemRoot?: string } = {}): Promise<void> {
  const systemRoot = options.systemRoot ?? process.env.SystemRoot ?? 'C:\\Windows';
  await promisify(execFile)(icacls(systemRoot), [target, '/setintegritylevel', options.inherit ? '(OI)(CI)low' : 'low'], { windowsHide: true, timeout: 30_000 });
  const label = await integrityLabel(target, systemRoot);
  if (label !== 'low') throw new Error(`${target} is labelled ${label ?? 'Medium (implicitly)'} after setting Low.`);
}

/** A Windows integrity level from its mandatory-label SID (S-1-16-<rid>). */
export function levelOfSid(sid: string): IntegrityLevel | null {
  const rid = /^S-1-16-(\d+)$/.exec(sid)?.[1];
  if (rid === undefined) return null;
  const n = Number(rid);
  return n < 0x1000 ? 'untrusted' : n < 0x2000 ? 'low' : n < 0x3000 ? 'medium' : n < 0x4000 ? 'high' : 'system';
}

export type LowLabelScan = {
  /** Objects listed: the first pass plus the long-path re-listings. */
  objects: number;
  /** The listing line of each Low or Untrusted object (bounded). */
  lowItems: string[];
  /** Objects the first pass reported it could not process. */
  errors: number;
  /** Long-path subtrees listed again through `\\?\`, and how many of those listings verified completely. */
  retried: number;
  recovered: number;
  complete: boolean;
  /** Why the scan is incomplete, without paths. Empty exactly when `complete`. */
  problems: string[];
};

/** One `icacls` run: stdout line by line, stderr whole. `code` is null when it was killed or couldn't start. */
export type IcaclsRun = (args: string[], onLine: (line: string) => void, timeoutMs: number) => Promise<{ code: number | null; stderr: string; timedOut: boolean }>;

export type IcaclsError = { path: string; message: string };

const SUMMARY = /^Successfully processed (\d+) files; Failed processing (\d+) files$/;
const EXTENDED = '\\\\?\\';
/** Shorter paths never hit Win32's MAX_PATH (260) limits; 248 is the limit for a folder (260 less an 8.3 name). */
export const LONG_PATH = 248;
/** How Win32 reports a path over MAX_PATH: ERROR_PATH_NOT_FOUND (3) or ERROR_FILENAME_EXCED_RANGE (206). */
const LENGTH_ERRORS = /^(The system cannot find the path specified\.|The filename or extension is too long\.)$/;
const MAX_STDERR = 1024 * 1024;

/**
 * Parses an `icacls <root> /T /C /Q` listing as it streams. icacls prints one block per object,
 * separated by blank lines: the object's path followed by its first ACE, then one line per further
 * ACE (indented, except after paths longer than about 256 characters), then the summary line. A
 * label line belongs to its block's object. `finish` cross-checks the listing against icacls's own
 * summary and its per-object errors on stderr; any disagreement is a problem, never a pass.
 */
export function listingParser(root: string, maxItems: number) {
  const objectPrefix = (line: string) => line.startsWith(`${root} `) || line.startsWith(`${root}\\`);
  const state = { objects: 0, lowItems: [] as string[], overflow: false, malformed: 0, first: null as string | null, summary: null as { processed: number; failed: number } | null };
  let block: string | null = null;
  return {
    line(line: string): void {
      if (line.trim() === '') {
        block = null;
        return;
      }
      if (block === null) {
        const summary = SUMMARY.exec(line);
        if (summary) {
          if (state.summary) state.malformed++;
          state.summary = { processed: Number(summary[1]), failed: Number(summary[2]) };
          block = line;
          return;
        }
        // An object after the summary, or a block that doesn't start with a path under the root, is not a listing we understand.
        if (state.summary || !objectPrefix(line)) state.malformed++;
        state.objects++;
        state.first ??= line;
        block = line;
      }
      const label = parseLabel(line);
      if (label === 'low' || label === 'untrusted') {
        // icacls doesn't delimit a path that contains spaces from its first ACE, so the object's whole line is kept (bounded).
        if (state.lowItems.length < maxItems) state.lowItems.push(block.slice(0, 600));
        else state.overflow = true;
      }
    },
    finish(run: { code: number | null; stderr: string; timedOut: boolean }): { objects: number; lowItems: string[]; first: string | null; errors: IcaclsError[]; problems: string[] } {
      const problems: string[] = [];
      const errors: IcaclsError[] = [];
      let unparsed = 0;
      for (const line of run.stderr.split(/\r?\n/)) {
        if (line.trim() === '') continue;
        const at = line.lastIndexOf(': ');
        if (at <= 0) unparsed++;
        else errors.push({ path: line.slice(0, at), message: line.slice(at + 2).trim() });
      }
      if (run.timedOut) problems.push('icacls timed out');
      if (run.code !== 0) problems.push(`icacls exited ${run.code ?? 'abnormally'}`);
      if (unparsed > 0) problems.push(`${unparsed} unrecognized icacls error lines`);
      if (state.malformed > 0) problems.push(`${state.malformed} unrecognized listing blocks`);
      if (state.overflow) problems.push(`more than ${maxItems} Low-labelled objects`);
      if (!state.summary) problems.push('no icacls summary line');
      else {
        // The summary counts what icacls processed and failed; the listing and stderr must account for exactly those.
        if (state.summary.processed !== state.objects) problems.push(`icacls processed ${state.summary.processed} objects but listed ${state.objects}`);
        if (state.summary.failed !== errors.length + unparsed) problems.push(`icacls failed ${state.summary.failed} objects but reported ${errors.length + unparsed}`);
      }
      return { objects: state.objects, lowItems: state.lowItems, first: state.first, errors, problems };
    },
  };
}

/**
 * The first-pass failures worth listing again through `\\?\`: under `root`, at least LONG_PATH
 * characters and failed with a path-length error. A folder whose listing failed (`<folder>\*`) or
 * which couldn't be opened is retried as a whole subtree: icacls lists nothing below it and reports
 * only the folder, so its contents are otherwise a silent gap. Targets below another target are
 * covered by it. Every other failure is returned in `others` and keeps the scan incomplete.
 */
export function retryTargets(root: string, errors: IcaclsError[]): { targets: string[]; others: IcaclsError[] } {
  const others: IcaclsError[] = [];
  const found = new Set<string>();
  for (const error of errors) {
    const target = error.path.endsWith('\\*') ? error.path.slice(0, -2) : error.path;
    if (error.path.length >= LONG_PATH && LENGTH_ERRORS.test(error.message) && target.startsWith(`${root}\\`) && !target.includes('*') && !target.includes('?')) found.add(target);
    else others.push(error);
  }
  const sorted = [...found].sort();
  const targets = sorted.filter((t) => !sorted.some((a) => a !== t && t.startsWith(`${a}\\`)));
  return { targets, others };
}

/** The real icacls runner (the default of `scanLowLabels`). */
export const runIcacls = (systemRoot: string): IcaclsRun => (args, onLine, timeoutMs) =>
  new Promise((resolve) => {
    const child = spawn(icacls(systemRoot), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.stderr.setEncoding('utf8').on('data', (d: string) => {
      stderr += d;
      if (stderr.length > MAX_STDERR) child.kill();
    });
    createInterface({ input: child.stdout.setEncoding('utf8') }).on('line', onLine);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stderr: stderr.slice(0, MAX_STDERR), timedOut });
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: null, stderr: `${icacls(systemRoot)}: ${e.message}`, timedOut });
    });
  });

/**
 * Every object under `root` (recursively, root included) with a Low or Untrusted label. One fast
 * `icacls /T /C /Q` pass lists the tree; Win32's path-length limit makes icacls fail on objects
 * past MAX_PATH and skip everything below such a folder. Only those subtrees are then listed again
 * through `\\?\` (never the whole tree, so the cost stays bounded), and a re-listing
 * counts only when icacls reports no failure, its summary matches the listing and the first object
 * is the target itself. `complete` is false on any problem: an unexplained failure, a re-listing
 * that didn't verify, a mismatch, a timeout or more than `maxItems` Low objects. A partial scan never
 * proves absence.
 */
export async function scanLowLabels(root: string, options: { systemRoot?: string; timeoutMs?: number; retryTimeoutMs?: number; maxItems?: number; maxRetries?: number; run?: IcaclsRun } = {}): Promise<LowLabelScan> {
  const run = options.run ?? runIcacls(options.systemRoot ?? process.env.SystemRoot ?? 'C:\\Windows');
  const maxItems = options.maxItems ?? 100;
  const maxRetries = options.maxRetries ?? 200;
  const pass = listingParser(root, maxItems);
  const first = pass.finish(await run([root, '/T', '/C', '/Q'], (l) => pass.line(l), options.timeoutMs ?? 15 * 60_000));
  const { targets, others } = retryTargets(root, first.errors);
  const result: LowLabelScan = { objects: first.objects, lowItems: [...first.lowItems], errors: first.errors.length, retried: 0, recovered: 0, complete: true, problems: [...first.problems] };
  if (others.length > 0) {
    const kinds = [...new Set(others.map((e) => e.message))].slice(0, 5).join(' | ');
    result.problems.push(`${others.length} objects icacls could not read that are not long-path failures (${kinds})`);
  }
  if (targets.length > maxRetries) result.problems.push(`${targets.length - maxRetries} long-path subtrees over the limit of ${maxRetries} not listed again`);
  for (const target of targets.slice(0, maxRetries)) {
    const extended = `${EXTENDED}${target}`;
    const again = listingParser(extended, maxItems);
    const listed = again.finish(await run([extended, '/T', '/C', '/Q'], (l) => again.line(l), options.retryTimeoutMs ?? 5 * 60_000));
    result.retried++;
    result.objects += listed.objects;
    for (const item of listed.lowItems) {
      if (result.lowItems.length < maxItems) result.lowItems.push(item.slice(EXTENDED.length));
      else result.problems.push(`more than ${maxItems} Low-labelled objects`);
    }
    const problems = [...listed.problems];
    if (listed.errors.length > 0) problems.push(`${listed.errors.length} objects failed again`);
    if (listed.first === null || !(listed.first.startsWith(`${extended} `) || listed.first === extended)) problems.push('the re-listing did not start at the failed object');
    if (problems.length === 0) result.recovered++;
    else result.problems.push(`a long-path re-listing did not verify: ${problems.join('; ')}`);
  }
  result.problems = [...new Set(result.problems)];
  result.complete = result.problems.length === 0;
  return result;
}
