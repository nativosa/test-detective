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

export type LowLabelScan = { lines: number; lowItems: string[]; errors: number; complete: boolean };

/**
 * Every object under `root` (recursively, root included) with a Low or Untrusted label, from one
 * `icacls /T /C /Q` listing. icacls prints each object's path followed by its first ACE on the same
 * line, and further ACEs on indented lines; a label line is attributed to the object line before it.
 * `complete` is false when icacls failed, reported errors, timed out or found more than `maxItems`:
 * a partial scan never proves absence.
 */
export function scanLowLabels(root: string, options: { systemRoot?: string; timeoutMs?: number; maxItems?: number } = {}): Promise<LowLabelScan> {
  const systemRoot = options.systemRoot ?? process.env.SystemRoot ?? 'C:\\Windows';
  const maxItems = options.maxItems ?? 100;
  return new Promise((resolve) => {
    const child = spawn(icacls(systemRoot), [root, '/T', '/C', '/Q'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const result: LowLabelScan = { lines: 0, lowItems: [], errors: 0, complete: true };
    let current = '';
    let stderr = '';
    const timer = setTimeout(() => {
      result.complete = false;
      child.kill();
    }, options.timeoutMs ?? 15 * 60_000);
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    createInterface({ input: child.stdout.setEncoding('utf8') }).on('line', (line) => {
      result.lines++;
      if (line.trim() === '') return;
      // An object line starts at column 0; ACE lines are indented with spaces.
      if (!line.startsWith(' ')) current = line;
      const label = parseLabel(line);
      if (label === 'low' || label === 'untrusted') {
        // icacls doesn't delimit a path that contains spaces from its first ACE, so the object's whole line is kept (bounded).
        if (result.lowItems.length < maxItems) result.lowItems.push(current.slice(0, 300));
        else result.complete = false;
      }
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      // "Failed processing N files" counts objects it could not read; any failure means the scan is partial.
      const failed = /Failed processing (\d+) files/i.exec(stderr)?.[1];
      result.errors = failed ? Number(failed) : stderr.trim() ? 1 : 0;
      if (code !== 0 || result.errors > 0) result.complete = false;
      resolve(result);
    });
    child.on('error', () => {
      clearTimeout(timer);
      result.complete = false;
      resolve(result);
    });
  });
}
