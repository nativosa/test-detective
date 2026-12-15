import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import type { IcaclsRun } from '../sandbox/integrity.ts';
import { LONG_PATH, listingParser, retryTargets, runIcacls, scanLowLabels, setLowLabel } from '../sandbox/integrity.ts';
import { lowLabelItem } from '../sandbox/run-check.ts';

// R4b: the Low-label scan of the repository's parent. icacls can't read objects past MAX_PATH and
// lists nothing below such a folder, reporting only the folder. These tests feed synthetic icacls
// output through the `run` seam (formats copied from icacls on Windows 10), then run the real
// scanner on a disposable long-path tree. Nothing outside the temp folder is listed or changed.

const ROOT = 'C:\\GIT';
const NOT_FOUND = 'The system cannot find the path specified.';
const ACES = ['NT AUTHORITY\\SYSTEM:(I)(OI)(CI)(F)', 'BUILTIN\\Administrators:(I)(OI)(CI)(F)'];
const LOW = 'Mandatory Label\\Low Mandatory Level:(NW)';
const long = (base: string, n = 3) => [base, ...Array.from({ length: n }, (_, i) => `${'d'.repeat(90)}${i}`)].join('\\');

/** One icacls object block: the path with its first ACE, the others indented (or not, as icacls does past ~256 characters). */
const block = (p: string, aces = ACES, indent = p.length < 256) => [`${p} ${aces[0]}`, ...aces.slice(1).map((a) => (indent ? ' '.repeat(p.length + 1) : '') + a), ''];
const listing = (blocks: string[][], failed = 0) => [...blocks.flat(), `Successfully processed ${blocks.length} files; Failed processing ${failed} files`, ''];

type Reply = { lines: string[]; stderr?: string; code?: number | null; timedOut?: boolean };
/** A fake icacls: answers by the target argument; an unexpected target is a test failure. */
function fakeIcacls(replies: Record<string, Reply>, calls: string[][] = []): IcaclsRun {
  return async (args, onLine) => {
    calls.push(args);
    const reply = replies[args[0]!];
    assert.ok(reply, `unexpected icacls target ${args[0]}`);
    assert.deepEqual(args.slice(1), ['/T', '/C', '/Q']);
    for (const l of reply.lines) onLine(l);
    return { code: reply.code === undefined ? 0 : reply.code, stderr: reply.stderr ?? '', timedOut: reply.timedOut ?? false };
  };
}

