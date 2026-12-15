// R4b Step 1D: ends every leftover process of the evaluation account. Runs AS THAT ACCOUNT (through
// stage2.mjs), so Windows itself limits it to the account's own processes. It also refuses to run
// under any other account than --account, or (when ending processes) under a token that contains
// Administrators, or outside stage2.mjs, so it can never end the developer's processes.
//   teardown.mjs --account <name>                 end the account's processes (not itself or its own helpers)
//   teardown.mjs --account <name> --plan          only list what it would end
//   ... --plan --from-stdin                        read a process listing (LIST_SCRIPT's JSON) from stdin (tests)
// Prints one JSON line. Only Node built-ins.
//
// Its own helpers never count as leftovers, but only when that is demonstrable from ONE listing that
// gives every process's PID, parent PID, creation time, image and owner (Win32_Process): this process
// and its stage2 parent; the listing helper itself, by its exact PID; children of this process or of
// that helper created after their parent (helpers spawned with windowsHide bring their own
// conhost.exe); and the conhost.exe of stage2's console, created after stage2. An image name alone
// never excludes anything, so a leftover tasklist.exe or conhost.exe of the account is still counted.
// A listing that fails or can't be parsed makes the result unverified (no "remaining" count), never 0.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SYSTEM32 = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
const POWERSHELL = path.join(SYSTEM32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');

/** Every process with its parent, creation time (UTC), image and owner ("" when Windows doesn't say), as one JSON array. */
export const LIST_SCRIPT = String.raw`$rows = foreach ($p in Get-CimInstance Win32_Process) {
  $o = Invoke-CimMethod -InputObject $p -MethodName GetOwner -ErrorAction SilentlyContinue
  [pscustomobject]@{ pid = [int]$p.ProcessId; ppid = [int]$p.ParentProcessId; created = $(if ($p.CreationDate) { $p.CreationDate.ToUniversalTime().ToString('o') } else { '' }); name = [string]$p.Name; owner = $(if ($o -and $o.ReturnValue -eq 0) { "$($o.Domain)\$($o.User)" } else { '' }) }
}
ConvertTo-Json -InputObject @($rows) -Compress`;

/** The listing's rows, or null when it is not exactly an array of well-formed rows (fail closed). */
export function parseListing(text) {
  let value;
  try {
    value = JSON.parse(String(text).replace(/^\uFEFF/, '').trim());
  } catch {
    return null;
  }
  if (!Array.isArray(value) || value.length === 0) return null;
  const rows = [];
  for (const r of value) {
    if (!r || typeof r !== 'object') return null;
    const { pid, ppid, created, name, owner } = r;
    if (!Number.isInteger(pid) || pid < 0 || !Number.isInteger(ppid) || ppid < 0 || typeof name !== 'string' || typeof owner !== 'string' || typeof created !== 'string') return null;
    const time = created === '' ? null : Date.parse(created);
    if (time !== null && Number.isNaN(time)) return null;
    rows.push({ pid, ppid, created: time, name, owner });
  }
  return rows;
}

/**
 * PIDs of this teardown's own processes, demonstrable from the listing (see the header): self and
 * parent; the listing helper, by its PID, when its parent is self; children of self or of that
 * helper created after their parent; conhost.exe children of the parent created after it.
 */
export function selfOwned(rows, { self, parent, helper }) {
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const owned = new Set([self, parent]);
  const helpers = new Set();
  if (helper !== null && helper !== undefined && byPid.get(helper)?.ppid === self) helpers.add(helper);
  for (const h of helpers) owned.add(h);
  const after = (child, parentPid) => {
    const p = byPid.get(parentPid);
    return p !== undefined && p.created !== null && child.created !== null && child.created >= p.created;
  };
  for (const r of rows) {
    if ((r.ppid === self || helpers.has(r.ppid)) && after(r, r.ppid)) owned.add(r.pid);
    else if (r.name.toLowerCase() === 'conhost.exe' && r.ppid === parent && after(r, parent)) owned.add(r.pid);
  }
  return owned;
}

/** Exactly the account's processes (by full owner name), minus this teardown's own. */
export function selectTargets(rows, user, owned) {
  const want = user.toLowerCase();
  return rows.filter((r) => r.pid > 0 && r.owner.toLowerCase() === want && !owned.has(r.pid)).map((r) => r.pid);
}

/**
 * Whether the listing can see owners at all: its row for this very process must name this account.
 * At Low integrity Windows returns a filtered listing without owners (R4b), where selectTargets would
 * find nothing and a leftover-free count would be a lie; such a listing proves nothing.
 */
export function ownersVisible(rows, self, user) {
  return rows.some((r) => r.pid === self && r.owner.toLowerCase() === user.toLowerCase());
}

/** One listing taken by one helper; its PID is known exactly because this process started it. */
export function listProcesses() {
  const r = spawnSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', LIST_SCRIPT], { encoding: 'utf8', windowsHide: true, timeout: 120_000, maxBuffer: 32 * 1024 * 1024 });
  if (r.error || r.status !== 0) return { rows: null, helper: r.pid ?? null };
  return { rows: parseListing(r.stdout), helper: r.pid ?? null };
}

function main() {
  const argv = process.argv.slice(2);
  const at = argv.indexOf('--account');
  const account = at >= 0 ? argv[at + 1] : undefined;
  const own = os.userInfo().username;
  const out = (o, code) => {
    process.stdout.write(`${JSON.stringify(o)}\n`);
    process.exit(code);
  };
  if (!account || !/^[A-Za-z][A-Za-z0-9-]{1,19}$/.test(account)) out({ refused: 'account' }, 90);
  if (own.toLowerCase() !== account.toLowerCase()) out({ refused: 'identity' }, 97);
  const user = `${process.env.USERDOMAIN ?? os.hostname()}\\${own}`;
  const ids = { self: process.pid, parent: process.ppid };
  const fromStdin = argv.includes('--from-stdin');
  const first = fromStdin ? { rows: parseListing(readFileSync(0, 'utf8')), helper: null } : listProcesses();
  if (!first.rows) out({ user, unverified: 'the process listing failed or is malformed; ownership cannot be established' }, 99);
  if (!fromStdin && !ownersVisible(first.rows, process.pid, user)) out({ user, unverified: 'the process listing shows no owner for this process (Low integrity?); ownership cannot be established' }, 99);
  const targets = selectTargets(first.rows, user, selfOwned(first.rows, { ...ids, helper: first.helper }));
  if (argv.includes('--plan')) out({ user, plan: targets }, 0);
  // Ending processes is only for a child of stage2.mjs, which sets this marker.
  if (process.env.TD_SANDBOX_STAGE2 !== '1') out({ refused: 'not-stage2' }, 96);
  // The evaluation account is a standard user. A token with Administrators in it (even deny-only,
  // as for the developer under UAC) is never the evaluation account: refuse before ending anything.
  const groups = execFileSync(path.join(SYSTEM32, 'whoami.exe'), ['/groups', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
  if (groups.includes('"S-1-5-32-544"')) out({ refused: 'administrator' }, 98);
  let killed = 0;
  for (const pid of targets) {
    try {
      execFileSync(path.join(SYSTEM32, 'taskkill.exe'), ['/F', '/PID', String(pid)], { windowsHide: true, stdio: 'ignore', timeout: 30_000 });
      killed++;
    } catch {
      // Already gone, or not ours: counted below as remaining if it still exists.
    }
  }
  const second = listProcesses();
  if (!second.rows || !ownersVisible(second.rows, process.pid, user)) out({ user, selected: targets.length, killed, unverified: 'the second process listing failed, is malformed or shows no owners; leftovers cannot be counted' }, 99);
  const remaining = selectTargets(second.rows, user, selfOwned(second.rows, { ...ids, helper: second.helper })).length;
  out({ user, selected: targets.length, killed, remaining }, remaining === 0 ? 0 : 1);
}

// Run only as a script (stage2 starts it); tests import the pure functions above.
// (Windows paths compare case-insensitively: the module URL carries the on-disk casing.)
const invoked = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invoked !== '' && invoked.toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) main();