describe('Low-label scan: parsing and classification (synthetic icacls output)', () => {
  test('normal paths: a clean tree is complete and passes; objects are counted as blocks, not lines', async () => {
    const calls: string[][] = [];
    const scan = await scanLowLabels(ROOT, { run: fakeIcacls({ [ROOT]: { lines: listing([block(ROOT), block(`${ROOT}\\a`), block(`${ROOT}\\a\\b.txt`, [ACES[0]!])]) } }, calls) });
    assert.deepEqual(scan, { objects: 3, lowItems: [], errors: 0, retried: 0, recovered: 0, complete: true, problems: [] });
    assert.equal(calls.length, 1, 'no re-listing without failures');
    assert.equal(lowLabelItem(ROOT, scan).status, 'pass');
  });

  test('a Low-labelled object is reported with its own listing line and fails', async () => {
    const scan = await scanLowLabels(ROOT, { run: fakeIcacls({ [ROOT]: { lines: listing([block(ROOT), block(`${ROOT}\\x y`, [...ACES, LOW]), block(`${ROOT}\\z`)]) } }) });
    assert.equal(scan.complete, true);
    assert.equal(scan.lowItems.length, 1);
    assert.ok(scan.lowItems[0]!.startsWith(`${ROOT}\\x y `));
    assert.equal(lowLabelItem(ROOT, scan).status, 'fail');
  });

  test('long paths: a failed folder is listed again through \\\\?\\, only that subtree, and a Low object inside it is found', async () => {
    const dir = long(ROOT);
    const ext = `\\\\?\\${dir}`;
    const calls: string[][] = [];
    const scan = await scanLowLabels(ROOT, {
      run: fakeIcacls(
        {
          [ROOT]: { lines: listing([block(ROOT), block(`${ROOT}\\ok`)], 2), stderr: `${dir}: ${NOT_FOUND}\r\n${dir}\\*: ${NOT_FOUND}\r\n` },
          // Past ~256 characters icacls stops indenting: the label line still belongs to its block.
          [ext]: { lines: listing([block(ext), block(`${ext}\\deep`), block(`${ext}\\deep\\low.txt`, [ACES[0]!, LOW], false)]) },
        },
        calls,
      ),
    });
    assert.deepEqual(calls.map((c) => c[0]), [ROOT, ext]);
    assert.deepEqual({ errors: scan.errors, retried: scan.retried, recovered: scan.recovered, objects: scan.objects, complete: scan.complete }, { errors: 2, retried: 1, recovered: 1, objects: 5, complete: true });
    assert.equal(scan.lowItems.length, 1);
    assert.ok(scan.lowItems[0]!.startsWith(`${dir}\\deep\\low.txt `), 'reported without the \\\\?\\ prefix');
    assert.equal(lowLabelItem(ROOT, scan).status, 'fail');
  });

  test('extended-path fallback that verifies: all failures re-read, nothing Low, the scan passes', async () => {
    const dir = long(ROOT);
    const file = `${long(ROOT, 2)}\\${'f'.repeat(80)}.txt`;
    const scan = await scanLowLabels(ROOT, {
      run: fakeIcacls({
        [ROOT]: { lines: listing([block(ROOT)], 3), stderr: `${dir}: ${NOT_FOUND}\n${dir}\\*: ${NOT_FOUND}\n${file}: The filename or extension is too long.\n` },
        [`\\\\?\\${dir}`]: { lines: listing([block(`\\\\?\\${dir}`)]) },
        [`\\\\?\\${file}`]: { lines: listing([block(`\\\\?\\${file}`, [ACES[0]!])]) },
      }),
    });
    assert.deepEqual({ retried: scan.retried, recovered: scan.recovered, complete: scan.complete, problems: scan.problems }, { retried: 2, recovered: 2, complete: true, problems: [] });
    assert.equal(lowLabelItem(ROOT, scan).status, 'pass');
  });

  test('a re-listing that fails again, is missing, or starts elsewhere never verifies', async () => {
    const dir = long(ROOT);
    const ext = `\\\\?\\${dir}`;
    const first: Reply = { lines: listing([block(ROOT)], 1), stderr: `${dir}\\*: ${NOT_FOUND}\n` };
    const cases: Record<string, Reply> = {
      'missing object': { lines: ['Successfully processed 0 files; Failed processing 1 files'], stderr: `${ext}: The system cannot find the file specified.\n` },
      'access denied below': { lines: listing([block(ext)], 1), stderr: `${ext}\\private: Access is denied.\n` },
      'another object first': { lines: listing([block(`${ext}\\child`)]) },
      'exit 0 without output': { lines: [] },
      'killed': { lines: listing([block(ext)]), code: null, timedOut: true },
    };
    for (const [name, reply] of Object.entries(cases)) {
      const scan = await scanLowLabels(ROOT, { run: fakeIcacls({ [ROOT]: first, [ext]: reply }) });
      assert.equal(scan.complete, false, name);
      assert.equal(scan.recovered, 0, name);
      assert.ok(scan.problems.some((p) => p.startsWith('a long-path re-listing did not verify')), `${name}: ${scan.problems.join(' | ')}`);
      assert.equal(lowLabelItem(ROOT, scan).status, 'inconclusive', name);
    }
  });

  test('missing and inaccessible objects that are not long paths stay unresolved: no retry, inconclusive', async () => {
    const calls: string[][] = [];
    const scan = await scanLowLabels(ROOT, {
      run: fakeIcacls({ [ROOT]: { lines: listing([block(ROOT)], 2), stderr: `${ROOT}\\locked: Access is denied.\n${ROOT}\\gone\\x: ${NOT_FOUND}\n` } }, calls),
    });
    assert.equal(calls.length, 1, 'short paths are not long-path failures');
    assert.equal(scan.complete, false);
    assert.match(scan.problems.join(' '), /2 objects icacls could not read that are not long-path failures \(Access is denied\. \| The system cannot find the path specified\.\)/);
    assert.ok(!scan.problems.join(' ').includes('locked'), 'problems carry no paths');
    assert.equal(lowLabelItem(ROOT, scan).status, 'inconclusive');
  });

  test('malformed output never passes: no summary, mismatched counts, foreign blocks, unparseable errors, output after the summary', async () => {
    const cases: Record<string, Reply> = {
      'no summary': { lines: [...block(ROOT)] },
      'fewer objects than processed': { lines: [...block(ROOT), 'Successfully processed 7 files; Failed processing 0 files'] },
      'failures not on stderr': { lines: listing([block(ROOT)], 3) },
      'a block outside the root': { lines: listing([block(ROOT), block('D:\\elsewhere')]) },
      'an indented block start': { lines: listing([block(ROOT), ['   BUILTIN\\Users:(RX)', '']]) },
      'an error line without a path': { lines: listing([block(ROOT)], 1), stderr: 'Invalid parameter\n' },
      'an object after the summary': { lines: [...listing([block(ROOT)]), ...block(`${ROOT}\\late`)] },
      'two summaries': { lines: [...listing([block(ROOT)]), 'Successfully processed 1 files; Failed processing 0 files'] },
      'empty': { lines: [] },
    };
    for (const [name, reply] of Object.entries(cases)) {
      const scan = await scanLowLabels(ROOT, { run: fakeIcacls({ [ROOT]: reply }) });
      assert.equal(scan.complete, false, name);
      assert.notDeepEqual(scan.problems, [], name);
      assert.equal(lowLabelItem(ROOT, scan).status, 'inconclusive', name);
    }
  });

  test('unexpected command failures: a non-zero exit, a timeout, a spawn failure', async () => {
    for (const reply of [
      { lines: listing([block(ROOT)]), code: 5 },
      { lines: listing([block(ROOT)]), code: null, timedOut: true },
      { lines: [], code: null, stderr: 'C:\\Windows\\System32\\icacls.exe: spawn ENOENT' },
    ]) {
      const scan = await scanLowLabels(ROOT, { run: fakeIcacls({ [ROOT]: reply }) });
      assert.equal(scan.complete, false, JSON.stringify(reply));
      assert.equal(lowLabelItem(ROOT, scan).status, 'inconclusive');
    }
  });

  test('incomplete enumeration with a Low object already found still fails; too many Low objects is incomplete', async () => {
    const broken = await scanLowLabels(ROOT, { run: fakeIcacls({ [ROOT]: { lines: [...block(ROOT, [...ACES, LOW])], code: null, timedOut: true } }) });
    assert.deepEqual({ low: broken.lowItems.length, complete: broken.complete }, { low: 1, complete: false });
    assert.equal(lowLabelItem(ROOT, broken).status, 'fail');
    const many = await scanLowLabels(ROOT, { maxItems: 2, run: fakeIcacls({ [ROOT]: { lines: listing([1, 2, 3].map((i) => block(`${ROOT}\\${i}`, [LOW]))) } }) });
    assert.deepEqual({ low: many.lowItems.length, complete: many.complete }, { low: 2, complete: false });
    assert.equal(lowLabelItem(ROOT, many).status, 'fail');
  });

  test('retry targets: long-path failures under the root only, folders as subtrees, nested targets folded, the cap reported', async () => {
    const dir = long(ROOT);
    const { targets, others } = retryTargets(ROOT, [
      { path: `${dir}\\*`, message: NOT_FOUND },
      { path: dir, message: NOT_FOUND },
      { path: `${dir}\\sub`, message: NOT_FOUND },
      { path: `${ROOT}\\short`, message: NOT_FOUND },
      { path: `${long(ROOT, 2)}\\${'x'.repeat(70)}`, message: 'Access is denied.' },
      { path: `D:\\${'x'.repeat(LONG_PATH)}`, message: NOT_FOUND },
      { path: `\\\\?\\${dir}`, message: NOT_FOUND },
    ]);
    assert.deepEqual(targets, [dir]);
    assert.equal(others.length, 4);
    const nested = Array.from({ length: 3 }, (_, i) => ({ path: `${long(ROOT)}${i}`, message: NOT_FOUND }));
    const replies: Record<string, Reply> = { [ROOT]: { lines: listing([block(ROOT)], 3), stderr: nested.map((e) => `${e.path}: ${e.message}`).join('\n') } };
    for (const e of nested) replies[`\\\\?\\${e.path}`] = { lines: listing([block(`\\\\?\\${e.path}`)]) };
    const capped = await scanLowLabels(ROOT, { maxRetries: 2, run: fakeIcacls(replies) });
    assert.deepEqual({ retried: capped.retried, complete: capped.complete }, { retried: 2, complete: false });
    assert.match(capped.problems.join(' '), /1 long-path subtrees over the limit of 2/);
  });

  test('the parser attributes unindented long-path ACE and label lines to their block', () => {
    const ext = `\\\\?\\${long(ROOT)}`;
    const parser = listingParser(ext, 10);
    for (const l of listing([block(ext, [...ACES, LOW], false), block(`${ext}\\b`, ACES, false)])) parser.line(l);
    const r = parser.finish({ code: 0, stderr: '', timedOut: false });
    assert.deepEqual({ objects: r.objects, problems: r.problems, low: r.lowItems.map((l) => l.startsWith(`${ext} `)) }, { objects: 2, problems: [], low: [true] });
  });
});

describe('Low-label scan: the real icacls on a disposable long-path tree', { skip: process.platform !== 'win32' && 'Windows only', timeout: 120_000 }, () => {
  let root: string;
  let deepLow: string;
  let shortLow: string;
  before(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'td-labelscan-'));
    mkdirSync(path.join(root, 'short'));
    writeFileSync(path.join(root, 'short', 'a.txt'), 'x');
    shortLow = path.join(root, 'short', 'low.txt');
    writeFileSync(shortLow, 'x');
    await setLowLabel(shortLow);
    // A chain of folders that crosses MAX_PATH, files at every level, a Low file at the bottom.
    let dir = path.join(root, 'deep');
    mkdirSync(dir);
    for (let i = 0; i < 4; i++) {
      dir = path.join(dir, `${'d'.repeat(70)}${i}`);
      mkdirSync(dir);
      writeFileSync(path.join(dir, `f${i}.txt`), 'x');
    }
    assert.ok(dir.length > 300, 'the fixture really crosses MAX_PATH');
    deepLow = path.join(dir, 'low.txt');
    writeFileSync(deepLow, 'x');
    await setLowLabel(`\\\\?\\${deepLow}`);
  });
  after(() => rm(root, { recursive: true, force: true }));

  test('the plain pass alone misses the Low file below a long path; the re-listing finds it and verifies', async () => {
    const real = runIcacls(process.env.SystemRoot ?? 'C:\\Windows');
    const calls: string[][] = [];
    const firstPass: string[] = [];
    const scan = await scanLowLabels(root, {
      run: (args, onLine, timeoutMs) => {
        calls.push(args);
        return real(args, (l) => (calls.length === 1 && firstPass.push(l), onLine(l)), timeoutMs);
      },
    });
    assert.ok(firstPass.some((l) => l.startsWith(`${shortLow} `)) && !firstPass.some((l) => l.startsWith(deepLow)), 'the plain pass alone does not list the deep Low file');
    assert.ok(scan.errors >= 1, 'the plain pass reported long-path failures');
    assert.ok(calls.length >= 2 && calls.slice(1).every((c) => c[0]!.startsWith('\\\\?\\')), 'only failed paths were listed again');
    assert.deepEqual({ complete: scan.complete, recovered: scan.recovered }, { complete: true, recovered: scan.retried }, scan.problems.join(' | '));
    assert.deepEqual([shortLow, deepLow].map((p) => scan.lowItems.some((l) => l.startsWith(`${p} `))), [true, true], JSON.stringify(scan.lowItems));
    assert.equal(scan.lowItems.length, 2);
    // The tree has 14 objects (root, short and its 2 files, deep, 4 folders, 4 files, the deep Low file);
    // a re-listing may repeat its own target when only the folder's contents failed.
    assert.ok(scan.objects >= 14 && scan.objects <= 14 + scan.retried, String(scan.objects));
    assert.equal(lowLabelItem(root, scan).status, 'fail');
  });

  test('a tree without long paths needs no re-listing', async () => {
    const scan = await scanLowLabels(path.join(root, 'short'));
    assert.deepEqual({ complete: scan.complete, errors: scan.errors, retried: scan.retried, objects: scan.objects, low: scan.lowItems.length }, { complete: true, errors: 0, retried: 0, objects: 3, low: 1 });
  });
});
