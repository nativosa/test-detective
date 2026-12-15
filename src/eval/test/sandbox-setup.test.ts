import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { copyFile, link, mkdir, mkdtemp, readdir, readFile, rm, rmdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { promisify } from 'node:util';
import { denyRootFor, REPO_ROOT, SANDBOX_MARKER, SETUP_SCRIPT } from '../sandbox/config.ts';
import { ADMINISTRATORS_SID, evalIdentity, evalPrincipals, evalReadAccess, INHERIT, Inventory, isWithin, markerFor, normalizeRemote, planHash, planRemoval, planSetup, PROPAGATE, reviewedClearance, RIGHTS, ROOT_ATTRIBUTES, sensitiveFileProblems, SetupState as SetupStateSchema, USERS_SID, verifySetup } from '../sandbox/setup-plan.ts';
import type { AclShape, Ace, ActionKind, ChildScan, PathInventory, Plan, Principal, ProtectedFile, ReviewedFile, SetupState, SiblingScan } from '../sandbox/setup-plan.ts';

// R4b Step 1D: the setup planner (pure, synthetic inventories, ACLs and tokens) and setup.ps1's
// no-mutation modes. No account, group or ACL is ever created or changed here; the PowerShell runs
// use disposable folders and a disposable LOCALAPPDATA.

const exec = promisify(execFile);
const PC = 'TESTPC';
const DEV_SID = 'S-1-5-21-1-2-3-1001';
const GROUP_SID = 'S-1-5-21-1-2-3-2001';
const ACCOUNT_SID = 'S-1-5-21-1-2-3-2002';
const G_NONCE = 'a1b2c3';
const U_NONCE = 'd4e5f6';
const FULL3 = INHERIT.CONTAINER | INHERIT.OBJECT;

const ace = (identity: string, sid: string, type: 'Allow' | 'Deny', rights: number, inherited = true, inheritance: number = FULL3, propagation = 0): Ace => ({ identity, sid, type, rights, inherited, inheritance, propagation });
const users = (inherited = true, inheritance: number = FULL3) => ace('BUILTIN\\Users', USERS_SID, 'Allow', RIGHTS.READ_AND_EXECUTE, inherited, inheritance);
const authUsers = (inheritance: number = FULL3) => ace('NT AUTHORITY\\Authenticated Users', 'S-1-5-11', 'Allow', 0x1301bf, true, inheritance);
const system = ace('NT AUTHORITY\\SYSTEM', 'S-1-5-18', 'Allow', RIGHTS.FULL_CONTROL);
const admins = ace('BUILTIN\\Administrators', ADMINISTRATORS_SID, 'Allow', RIGHTS.FULL_CONTROL);
const dev = ace(`${PC}\\dev`, DEV_SID, 'Allow', RIGHTS.FULL_CONTROL);
const groupAce = (type: 'Allow' | 'Deny', rights: number, inherited: boolean, inheritance: number = FULL3, propagation = 0) => ace(`${PC}\\td-eval-sandbox`, GROUP_SID, type, rights, inherited, inheritance, propagation);
const pathInv = (p: string, aces: Ace[], exists = true, isProtected: boolean | null = false, ownerSid: string | null = DEV_SID): PathInventory => ({ path: p, exists, owner: exists ? `${PC}\\dev` : null, ownerSid: exists ? ownerSid : null, protected: exists ? isProtected : null, aces: exists ? [...aces] : [] });
const missing = (name: string): Principal => ({ name, exists: false, sid: null, description: null, memberships: [], enabled: null, profilePath: null });
const shape = (container: boolean, aces: Ace[], count: number, edit: Partial<AclShape> = {}): AclShape => ({ container, protected: false, owner: null, aces, count, samples: [`C:\\GIT\\x\\${container ? 'dir' : 'file'}${count}`], ...edit });
/** The protected repository, the deny root since R4b Step 1D.2E (Strategy B). */
const REPO = 'C:\\GIT\\test-detective';
const REMOTE = 'https://github.com/nativosa/test-detective.git';
const scan = (root: string, shapes: AclShape[], edit: Partial<ChildScan> = {}): ChildScan => ({ root, scanned: shapes.reduce((n, s) => n + s.count, 0), topLevel: root === REPO ? ['evals', 'src'] : [], topLevelTruncated: false, shapes, truncated: false, reparsePoints: [], errors: 0, ...edit });
/** C:\GIT next to the repository: another repo, nothing of the protected one. */
const cleanSiblings = (edit: Partial<SiblingScan> = {}): SiblingScan => ({
  root: 'C:\\GIT',
  skipped: null,
  scanned: 5000,
  errors: 0,
  truncated: false,
  truthFiles: [],
  scenarioDirs: [],
  gitDirs: [{ path: 'C:\\GIT\\other-repo\\.git', remotes: ['https://github.com/someone/other-repo.git'], configRead: true }],
  gitLinks: [],
  reparsePoints: [],
  sensitiveFiles: [],
  ...edit,
});
/** Five synthetic files approved for targeted protection (Step 1D.2F), listed in the developer's private list. */
const LIST_FILE = 'C:\\Users\\dev\\AppData\\Local\\test-detective\\eval-protected-files.json';
const PFILES = ['C:\\GIT\\alpha\\.env.local', 'C:\\GIT\\beta\\.npmrc', 'C:\\GIT\\gamma\\google-services.json', 'C:\\GIT\\gamma\\android\\app\\google-services.json', 'C:\\GIT\\gamma\\android\\app\\debug.keystore'];
const fileIdOf = (i: number) => `0000abcd-${String(i + 1).padStart(16, '0')}`;
// A file under C:\GIT today: the inherited copies of C:\'s rules, without inheritance flags.
const inheritedFileAces = (): Ace[] => [{ ...admins, inheritance: 0 }, { ...system, inheritance: 0 }, ace('BUILTIN\\Users', USERS_SID, 'Allow', RIGHTS.READ_AND_EXECUTE, true, 0), ace('NT AUTHORITY\\Authenticated Users', 'S-1-5-11', 'Allow', 0x1301bf, true, 0)];
const fileDeny = () => groupAce('Deny', RIGHTS.FULL_CONTROL, false, 0);
const pfile = (p: string, i: number, edit: Partial<ProtectedFile> = {}): ProtectedFile => ({ path: p, canonical: p, exists: true, isFile: true, reparse: false, linkComponents: [], fileId: fileIdOf(i), links: 1, acl: pathInv(p, inheritedFileAces()), ...edit });
const listJson = (files: unknown = PFILES) => JSON.stringify({ schema: 1, files });
const fileRecord = (i: number) => ({ path: PFILES[i]!, sid: GROUP_SID, rights: RIGHTS.FULL_CONTROL, inheritance: 0, propagation: 0, fileId: fileIdOf(i) });
// Children of the repository today: Users and Authenticated Users inherited from C:\ (files carry the copies without inheritance flags).
const openChildren = () => [shape(true, [users(), authUsers()], 400), shape(false, [users(true, 0), authUsers(0)], 600)];
// After the deny: the inherited copy of the group's deny comes first (nearer parent).
const deniedChildren = () => [shape(true, [groupAce('Deny', RIGHTS.FULL_CONTROL, true), users(), authUsers()], 400), shape(false, [groupAce('Deny', RIGHTS.FULL_CONTROL, true, 0), users(true, 0), authUsers(0)], 600)];
const TOKEN = { schema: 1, account: 'td-eval', userSid: ACCOUNT_SID, groups: [['Everyone', 'S-1-1-0'], ['BUILTIN\\Users', USERS_SID], ['NT AUTHORITY\\INTERACTIVE', 'S-1-5-4'], ['NT AUTHORITY\\Local account', 'S-1-5-113'], [`${PC}\\td-eval-sandbox`, GROUP_SID]].map(([name, sid]) => ({ name: name!, sid: sid! })) };

function inventory(edit: (inv: Inventory) => void = () => {}): Inventory {
  const inv: Inventory = {
    schema: 3,
    computer: PC,
    developer: { name: `${PC}\\dev`, sid: DEV_SID, profile: 'C:\\Users\\dev' },
    elevated: false,
    config: {
      account: 'td-eval',
      group: 'td-eval-sandbox',
      root: 'C:\\td-eval',
      repoRoot: REPO,
      denyRoot: REPO,
      credentialFile: 'C:\\Users\\dev\\AppData\\Local\\test-detective\\eval-account.xml',
      stateFile: 'C:\\Users\\dev\\AppData\\Local\\test-detective\\eval-sandbox-state.json',
      tokenFile: 'C:\\Users\\dev\\AppData\\Local\\test-detective\\eval-token.json',
    },
    account: missing('td-eval'),
    group: missing('td-eval-sandbox'),
    nameCollisions: { accountIsGroup: false, groupIsUser: false },
    // As on the development machine: inherited from C:\ (Users ReadAndExecute, Authenticated Users Modify).
    denyRoot: pathInv(REPO, [admins, system, users(), authUsers()]),
    denyRootLinks: [],
    childScan: scan(REPO, openChildren()),
    protectedRepo: { git: 'dir', remotes: [REMOTE], worktrees: [], alternates: false },
    siblingScan: cleanSiblings(),
    protectedFiles: { listFile: LIST_FILE, listJson: listJson(), files: PFILES.map((p, i) => pfile(p, i)), reviewedFiles: [] },
    privateRoots: ['C:\\Users\\dev', 'C:\\Users\\dev\\.claude', 'C:\\Users\\dev\\AppData\\Local\\Temp'].map((p) => pathInv(p, [system, dev])),
    sandbox: { root: pathInv('C:\\td-eval', [], false), runtime: pathInv('C:\\td-eval\\runtime', [], false), work: pathInv('C:\\td-eval\\work', [], false), reparsePoints: 0, runtimeScan: scan('C:\\td-eval\\runtime', []) },
    credentialFileExists: false,
    credentialUserName: null,
    tokenFileExists: false,
    observedTokenJson: null,
    state: null,
  };
  edit(inv);
  return inv;
}

const fullAces = () => [{ ...system, inherited: false }, { ...admins, inherited: false }, { ...dev, inherited: false }];
const emptyState = (): SetupState => ({ schema: 2, computer: PC, account: null, group: null, denyAces: [], fileDenies: [], rootAces: [], folders: [], credentialFile: null, pending: null });
/** The root-attributes ACE (Step 1D.2G fix) and its journal record. */
const rootAttributesAce = () => groupAce('Allow', ROOT_ATTRIBUTES, false, 0);
const rootRecord = () => ({ path: 'C:\\td-eval', sid: GROUP_SID, rights: ROOT_ATTRIBUTES, inheritance: 0, propagation: 0 });
/** The same ACE on the work folder (sandbox sessions) and its record. */
const workRecord = () => ({ ...rootRecord(), path: 'C:\\td-eval\\work' });

/** The inventory after a successful Apply, a staged runtime and an observed token. */
function applied(edit: (inv: Inventory) => void = () => {}): Inventory {
  return inventory((inv) => {
    inv.group = { name: 'td-eval-sandbox', exists: true, sid: GROUP_SID, description: markerFor(G_NONCE), memberships: [ACCOUNT_SID], enabled: null, profilePath: null };
    inv.account = { name: 'td-eval', exists: true, sid: ACCOUNT_SID, description: markerFor(U_NONCE), memberships: [USERS_SID, GROUP_SID], enabled: true, profilePath: 'C:\\Users\\td-eval' };
    inv.credentialFileExists = true;
    inv.credentialUserName = `${PC}\\td-eval`;
    inv.tokenFileExists = true;
    inv.observedTokenJson = JSON.stringify(TOKEN);
    inv.denyRoot.aces = [groupAce('Deny', RIGHTS.FULL_CONTROL, false), ...inv.denyRoot.aces];
    inv.childScan = scan(REPO, deniedChildren());
    for (const f of inv.protectedFiles.files) f.acl.aces = [fileDeny(), ...f.acl.aces];
    inv.sandbox = {
      root: pathInv('C:\\td-eval', [...fullAces(), rootAttributesAce()], true, true),
      runtime: pathInv('C:\\td-eval\\runtime', [...fullAces(), groupAce('Allow', RIGHTS.READ_AND_EXECUTE, false)], true, true),
      work: pathInv('C:\\td-eval\\work', [...fullAces(), rootAttributesAce()], true, true),
      reparsePoints: 0,
      runtimeScan: scan('C:\\td-eval\\runtime', [shape(true, [groupAce('Allow', RIGHTS.READ_AND_EXECUTE, true)], 40), shape(false, [groupAce('Allow', RIGHTS.READ_AND_EXECUTE, true, 0)], 974)]),
    };
    inv.state = {
      ...emptyState(),
      account: { name: 'td-eval', sid: ACCOUNT_SID, nonce: U_NONCE },
      group: { name: 'td-eval-sandbox', sid: GROUP_SID, nonce: G_NONCE },
      denyAces: [{ path: REPO, sid: GROUP_SID, rights: RIGHTS.FULL_CONTROL, inheritance: 3, propagation: 0 }],
      fileDenies: PFILES.map((_, i) => fileRecord(i)),
      rootAces: [rootRecord(), workRecord()],
      folders: ['C:\\td-eval', 'C:\\td-eval\\runtime', 'C:\\td-eval\\work'],
      credentialFile: inv.config.credentialFile,
    };
    edit(inv);
  });
}

const blockers = (plan: { findings: { level: string; message: string }[] }) => plan.findings.filter((f) => f.level === 'blocker').map((f) => f.message);
const kinds = (plan: Plan) => plan.actions.map((a) => a.kind);
const failed = (inv: Inventory) => verifySetup(inv).checks.filter((c) => !c.ok).map((c) => c.id);
const pending = (kind: ActionKind, target: string, nonce: string | null = null) => ({ kind, target, nonce, startedAt: '2026-11-14T00:00:00.000Z' });

describe('ACL access analysis', () => {
  const isEval = evalPrincipals(inventory());

  test('the development machine case: the repository is readable through inherited Users and Authenticated Users rules', () => {
    const verdict = evalReadAccess(inventory().denyRoot.aces, isEval, 'self');
    assert.equal(verdict.read, 'allowed');
    assert.match(verdict.because.join(';'), /BUILTIN\\Users: Allow ReadAndExecute \(inherited\)/);
    assert.match(verdict.because.join(';'), /Authenticated Users: Allow Modify/);
  });

  test('an explicit deny ahead of the inherited allows blocks the folder and everything it passes on', () => {
    const aces = [ace(`${PC}\\td-eval-sandbox`, 'unresolved', 'Deny', RIGHTS.FULL_CONTROL, false), ...inventory().denyRoot.aces];
    assert.equal(evalReadAccess(aces, isEval, 'self').read, 'denied');
    assert.equal(evalReadAccess(aces, isEval, 'descendants').read, 'denied');
  });

  test('inherit-only rules skip the folder itself; no-propagate rules and non-inheritable rules skip descendants', () => {
    assert.equal(evalReadAccess([ace('BUILTIN\\Users', USERS_SID, 'Allow', RIGHTS.READ_AND_EXECUTE, true, 3, PROPAGATE.INHERIT_ONLY)], isEval, 'self').read, 'none');
    assert.equal(evalReadAccess([ace('BUILTIN\\Users', USERS_SID, 'Allow', RIGHTS.READ_AND_EXECUTE, true, 3, PROPAGATE.NO_PROPAGATE)], isEval, 'descendants').read, 'none');
    assert.equal(evalReadAccess([ace('BUILTIN\\Users', USERS_SID, 'Allow', RIGHTS.READ_AND_EXECUTE, true, 0)], isEval, 'descendants').read, 'none');
  });

  test('generic rights count (GENERIC_READ as stored by some installers); the developer and SYSTEM never count as the evaluation account', () => {
    assert.equal(evalReadAccess([ace('Everyone', 'S-1-1-0', 'Allow', RIGHTS.GENERIC_READ)], isEval, 'self').read, 'allowed');
    assert.equal(evalReadAccess([system, dev], isEval, 'self').read, 'none');
  });

  test('I3: Local account and NTLM Authentication are part of the expected token; the observed token adds its own groups', () => {
    for (const [name, sid] of [['NT AUTHORITY\\Local account', 'S-1-5-113'], ['NT AUTHORITY\\NTLM Authentication', 'S-1-5-64-10']]) {
      assert.equal(evalReadAccess([ace(name!, sid!, 'Allow', RIGHTS.READ_AND_EXECUTE, false)], isEval, 'self').read, 'allowed', name);
    }
    const extra = 'S-1-5-21-1-2-3-3333';
    const withToken = applied((inv) => (inv.observedTokenJson = JSON.stringify({ ...TOKEN, groups: [...TOKEN.groups, { name: `${PC}\\other`, sid: extra }] })));
    assert.equal(evalIdentity(withToken).matchesSid(extra), true, 'a group seen in the real token counts');
    assert.equal(evalIdentity(applied()).matchesSid(extra), false);
    assert.equal(evalIdentity(applied()).unclassified(extra), true, 'neither known to be in nor out of the token');
    assert.equal(evalIdentity(applied((inv) => (inv.observedTokenJson = JSON.stringify({ ...TOKEN, userSid: 'S-1-5-21-9-9-9-9' })))).token, null, 'a token of another account is ignored');
  });
});

describe('setup plan (dry-run planning)', () => {
  test('a fresh machine: group, standard user, memberships, one deny ACE on the repository, three protected folders', () => {
    const plan = planSetup(inventory());
    assert.equal(plan.blocked, false);
    assert.deepEqual(kinds(plan), ['create-group', 'create-user', 'add-member', 'add-member', 'add-deny-ace', ...PFILES.map(() => 'add-file-deny'), 'create-folder', 'create-folder', 'create-folder', 'add-root-attributes', 'add-root-attributes']);
    assert.deepEqual(plan.actions.filter((a) => a.requiresElevation).map((a) => a.kind), ['create-group', 'create-user', 'add-member', 'add-member']);
    assert.equal(plan.actions[2]!.group, USERS_SID);
    assert.match(plan.findings.find((f) => f.topic === 'deny-root')!.message, /C:\\GIT\\test-detective is NOT blocked: the evaluation account could read it today \(BUILTIN\\Users: Allow ReadAndExecute \(inherited\)/);
    const deny = plan.actions.find((a) => a.kind === 'add-deny-ace')!;
    assert.match(deny.description, /Every existing ACE stays as it is/);
    assert.match(deny.description, /Afterwards: TESTPC\\td-eval-sandbox: Deny FullControl \(explicit\)/);
    assert.deepEqual(plan.actions.filter((a) => a.kind === 'create-folder').map((a) => [a.target, a.grantGroupRead]), [['C:\\td-eval', false], ['C:\\td-eval\\runtime', true], ['C:\\td-eval\\work', false]]);
    assert.match(plan.actions.find((a) => a.kind === 'create-folder')!.description, /atomically with a protected ACL/);
    assert.ok(plan.findings.some((f) => f.topic === 'elevation'), 'says Apply needs elevation');
    for (const a of plan.actions) assert.doesNotMatch(JSON.stringify(a), /password\s*[:=]/i, 'no secret in any action');
  });

  test('the plan hash binds the reviewed actions: same inventory, same hash; any change, another hash', () => {
    const a = planSetup(inventory());
    assert.equal(planSetup(inventory()).sha256, a.sha256);
    assert.equal(a.sha256, planHash('apply', a.actions));
    assert.notEqual(planSetup(inventory((inv) => inv.childScan.topLevel.push('tests'))).sha256, a.sha256);
    assert.equal(planSetup(inventory((inv) => (inv.elevated = true))).sha256, a.sha256, 'the elevated run reproduces the reviewed hash');
  });

  test('I9: the deny scope (every top-level entry and the item count of the repository) is in the plan and its hash; a changed scope is refused', () => {
    const plan = planSetup(inventory());
    assert.match(plan.actions.find((a) => a.kind === 'add-deny-ace')!.description, /Scope: the protected repository C:\\GIT\\test-detective only: 1000 items in 2 top-level entries \(evals, src\)\. Folders next to it under C:\\GIT are not denied\./);
    assert.notEqual(planSetup(inventory((inv) => inv.childScan.topLevel.push('new-folder'))).sha256, plan.sha256, 'a new top-level entry in the repository changes the hash');
    assert.equal(planSetup(inventory((inv) => (inv.siblingScan.scanned += 100))).sha256, plan.sha256, 'work in sibling repositories does not change the reviewed hash');
    assert.notEqual(planSetup(inventory((inv) => (inv.childScan.scanned += 1))).sha256, plan.sha256, 'one more item changes the hash');
    assert.match(blockers(planSetup(inventory((inv) => (inv.childScan.topLevelTruncated = true)))).join(), /scope can't be stated in full/);
  });

  test('an existing account or group not created by this script stops the plan; nothing is taken over', () => {
    const foreignUser = planSetup(inventory((inv) => (inv.account = { ...missing('td-eval'), exists: true, sid: 'S-1-5-21-9-9-9-1', description: 'someone else' })));
    assert.equal(foreignUser.blocked, true);
    assert.deepEqual(foreignUser.actions, []);
    assert.match(blockers(foreignUser).join(), /already exists and was not created by this script/);
    const markerOnly = planSetup(inventory((inv) => (inv.group = { ...missing('td-eval-sandbox'), exists: true, sid: 'S-1-5-21-9-9-9-2', description: markerFor(G_NONCE) })));
    assert.equal(markerOnly.blocked, true, 'the marker alone is not enough without the recorded SID');
    const plainMarker = planSetup(applied((inv) => (inv.group.description = SANDBOX_MARKER)));
    assert.equal(plainMarker.blocked, true, 'the recorded nonce must be in the description');
  });

  test('a local user named like the group, or a group named like the account, stops the plan before anything is created', () => {
    assert.match(blockers(planSetup(inventory((inv) => (inv.nameCollisions.accountIsGroup = true)))).join(), /A local group is named td-eval/);
    assert.match(blockers(planSetup(inventory((inv) => (inv.nameCollisions.groupIsUser = true)))).join(), /A local user is named td-eval-sandbox/);
  });

  test('re-running after a complete Apply plans nothing; a partial Apply resumes only what is missing', () => {
    assert.deepEqual(planSetup(applied()).actions, []);
    assert.equal(planSetup(applied()).blocked, false);
    const partial = planSetup(applied((inv) => {
      inv.denyRoot.aces = inv.denyRoot.aces.slice(1);
      inv.childScan = scan(REPO, openChildren());
      inv.state!.denyAces = [];
      inv.account.memberships = [USERS_SID];
    }));
    assert.deepEqual(kinds(partial), ['add-member', 'add-deny-ace']);
    assert.equal(partial.actions[0]!.group, GROUP_SID);
  });

  test('an owned account that is an administrator, or whose credential is gone or decrypts to another name, stops the plan', () => {
    assert.match(blockers(planSetup(applied((inv) => inv.account.memberships.push(ADMINISTRATORS_SID)))).join(), /must be a standard user/);
    assert.match(blockers(planSetup(applied((inv) => (inv.credentialFileExists = false)))).join(), /credential file is missing/);
    assert.match(blockers(planSetup(applied((inv) => (inv.credentialUserName = `${PC}\\someone`)))).join(), /does not decrypt to TESTPC\\td-eval/);
    assert.match(blockers(planSetup(inventory((inv) => (inv.credentialFileExists = true)))).join(), /credential file already exists/);
    assert.match(blockers(planSetup(inventory((inv) => (inv.config.account = 'dev')))).join(), /cannot be the developer account/);
  });

  test('explicit allows under the repository for any identity of the evaluation account (also Local account) stop the plan instead of being rewritten', () => {
    const plan = planSetup(inventory((inv) => {
      inv.childScan = scan(REPO, [...openChildren(), shape(false, [users(false, 0), users(true, 0)], 2), shape(false, [ace('NT AUTHORITY\\Local account', 'S-1-5-113', 'Allow', RIGHTS.READ_AND_EXECUTE, false, 0)], 1), shape(false, [{ ...dev, inherited: false, inheritance: 0 }], 5)]);
    }));
    assert.equal(plan.blocked, true);
    assert.equal(blockers(plan).length, 2, 'the Users and Local account grants block; a developer-only grant is never in a shape');
    assert.match(blockers(plan)[0]!, /explicit allow \(BUILTIN\\Users ReadAndExecute\) on 2 files, e\.g\. C:\\GIT\\x\\file2/);
    assert.match(blockers(plan)[1]!, /Local account/);
  });

  test('an incomplete scan stops the plan; protected items, items owned by the account and links are reported', () => {
    assert.match(blockers(planSetup(inventory((inv) => (inv.childScan.truncated = true)))).join(), /Too many distinct ACLs/);
    assert.match(blockers(planSetup(inventory((inv) => (inv.childScan.errors = 3)))).join(), /3 items under C:\\GIT\\test-detective could not be inspected/);
    const plan = planSetup(inventory((inv) => {
      inv.childScan = scan(REPO, [...openChildren(), shape(true, [], 1, { protected: true })], { reparsePoints: [{ path: 'C:\\GIT\\link', target: 'D:\\elsewhere' }] });
    }));
    assert.equal(plan.blocked, false);
    assert.ok(plan.findings.some((f) => f.level === 'warning' && /don't inherit/.test(f.message)));
    assert.ok(plan.findings.some((f) => f.level === 'warning' && /link to D:\\elsewhere/.test(f.message)));
    assert.match(blockers(planSetup(applied((inv) => inv.childScan.shapes.push(shape(false, deniedChildren()[1]!.aces, 1, { owner: ACCOUNT_SID }))))).join(), /owned by S-1-5-21-1-2-3-2002/);
  });

  test('I3: read granted to an unclassified principal is reported until the observed token decides', () => {
    const other = ace('TESTPC\\helpers', 'S-1-5-21-1-2-3-4444', 'Allow', RIGHTS.READ_AND_EXECUTE, false, 0);
    const before = planSetup(inventory((inv) => inv.childScan.shapes.push(shape(false, [other], 3))));
    assert.ok(before.findings.some((f) => f.level === 'warning' && /principals outside the expected token: TESTPC\\helpers \(S-1-5-21-1-2-3-4444\) on 3 items\. Unverified/.test(f.message)));
    const known = applied((inv) => inv.childScan.shapes.push(shape(false, [other, ...deniedChildren()[1]!.aces], 3)));
    assert.ok(planSetup(known).findings.some((f) => f.level === 'info' && /observed token holds none of them/.test(f.message)));
    const inToken = applied((inv) => {
      inv.childScan.shapes.push(shape(false, [other, ...deniedChildren()[1]!.aces], 3));
      inv.observedTokenJson = JSON.stringify({ ...TOKEN, groups: [...TOKEN.groups, { name: 'TESTPC\\helpers', sid: other.sid }] });
    });
    assert.match(blockers(planSetup(inToken)).join(), /explicit allow \(TESTPC\\helpers ReadAndExecute\)/, 'once the token shows the group, its grant overrides the deny');
  });

  test('the developer profile, ~/.claude and TEMP must already be private; setup never changes them', () => {
    const plan = planSetup(inventory((inv) => inv.privateRoots[2]!.aces.push(users())));
    assert.equal(plan.blocked, true);
    assert.match(blockers(plan).join(), /Temp is readable by the evaluation account .*Setup never changes a profile ACL/);
  });

  test('a sandbox folder that exists without being recorded, or a recorded one whose ACL changed, is never treated as configured', () => {
    assert.match(blockers(planSetup(inventory((inv) => (inv.sandbox.root = pathInv('C:\\td-eval', [system]))))).join(), /C:\\td-eval already exists/);
    assert.match(blockers(planSetup(applied((inv) => inv.sandbox.work.aces.push(users(false))))).join(), /C:\\td-eval\\work was created by this script but its ACL is no longer exactly the planned one/);
    assert.match(blockers(planSetup(applied((inv) => (inv.sandbox.root.protected = false)))).join(), /C:\\td-eval was created/);
  });
});

describe('I1: interrupted runs are reconciled from the journal (before and after every mutation)', () => {
  /** A machine where the run stopped after `done` and before (or during) `kind`. */
  const at = (kind: ActionKind, target: string, nonce: string | null, edit: (inv: Inventory) => void) =>
    inventory((inv) => {
      inv.state = { ...emptyState(), pending: pending(kind, target, nonce) };
      edit(inv);
    });
  const groupMade = (inv: Inventory, description = markerFor(G_NONCE)) => (inv.group = { name: 'td-eval-sandbox', exists: true, sid: GROUP_SID, description, memberships: [], enabled: null, profilePath: null });
  const groupRecorded = (inv: Inventory) => {
    groupMade(inv);
    inv.state!.group = { name: 'td-eval-sandbox', sid: GROUP_SID, nonce: G_NONCE };
  };
  const userMade = (inv: Inventory) => (inv.account = { name: 'td-eval', exists: true, sid: ACCOUNT_SID, description: markerFor(U_NONCE), memberships: [USERS_SID], enabled: true, profilePath: null });
  const resolution = (plan: Plan) => plan.actions[0]?.kind === 'resolve-pending' ? plan.actions[0].resolution : null;

  test('create-group: not created -> discarded and planned again; created -> adopted by its nonce; any other group -> refused', () => {
    const before = planSetup(at('create-group', 'TESTPC\\td-eval-sandbox', G_NONCE, () => {}));
    assert.equal(resolution(before), 'discard');
    assert.equal(kinds(before)[1], 'create-group');
    const after = planSetup(at('create-group', 'TESTPC\\td-eval-sandbox', G_NONCE, (inv) => groupMade(inv)));
    assert.equal(resolution(after), 'adopt');
    assert.equal(after.actions[0]!.sid, GROUP_SID);
    assert.ok(!kinds(after).includes('create-group'));
    assert.equal(after.blocked, false);
    for (const description of [markerFor('ffffff'), SANDBOX_MARKER, 'something else']) {
      const foreign = planSetup(at('create-group', 'TESTPC\\td-eval-sandbox', G_NONCE, (inv) => groupMade(inv, description)));
      assert.match(blockers(foreign).join(), /does not carry the interrupted operation's marker/, description);
    }
  });

  test('create-user: not created -> planned again; created with its credential stored -> adopted; created without it -> Apply refuses, Remove deletes it', () => {
    const before = planSetup(at('create-user', 'TESTPC\\td-eval', U_NONCE, groupRecorded));
    assert.equal(resolution(before), 'discard');
    assert.ok(kinds(before).includes('create-user'));
    const stored = (inv: Inventory) => {
      groupRecorded(inv);
      userMade(inv);
      inv.credentialFileExists = true;
      inv.credentialUserName = `${PC}\\td-eval`;
    };
    const adopted = planSetup(at('create-user', 'TESTPC\\td-eval', U_NONCE, stored));
    assert.equal(resolution(adopted), 'adopt');
    assert.match(adopted.actions[0]!.description, /and its credential file/);
    assert.ok(!kinds(adopted).includes('create-user'));
    // Interrupted between New-LocalUser and Export-Clixml: the password is gone.
    const lost = (inv: Inventory) => {
      groupRecorded(inv);
      userMade(inv);
    };
    assert.match(blockers(planSetup(at('create-user', 'TESTPC\\td-eval', U_NONCE, lost))).join(), /credential was not stored; the password is lost\. Run -Remove/);
    const removal = planRemoval(at('create-user', 'TESTPC\\td-eval', U_NONCE, lost));
    assert.deepEqual(kinds(removal), ['resolve-pending', 'remove-user', 'remove-group']);
    assert.equal(removal.actions[1]!.sid, ACCOUNT_SID);
    // A half-written credential file is deleted with it.
    const half = planRemoval(at('create-user', 'TESTPC\\td-eval', U_NONCE, (inv) => {
      lost(inv);
      inv.credentialFileExists = true;
    }));
    assert.ok(kinds(half).includes('remove-file'));
    // The account recorded (saved mid-operation) but the credential not yet: same outcome.
    assert.match(blockers(planSetup(at('create-user', 'TESTPC\\td-eval', U_NONCE, (inv) => {
      lost(inv);
      inv.state!.account = { name: 'td-eval', sid: ACCOUNT_SID, nonce: U_NONCE };
    }))).join(), /password is lost/);
  });

  test('the first real -Apply\'s interrupted state (group created, its confirmation never saved): adopted by SID and nonce, never created twice; a rollback would delete only that group', () => {
    const NONCE = '7628ff';
    const SID = 'S-1-5-21-1-2-3-1004';
    const real = (edit: (inv: Inventory) => void = () => {}) => at('create-group', `${PC}\\td-eval-sandbox`, NONCE, (inv) => {
      inv.group = { name: 'td-eval-sandbox', exists: true, sid: SID, description: markerFor(NONCE), memberships: [], enabled: null, profilePath: null };
      edit(inv);
    });
    const plan = planSetup(real());
    assert.equal(plan.blocked, false, JSON.stringify(blockers(plan)));
    assert.deepEqual([plan.actions[0]!.kind, plan.actions[0]!.resolution, plan.actions[0]!.sid, plan.actions[0]!.nonce], ['resolve-pending', 'adopt', SID, NONCE]);
    assert.ok(!kinds(plan).includes('create-group'), 'no second group');
    assert.deepEqual(kinds(plan).slice(1), ['create-user', 'add-member', 'add-member', 'add-deny-ace', ...PFILES.map(() => 'add-file-deny'), 'create-folder', 'create-folder', 'create-folder', 'add-root-attributes', 'add-root-attributes']);
    assert.ok(plan.actions.every((a) => !/^remove-/.test(a.kind)), 'Apply never deletes anything');
    assert.equal(plan.actions.find((a) => a.kind === 'add-member' && a.group !== USERS_SID)!.group, SID, 'the account joins the adopted group by its SID');
    // Another nonce, or the right nonce under another SID once recorded: not adopted.
    assert.match(blockers(planSetup(real((inv) => (inv.group.description = markerFor('ffffff'))))).join(), /does not carry the interrupted operation's marker/);
    const removal = planRemoval(real());
    assert.deepEqual(removal.actions.map((a) => [a.kind, a.sid ?? null]), [['resolve-pending', SID], ['remove-group', SID]], 'Remove deletes exactly the adopted group and nothing unrecorded');
  });

  test('the second real -Apply\'s interrupted state (group adopted, account created and recorded, add-member failed before any change): both memberships re-planned; nothing created twice; a rollback deletes only the recorded objects', () => {
    const real = (edit: (inv: Inventory) => void = () => {}) => at('add-member', `${PC}\\td-eval`, null, (inv) => {
      inv.group = { name: 'td-eval-sandbox', exists: true, sid: GROUP_SID, description: markerFor(G_NONCE), memberships: [], enabled: null, profilePath: null };
      inv.account = { name: 'td-eval', exists: true, sid: ACCOUNT_SID, description: markerFor(U_NONCE), memberships: [], enabled: true, profilePath: null };
      inv.state = { ...inv.state!, group: { name: 'td-eval-sandbox', sid: GROUP_SID, nonce: G_NONCE }, account: { name: 'td-eval', sid: ACCOUNT_SID, nonce: U_NONCE }, credentialFile: inv.config.credentialFile };
      inv.credentialFileExists = true;
      inv.credentialUserName = `${PC}\\td-eval`;
      edit(inv);
    });
    const plan = planSetup(real());
    assert.equal(plan.blocked, false, JSON.stringify(blockers(plan)));
    assert.deepEqual([plan.actions[0]!.kind, plan.actions[0]!.resolution], ['resolve-pending', 'discard']);
    assert.deepEqual(plan.actions.filter((a) => a.kind === 'add-member').map((a) => a.group), [USERS_SID, GROUP_SID], 'Users, then the recorded group by its SID');
    assert.ok(!kinds(plan).some((k) => k === 'create-group' || k === 'create-user' || /^remove-/.test(k)), 'nothing created twice, nothing deleted');
    assert.match(blockers(planSetup(real((inv) => (inv.credentialUserName = `${PC}\\someone`)))).join(), /does not decrypt to TESTPC\\td-eval/, 'the stored credential must still be the account\'s');
    assert.deepEqual(planRemoval(real()).actions.map((a) => [a.kind, a.sid ?? a.target]), [
      ['resolve-pending', `${PC}\\td-eval`],
      ['remove-user', ACCOUNT_SID],
      ['remove-group', GROUP_SID],
      ['remove-file', 'C:\\Users\\dev\\AppData\\Local\\test-detective\\eval-account.xml'],
    ]);
  });

  test('add-member: always re-planned from the observed memberships', () => {
    const plan = planSetup(at('add-member', 'TESTPC\\td-eval', null, (inv) => {
      groupRecorded(inv);
      userMade(inv);
      inv.state!.account = { name: 'td-eval', sid: ACCOUNT_SID, nonce: U_NONCE };
      inv.credentialFileExists = true;
      inv.credentialUserName = `${PC}\\td-eval`;
    }));
    assert.equal(resolution(plan), 'discard');
    assert.deepEqual(kinds(plan).filter((k) => k === 'add-member'), ['add-member'], 'Users is already there; only the group membership is missing');
  });

  test('add-deny-ace: not applied -> planned again; applied -> adopted exactly; partly propagated -> refused until the tree is consistent', () => {
    const base = (inv: Inventory) => {
      groupRecorded(inv);
      userMade(inv);
      inv.account.memberships = [USERS_SID, GROUP_SID];
      inv.state!.account = { name: 'td-eval', sid: ACCOUNT_SID, nonce: U_NONCE };
      inv.credentialFileExists = true;
      inv.credentialUserName = `${PC}\\td-eval`;
    };
    const before = planSetup(at('add-deny-ace', REPO, null, base));
    assert.equal(resolution(before), 'discard');
    assert.ok(kinds(before).includes('add-deny-ace'));
    const after = planSetup(at('add-deny-ace', REPO, null, (inv) => {
      base(inv);
      inv.denyRoot.aces = [groupAce('Deny', RIGHTS.FULL_CONTROL, false), ...inv.denyRoot.aces];
      inv.childScan = scan(REPO, deniedChildren());
    }));
    assert.equal(resolution(after), 'adopt');
    assert.deepEqual(after.actions[0]!.ace, { path: REPO, sid: GROUP_SID, rights: RIGHTS.FULL_CONTROL, inheritance: 3, propagation: 0 });
    assert.ok(!kinds(after).includes('add-deny-ace'));
    const partial = planSetup(at('add-deny-ace', REPO, null, (inv) => {
      base(inv);
      inv.denyRoot.aces = [groupAce('Deny', RIGHTS.FULL_CONTROL, false), ...inv.denyRoot.aces];
      inv.childScan = scan(REPO, [...deniedChildren(), ...openChildren()]);
    }));
    assert.match(blockers(partial).join(), /The deny is not effective on 400 folders/);
  });

  test('create-folder: not created -> planned again; created with exactly the planned ACL -> adopted; anything else (an inherited ACL) -> refused', () => {
    const base = (inv: Inventory) => groupRecorded(inv);
    const before = planSetup(at('create-folder', 'C:\\td-eval', null, base));
    assert.equal(resolution(before), 'discard');
    assert.equal(kinds(before).filter((k) => k === 'create-folder').length, 3);
    const after = planSetup(at('create-folder', 'C:\\td-eval', null, (inv) => {
      base(inv);
      inv.sandbox.root = pathInv('C:\\td-eval', fullAces(), true, true);
    }));
    assert.equal(resolution(after), 'adopt');
    assert.equal(kinds(after).filter((k) => k === 'create-folder').length, 2);
    // What a non-atomic create would leave behind: the folder with permissions inherited from C:\.
    for (const folder of [pathInv('C:\\td-eval', [system, admins, users(), authUsers()], true, false), pathInv('C:\\td-eval', fullAces(), true, true, 'S-1-5-21-9-9-9-1'), pathInv('C:\\td-eval', [...fullAces(), users(false)], true, true)]) {
      const plan = planSetup(at('create-folder', 'C:\\td-eval', null, (inv) => {
        base(inv);
        inv.sandbox.root = folder;
      }));
      assert.match(blockers(plan).join(), /does not have exactly the planned protected ACL; it is not treated as configured/);
      assert.equal(verifySetup(at('create-folder', 'C:\\td-eval', null, (inv) => (inv.sandbox.root = folder))).ok, false);
    }
    const runtimeRead = planSetup(at('create-folder', 'C:\\td-eval\\runtime', null, (inv) => {
      base(inv);
      inv.state!.folders = ['C:\\td-eval'];
      inv.sandbox.root = pathInv('C:\\td-eval', fullAces(), true, true);
      inv.sandbox.runtime = pathInv('C:\\td-eval\\runtime', fullAces(), true, true);
    }));
    assert.match(blockers(runtimeRead).join(), /runtime exists but does not have exactly the planned protected ACL/, 'the runtime folder needs its group read too');
  });

  test('an interrupted -Remove is finished by -Remove, never by -Apply; the journal from another computer is refused', () => {
    for (const kind of ['remove-folder', 'remove-user', 'forget-record'] as const) {
      assert.match(blockers(planSetup(at(kind, 'x', null, () => {}))).join(), /earlier -Remove was interrupted/);
      assert.equal(resolution(planRemoval(at(kind, 'x', null, () => {}))), 'discard');
    }
    assert.match(blockers(planSetup(at('create-group', 'x', null, (inv) => (inv.state!.computer = 'OTHER')))).join(), /belongs to computer OTHER/);
  });

  test('verification fails while an operation is pending', () => {
    assert.deepEqual(failed(applied((inv) => (inv.state!.pending = pending('add-member', 'TESTPC\\td-eval')))), ['state-complete']);
  });
});

describe('rollback plan', () => {
  test('with no state, nothing was created and nothing is removed', () => {
    const plan = planRemoval(inventory());
    assert.deepEqual(plan.actions, []);
    assert.equal(plan.blocked, false);
  });

  test('removes exactly the recorded objects, deny ACE first and the account before the group, and the observed token', () => {
    const plan = planRemoval(applied());
    assert.deepEqual(plan.actions.map((a) => [a.kind, a.target]), [
      ['remove-deny-ace', REPO],
      ...PFILES.map((p) => ['remove-file-deny', p]),
      ['remove-root-attributes', 'C:\\td-eval'],
      ['remove-root-attributes', 'C:\\td-eval\\work'],
      ['remove-folder', 'C:\\td-eval\\runtime'],
      ['remove-folder', 'C:\\td-eval\\work'],
      ['remove-folder', 'C:\\td-eval'],
      ['remove-profile', 'C:\\Users\\td-eval'],
      ['remove-user', 'TESTPC\\td-eval'],
      ['remove-group', 'TESTPC\\td-eval-sandbox'],
      ['remove-file', 'C:\\Users\\dev\\AppData\\Local\\test-detective\\eval-account.xml'],
      ['remove-file', 'C:\\Users\\dev\\AppData\\Local\\test-detective\\eval-token.json'],
    ]);
    assert.deepEqual(plan.actions[0]!.ace, { path: REPO, sid: GROUP_SID, rights: RIGHTS.FULL_CONTROL, inheritance: 3, propagation: 0 });
  });

  test('restartable: records of objects that are already gone are cleared, so a resumed rollback empties the journal', () => {
    const resumed = planRemoval(applied((inv) => {
      inv.denyRoot.aces = inv.denyRoot.aces.slice(1);
      inv.sandbox.runtime = pathInv('C:\\td-eval\\runtime', [], false);
      inv.sandbox.work = pathInv('C:\\td-eval\\work', [], false);
      inv.account = missing('td-eval');
      inv.credentialFileExists = false;
      inv.tokenFileExists = false;
    }));
    assert.deepEqual(resumed.actions.map((a) => [a.kind, a.record ?? null, a.target]), [
      ['forget-record', 'deny-ace', REPO],
      ...PFILES.map((p) => ['remove-file-deny', null, p]),
      ['remove-root-attributes', null, 'C:\\td-eval'],
      // The work folder is gone, and its ACE with it: only the record is cleared.
      ['forget-record', 'root-attributes', 'C:\\td-eval\\work'],
      ['forget-record', 'folder', 'C:\\td-eval\\runtime'],
      ['forget-record', 'folder', 'C:\\td-eval\\work'],
      ['remove-folder', null, 'C:\\td-eval'],
      ['forget-record', 'account', 'TESTPC\\td-eval'],
      ['remove-group', null, 'TESTPC\\td-eval-sandbox'],
      ['forget-record', 'credential', 'C:\\Users\\dev\\AppData\\Local\\test-detective\\eval-account.xml'],
    ]);
  });

  test('an ACE that no longer matches the recorded one is left alone; unrelated ACEs are never named', () => {
    const plan = planRemoval(applied((inv) => (inv.denyRoot.aces[0] = { ...inv.denyRoot.aces[0]!, rights: RIGHTS.READ_AND_EXECUTE })));
    assert.ok(!plan.actions.some((a) => a.kind === 'remove-deny-ace'));
    assert.ok(plan.actions.every((a) => a.kind !== 'remove-deny-ace' || a.ace!.sid === GROUP_SID));
  });

  test('a principal whose SID or description changed, links in the sandbox, another computer or another credential path stop the rollback', () => {
    assert.match(blockers(planRemoval(applied((inv) => (inv.account.sid = 'S-1-5-21-9-9-9-9')))).join(), /Not removing it/);
    assert.match(blockers(planRemoval(applied((inv) => (inv.group.description = 'changed')))).join(), /Not removing it/);
    assert.match(blockers(planRemoval(applied((inv) => (inv.sandbox.reparsePoints = 1)))).join(), /links/);
    assert.match(blockers(planRemoval(applied((inv) => (inv.state!.computer = 'OTHER')))).join(), /belongs to computer OTHER/);
    assert.match(blockers(planRemoval(applied((inv) => (inv.state!.credentialFile = 'C:\\elsewhere\\x.xml')))).join(), /not the configured one/);
  });
});

describe('verification after Apply', () => {
  test('the applied state with a staged runtime and an observed token passes every check', () => {
    const report = verifySetup(applied());
    assert.deepEqual(report.checks.filter((c) => !c.ok), []);
    assert.equal(report.ok, true);
  });

  test('a missing deny ACE, a writable runtime grant, an administrator account or an extra ACE fail', () => {
    assert.deepEqual(failed(applied((inv) => (inv.denyRoot.aces = inv.denyRoot.aces.slice(1)))), ['deny-ace', 'deny-root-blocked']);
    assert.deepEqual(failed(applied((inv) => (inv.sandbox.runtime.aces.at(-1)!.rights = 0x1301bf))), ['folder:runtime']);
    assert.deepEqual(failed(applied((inv) => inv.account.memberships.push(ADMINISTRATORS_SID))), ['account-standard']);
    assert.deepEqual(failed(applied((inv) => inv.sandbox.work.aces.push(users(false)))), ['folder:work']);
    assert.deepEqual(failed(applied((inv) => (inv.credentialUserName = null))), ['credential']);
  });

  test('I2: the deny must be effective on every inheriting item, however Windows represents the inherited copy', () => {
    // Propagation stopped part-way: one subtree still carries only the inherited allows.
    const stopped = applied((inv) => inv.childScan.shapes.push(shape(true, [users(), authUsers()], 37), shape(false, [users(true, 0)], 120)));
    assert.deepEqual(failed(stopped), ['deny-propagated']);
    assert.match(verifySetup(stopped).checks.find((c) => c.id === 'deny-propagated')!.detail, /not effective on 37 folders.*not effective on 120 files/);
    // The same deny split by Windows into an inherit-only part and a part for the item itself: still effective.
    const split = applied((inv) => inv.childScan.shapes.push(shape(true, [groupAce('Deny', RIGHTS.FULL_CONTROL, true, 0), groupAce('Deny', RIGHTS.GENERIC_ALL, true, FULL3, PROPAGATE.INHERIT_ONLY), users(), authUsers()], 5)));
    assert.deepEqual(failed(split), []);
    // A folder whose own deny copy lost its inheritance flags stops the deny below it.
    const flat = applied((inv) => inv.childScan.shapes.push(shape(true, [groupAce('Deny', RIGHTS.FULL_CONTROL, true, 0), users(), authUsers()], 2)));
    assert.deepEqual(failed(flat), ['deny-propagated']);
    // An explicit allow (canonically ahead of every inherited ACE) both defeats the deny and is a structural finding.
    assert.deepEqual(failed(applied((inv) => inv.childScan.shapes.push(shape(false, [users(false, 0), ...deniedChildren()[1]!.aces], 1)))), ['deny-propagated', 'acl-scan']);
    assert.deepEqual(failed(applied((inv) => (inv.childScan.errors = 1))), ['deny-propagated', 'acl-scan'], 'an incomplete scan never passes');
    assert.deepEqual(failed(applied((inv) => (inv.childScan.truncated = true))), ['deny-propagated', 'acl-scan']);
  });

  test('I3: verification requires the observed token: present, of this account, holding the group, without Administrators', () => {
    assert.deepEqual(failed(applied((inv) => ((inv.observedTokenJson = null), (inv.tokenFileExists = false)))), ['token-observed']);
    assert.match(verifySetup(applied((inv) => ((inv.observedTokenJson = null), (inv.tokenFileExists = false)))).checks.find((c) => c.id === 'token-observed')!.detail, /run check --account/);
    assert.deepEqual(failed(applied((inv) => (inv.observedTokenJson = '{not json'))), ['token-observed']);
    assert.deepEqual(failed(applied((inv) => (inv.observedTokenJson = JSON.stringify({ ...TOKEN, groups: TOKEN.groups.filter((g) => g.sid !== GROUP_SID) })))), ['token-observed']);
    assert.deepEqual(failed(applied((inv) => (inv.observedTokenJson = JSON.stringify({ ...TOKEN, groups: [...TOKEN.groups, { name: 'BUILTIN\\Administrators', sid: ADMINISTRATORS_SID }] })))), ['token-observed']);
  });

  test('I11: the staged runtime must inherit group read only: no explicit ACEs, no protected items, no write, trusted owners', () => {
    const runtimeFiles = (aces: Ace[], edit: Partial<AclShape> = {}) => applied((inv) => inv.sandbox.runtimeScan.shapes.push(shape(false, aces, 1, edit)));
    const inheritedRead = groupAce('Allow', RIGHTS.READ_AND_EXECUTE, true, 0);
    assert.deepEqual(failed(runtimeFiles([inheritedRead, groupAce('Allow', RIGHTS.READ_AND_EXECUTE, false, 0)])), ['runtime-acl'], 'explicit ACE');
    assert.deepEqual(failed(runtimeFiles([inheritedRead], { protected: true })), ['runtime-acl'], 'protected');
    assert.deepEqual(failed(runtimeFiles([groupAce('Allow', 0x1301bf, true, 0)])), ['runtime-acl'], 'writable');
    assert.deepEqual(failed(runtimeFiles([inheritedRead, users(true, 0), authUsers(0)])), ['runtime-acl'], 'inherited Users/Authenticated Users Modify (a copy that inherited from C:\\)');
    assert.deepEqual(failed(runtimeFiles([inheritedRead], { owner: ACCOUNT_SID })), ['runtime-acl'], 'owned by the account');
    assert.deepEqual(failed(runtimeFiles([])), ['runtime-acl'], 'not readable by the account');
    assert.deepEqual(failed(applied((inv) => (inv.sandbox.runtimeScan.reparsePoints = [{ path: 'C:\\td-eval\\runtime\\l', target: 'C:\\GIT' }]))), ['runtime-acl']);
    assert.deepEqual(failed(applied((inv) => (inv.sandbox.runtimeScan = scan('C:\\td-eval\\runtime', [])))), [], 'an empty runtime (nothing staged yet) is consistent');
  });
});

describe('R4b Step 1D.2E: the repository is the deny root, the same one in every mode', () => {
  test('denyRootFor gives the repository itself (drive letter upper-case); a drive root or a relative-to-nothing path is refused', () => {
    assert.equal(denyRootFor('C:\\GIT\\test-detective'), 'C:\\GIT\\test-detective');
    assert.equal(denyRootFor('c:\\GIT\\test-detective\\'), 'C:\\GIT\\test-detective');
    assert.equal(denyRootFor('C:\\test-detective'), 'C:\\test-detective');
    for (const bad of ['C:\\', 'D:\\\\', '\\\\server\\share\\repo', '\\\\?\\C:\\GIT\\test-detective']) assert.throws(() => denyRootFor(bad), /folder on a drive path/, bad);
  });

  test('another deny root, another spelling, a drive root, a link on the path or an inventory of another folder blocks Plan and Remove and fails Verify', () => {
    const cases: [string, (inv: Inventory) => void, RegExp][] = [
      ['the old C:\\GIT scope', (inv) => (inv.config.denyRoot = inv.denyRoot.path = inv.childScan.root = 'C:\\GIT'), /not the protected repository C:\\GIT\\test-detective/],
      ['another spelling', (inv) => (inv.config.denyRoot = inv.denyRoot.path = inv.childScan.root = 'C:\\git\\test-detective'), /not the protected repository/],
      ['a drive root', (inv) => (inv.config.repoRoot = inv.config.denyRoot = inv.denyRoot.path = inv.childScan.root = 'C:\\'), /never a deny root/],
      ['a junction on the path', (inv) => (inv.denyRootLinks = ['C:\\GIT']), /reached through a link \(C:\\GIT\)/],
      ['an inventory of another folder', (inv) => (inv.childScan.root = 'C:\\GIT'), /The inventory describes/],
    ];
    for (const [name, edit, message] of cases) {
      assert.match(blockers(planSetup(inventory(edit))).join(), message, `plan: ${name}`);
      assert.match(blockers(planRemoval(applied(edit))).join(), message, `remove: ${name}`);
      assert.ok(failed(applied(edit)).includes('deny-root-identity'), `verify: ${name}`);
    }
    assert.deepEqual(blockers(planSetup(inventory())), [], 'the repository itself in its on-disk spelling plans cleanly');
  });

  test('the runtime, the workspaces and the private state keep their own boundaries under the narrower deny', () => {
    const plan = planSetup(inventory());
    const folders = plan.actions.filter((a) => a.kind === 'create-folder');
    assert.deepEqual(folders.map((a) => [a.target, a.grantGroupRead]), [['C:\\td-eval', false], ['C:\\td-eval\\runtime', true], ['C:\\td-eval\\work', false]]);
    for (const p of [...folders.map((a) => a.target), inventory().config.credentialFile, inventory().config.stateFile, inventory().config.tokenFile]) assert.ok(!isWithin(p, REPO) && !isWithin(p, 'C:\\GIT'), `${p} is outside the repository and the folder next to it`);
    assert.match(blockers(planSetup(inventory((inv) => inv.privateRoots[1]!.aces.push(users())))).join(), /\.claude is readable by the evaluation account/, '~/.claude (transcripts with answers) must still be private');
    assert.deepEqual(failed(applied((inv) => inv.sandbox.runtimeScan.shapes.push(shape(false, [groupAce('Allow', 0x1301bf, true, 0)], 1)))), ['runtime-acl'], 'the runtime ACL is still verified');
  });

  test('Remove only touches an ACE recorded on the repository; one recorded elsewhere (the old C:\\GIT design) is left for a person', () => {
    const plan = planRemoval(applied((inv) => (inv.state!.denyAces = [{ path: 'C:\\GIT', sid: GROUP_SID, rights: RIGHTS.FULL_CONTROL, inheritance: 3, propagation: 0 }])));
    assert.match(blockers(plan).join(), /The recorded ACE is on C:\\GIT, not on the protected repository C:\\GIT\\test-detective/);
    assert.deepEqual(plan.actions, []);
    const interrupted = planSetup(inventory((inv) => (inv.state = { ...emptyState(), group: { name: 'td-eval-sandbox', sid: GROUP_SID, nonce: G_NONCE }, pending: pending('add-deny-ace', 'C:\\GIT') })));
    assert.match(blockers(interrupted).join(), /interrupted deny ACE was for C:\\GIT, not the protected repository/);
  });
});

describe('R4b Step 1D.2E: copies of the answers next to the repository block installation', () => {
  const sibling = (edit: Partial<SiblingScan>) => inventory((inv) => (inv.siblingScan = cleanSiblings(edit)));
  const siblingBlockers = (inv: Inventory) => blockers(planSetup(inv)).filter((b) => !/already exists/.test(b));

  test('a clean folder next to the repository plans cleanly and says it is local discovery only', () => {
    const plan = planSetup(inventory());
    assert.equal(plan.blocked, false);
    assert.match(plan.findings.find((f) => f.topic === 'sibling-copies')!.message, /Searched 5000 items under C:\\GIT .*local discovery safeguard only, not proof that no copy exists elsewhere/);
    assert.deepEqual(failed(applied()), []);
  });

  test('a truth.json or an evals\\scenarios folder outside the repository blocks; Verify fails; a rollback is never blocked by it', () => {
    const truth = sibling({ truthFiles: ['C:\\GIT\\backup\\evals\\scenarios\\S13\\truth.json'] });
    assert.match(siblingBlockers(truth).join(), /truth\.json outside the protected repository: C:\\GIT\\backup\\evals\\scenarios\\S13\\truth\.json/);
    assert.deepEqual(planSetup(truth).actions, [], 'nothing is planned while blocked');
    assert.match(siblingBlockers(sibling({ truthFiles: ['C:\\GIT\\notes\\truth.json'] })).join(), /truth\.json outside/, 'any truth.json counts: its contents are never read to decide');
    assert.match(siblingBlockers(sibling({ scenarioDirs: ['C:\\GIT\\old-copy\\evals\\scenarios'] })).join(), /evals\\scenarios folders outside the protected repository/);
    assert.ok(failed(applied((inv) => (inv.siblingScan = cleanSiblings({ truthFiles: ['C:\\GIT\\x\\truth.json'] })))).includes('sibling-copies'));
    assert.deepEqual(blockers(planRemoval(applied((inv) => (inv.siblingScan = cleanSiblings({ truthFiles: ['C:\\GIT\\x\\truth.json'] }))))), [], 'the rollback stays possible');
  });

  test('a clone is recognized by any spelling of a remote of the repository, or by the repository path itself; other repositories are not', () => {
    const clone = (remote: string) => siblingBlockers(sibling({ gitDirs: [{ path: 'C:\\GIT\\copy\\.git', remotes: [remote], configRead: true }] }));
    for (const remote of [REMOTE, 'git@github.com:nativosa/test-detective.git', 'https://github.com/NativOsa/test-detective/', 'ssh://git@github.com/nativosa/test-detective', 'https://github.com/nativosa/test-detective.git?x=1', 'C:/GIT/test-detective', 'C:\\GIT\\test-detective\\.git', '/c/GIT/test-detective', 'file:///C:/GIT/test-detective']) {
      assert.match(clone(remote).join(), /Clones of C:\\GIT\\test-detective outside it: C:\\GIT\\copy\\\.git/, remote);
    }
    assert.match(siblingBlockers(sibling({ gitDirs: [{ path: 'C:\\GIT\\mirror.git', remotes: [REMOTE], configRead: true }] })).join(), /Clones .*mirror\.git/, 'a bare mirror (no working tree) too');
    for (const remote of ['https://github.com/nativosa/test-detective-other.git', 'https://github.com/someone/test-detective.git', 'C:/GIT/test-detective-2']) assert.deepEqual(clone(remote), [], remote);
    assert.equal(normalizeRemote('https://user:token@GitHub.com/a/b.git/'), 'github.com/a/b');
    assert.equal(normalizeRemote('git@github.com:a/b.git'), 'github.com/a/b');
    assert.equal(normalizeRemote('C:\\GIT\\Repo\\'), 'c:\\git\\repo');
  });

  test('worktrees and submodules of the repository outside it block; its own worktrees inside it, and other repositories\' .git files, do not', () => {
    assert.match(siblingBlockers(sibling({ gitLinks: [{ path: 'C:\\GIT\\wt\\.git', target: 'C:\\GIT\\test-detective\\.git\\worktrees\\wt' }] })).join(), /\.git files outside the protected repository that lead into its history/);
    assert.match(siblingBlockers(sibling({ gitLinks: [{ path: 'C:\\GIT\\wt\\.git', target: 'C:/GIT/test-detective/.git/modules/x' }] })).join(), /lead into its history/, 'forward slashes as git writes them');
    assert.match(siblingBlockers(sibling({ gitLinks: [{ path: 'C:\\GIT\\wt\\.git', target: null }] })).join(), /can't be read: C:\\GIT\\wt\\\.git -> \?/);
    assert.deepEqual(siblingBlockers(sibling({ gitLinks: [{ path: 'C:\\GIT\\other-repo\\sub\\.git', target: 'C:\\GIT\\other-repo\\.git\\modules\\sub' }] })), []);
    assert.match(siblingBlockers(inventory((inv) => (inv.protectedRepo.worktrees = ['D:\\work\\td-wt']))).join(), /Linked worktrees of C:\\GIT\\test-detective outside the deny root: D:\\work\\td-wt/, 'registered worktrees anywhere on the machine');
    assert.match(siblingBlockers(inventory((inv) => (inv.protectedRepo.worktrees = [null]))).join(), /unreadable gitdir/);
    assert.deepEqual(siblingBlockers(inventory((inv) => (inv.protectedRepo.worktrees = ['C:\\GIT\\test-detective\\.work\\wt']))), []);
    assert.match(siblingBlockers(inventory((inv) => (inv.protectedRepo.git = 'file'))).join(), /is a file \(a linked worktree or submodule\): its history lives outside the deny root/);
    assert.match(siblingBlockers(inventory((inv) => (inv.protectedRepo.alternates = true))).join(), /alternates exists/);
    assert.match(siblingBlockers(inventory((inv) => (inv.protectedRepo.remotes = []))).join(), /has no remote, so clones of it next to it can't be recognized/);
  });

  test('fail closed: nothing searched, unlistable folders, a cut list, an unreadable git config, a link out of the searched folder or another searched folder never pass as "no copies"', () => {
    const cases: [Partial<SiblingScan>, RegExp][] = [
      [{ root: null, skipped: 'the repository sits directly under a drive root' }, /were not searched for copies: the repository sits directly under a drive root/],
      [{ errors: 2 }, /2 folders under C:\\GIT could not be listed; copies there are unknown/],
      [{ truncated: true }, /found more entries than it lists/],
      [{ gitDirs: [{ path: 'C:\\GIT\\locked\\.git', remotes: [], configRead: false }] }, /config couldn't be read \(a clone can't be ruled out\)/],
      [{ reparsePoints: [{ path: 'C:\\GIT\\elsewhere', target: 'D:\\backup' }] }, /lead out of the searched folder .*D:\\backup/],
      [{ reparsePoints: [{ path: 'C:\\GIT\\x\\l', target: null }] }, /lead out of the searched folder/],
      [{ root: 'C:\\Other' }, /searched C:\\Other, not C:\\GIT/],
    ];
    for (const [edit, message] of cases) {
      const inv = sibling(edit);
      assert.match(siblingBlockers(inv).join(), message, JSON.stringify(edit));
      assert.ok(failed(applied((a) => (a.siblingScan = inv.siblingScan))).includes('sibling-copies'), JSON.stringify(edit));
    }
    for (const target of ['C:\\GIT\\other-repo', 'C:\\GIT\\test-detective', '..\\other-repo']) {
      assert.deepEqual(siblingBlockers(sibling({ reparsePoints: [{ path: 'C:\\GIT\\x\\l', target }] })), [], `a link to ${target} stays inside what is searched or denied`);
    }
    assert.ok(isWithin('\\\\?\\C:\\GIT\\Test-Detective\\.git\\x', 'C:\\GIT\\test-detective'));
    assert.ok(!isWithin('C:\\GIT\\test-detective-2', 'C:\\GIT\\test-detective'), 'a prefix is not containment');
  });

  test('sensitive-looking files next to the repository: readable or undecided ones warn at planning and fail Verify (so nothing launches); denied ones pass', () => {
    const file = (aces: Ace[], edit: Partial<PathInventory> = {}) => ({ ...pathInv('C:\\GIT\\other-repo\\.env.local', aces), ...edit });
    const readable = cleanSiblings({ sensitiveFiles: [file([admins, system, users(true, 0), authUsers(0)])] });
    const plan = planSetup(inventory((inv) => (inv.siblingScan = readable)));
    assert.equal(plan.blocked, false, 'installing the account launches nothing');
    assert.match(plan.findings.find((f) => f.topic === 'sensitive-files')!.message, /could read sensitive-looking files next to the repository, or a review is stale: C:\\GIT\\other-repo\\\.env\.local \(BUILTIN\\Users: Allow ReadAndExecute/);
    assert.deepEqual(failed(applied((inv) => (inv.siblingScan = readable))), ['sensitive-files']);
    const denied = cleanSiblings({ sensitiveFiles: [file([groupAce('Deny', RIGHTS.FULL_CONTROL, false, 0), admins, system, users(true, 0), authUsers(0)])] });
    assert.deepEqual(failed(applied((inv) => (inv.siblingScan = denied))), []);
    const ownerOnly = cleanSiblings({ sensitiveFiles: [file([{ ...dev, inherited: false, inheritance: 0 }, { ...system, inherited: false, inheritance: 0 }], { protected: true })] });
    assert.deepEqual(failed(applied((inv) => (inv.siblingScan = ownerOnly))), [], 'a file only the developer and SYSTEM can read');
    assert.deepEqual(failed(applied((inv) => (inv.siblingScan = cleanSiblings({ sensitiveFiles: [file([], { protected: null, owner: null, ownerSid: null })] })))), ['sensitive-files'], 'an unreadable ACL is undecided');
    const helper = ace('TESTPC\\helpers', 'S-1-5-21-1-2-3-4444', 'Allow', RIGHTS.READ_AND_EXECUTE, false, 0);
    assert.deepEqual(failed(applied((inv) => (inv.siblingScan = cleanSiblings({ sensitiveFiles: [file([helper])] })))), ['sensitive-files'], 'a grant to an unclassified principal is undecided');
  });
});

describe('R4b Step 1D.2F: a targeted deny on each listed file', () => {
  const planWith = (edit: (inv: Inventory) => void) => planSetup(inventory(edit));
  const fileBlockers = (plan: Plan) => blockers(plan).filter((b) => !/already exists/.test(b));
  const editFile = (i: number, edit: Partial<ProtectedFile>) => (inv: Inventory) => Object.assign(inv.protectedFiles.files[i]!, edit);

  test('one journaled add-file-deny per listed file, after the repository deny; every path and file identity is in the reviewed hash; the other operations are unchanged', () => {
    const plan = planSetup(inventory());
    const denies = plan.actions.filter((a) => a.kind === 'add-file-deny');
    assert.deepEqual(denies.map((a) => [a.target, a.fileId, a.group, a.requiresElevation]), PFILES.map((p, i) => [p, fileIdOf(i), `${PC}\\td-eval-sandbox`, false]));
    for (const a of denies) assert.match(a.description, /Add one explicit Deny FullControl ACE for TESTPC\\td-eval-sandbox to the file .* only \(no inheritance; file identity [0-9a-f-]+\)\. The file's contents are never opened; every existing ACE stays\./);
    assert.deepEqual(kinds(plan).filter((k) => k !== 'add-file-deny'), ['create-group', 'create-user', 'add-member', 'add-member', 'add-deny-ace', 'create-folder', 'create-folder', 'create-folder', 'add-root-attributes', 'add-root-attributes'], 'account, group, repository and folder operations as before, plus the root-attributes ACEs on the root and the work folder');
    assert.equal(plan.actions.find((a) => a.kind === 'add-deny-ace')!.target, REPO);
    assert.notEqual(planWith(editFile(2, { fileId: '0000abcd-9999999999999999' })).sha256, plan.sha256, 'a replaced file changes the hash');
    assert.notEqual(planWith((inv) => (inv.protectedFiles.listJson = listJson(PFILES.slice(0, 4)))).sha256, plan.sha256, 'a shorter list changes the hash');
  });

  test('fails closed on the list: missing, not JSON, wrong shape, empty, duplicated, too long, or naming a file inside the repository', () => {
    const cases: [(inv: Inventory) => void, RegExp][] = [
      [(inv) => (inv.protectedFiles.listJson = null), /eval-protected-files\.json does not exist/],
      [(inv) => (inv.protectedFiles.listJson = '{not json'), /is not valid JSON/],
      [(inv) => (inv.protectedFiles.listJson = JSON.stringify({ schema: 2, files: PFILES })), /is not a valid list/],
      [(inv) => (inv.protectedFiles.listJson = listJson([])), /is not a valid list/],
      [(inv) => (inv.protectedFiles.listJson = listJson([PFILES[0], PFILES[0]!.toUpperCase()])), /twice/],
      [(inv) => (inv.protectedFiles.listJson = listJson(Array.from({ length: 21 }, (_, i) => `C:\\GIT\\x\\f${i}`))), /more than 20: targeted protection, not a blanket change/],
      [(inv) => ((inv.protectedFiles.listJson = listJson([`${REPO}\\evals\\x.json`])), inv.protectedFiles.files.push(pfile(`${REPO}\\evals\\x.json`, 7))), /inside the protected repository or the sandbox root/],
    ];
    for (const [edit, message] of cases) {
      const plan = planWith(edit);
      assert.match(fileBlockers(plan).join(), message);
      assert.deepEqual(plan.actions, [], 'nothing at all is planned');
      assert.ok(failed(applied(edit)).includes('file-denies'));
    }
  });

  test('refuses a missing file, a folder, a symlink, a path through a junction, an alias spelling, hard links, an unreadable identity or ACL, or an account-owned or account-granted file; one bad file blocks the whole plan', () => {
    const cases: [Partial<ProtectedFile>, RegExp][] = [
      [{ exists: false }, /it does not exist/],
      [{ isFile: false }, /it is not a file/],
      [{ reparse: true }, /it is a link \(symlink or other reparse point\)/],
      [{ linkComponents: ['C:\\GIT\\gamma'] }, /its path goes through a link \(C:\\GIT\\gamma\)/],
      [{ canonical: 'C:\\GIT\\gamma\\GOOGLE~1.JSO' }, /listed under another spelling than its own/],
      [{ canonical: null }, /on-disk spelling could not be resolved/],
      [{ links: 2 }, /it has 2 names \(hard links\)/],
      [{ fileId: null }, /file identity could not be read/],
      [{ acl: { ...pathInv(PFILES[2]!, []), protected: null } }, /its ACL could not be read/],
      [{ acl: pathInv(PFILES[2]!, inheritedFileAces(), true, false, 'S-1-5-11') }, /owned by S-1-5-11, an identity of the evaluation account/],
      [{ acl: pathInv(PFILES[2]!, [users(false, 0), ...inheritedFileAces()]) }, /explicit allow for the evaluation account \(BUILTIN\\Users\)/],
    ];
    for (const [edit, message] of cases) {
      const plan = planWith(editFile(2, edit));
      assert.match(fileBlockers(plan).join(), new RegExp(`Cannot protect ${PFILES[2]!.replaceAll('\\', '\\\\').replaceAll('.', '\\.')}: .*${message.source}`), JSON.stringify(edit));
      assert.deepEqual(plan.actions, [], `${JSON.stringify(edit)}: no partial protection`);
    }
    assert.match(fileBlockers(planWith((inv) => inv.protectedFiles.files.pop())).join(), /Cannot protect .*debug\.keystore: it was not inventoried/);
  });

  test('a pre-existing unrelated deny ACE stays: the plan adds only its own ACE, Verify passes, and Remove takes out exactly the recorded one', () => {
    const unrelated = ace('Everyone', 'S-1-1-0', 'Deny', RIGHTS.WRITE_DATA, false, 0);
    const before = planWith((inv) => (inv.protectedFiles.files[0]!.acl.aces = [unrelated, ...inheritedFileAces()]));
    assert.equal(before.blocked, false);
    assert.ok(before.actions.some((a) => a.kind === 'add-file-deny' && a.target === PFILES[0]));
    const after = applied((inv) => (inv.protectedFiles.files[0]!.acl.aces = [fileDeny(), unrelated, ...inheritedFileAces()]));
    assert.deepEqual(failed(after), []);
    const removal = planRemoval(after).actions.find((a) => a.kind === 'remove-file-deny' && a.target === PFILES[0])!;
    assert.deepEqual(removal.ace, fileRecord(0), 'the recorded group deny only, never the unrelated ACE');
    assert.match(fileBlockers(planWith((inv) => (inv.protectedFiles.files[1]!.acl.aces = [groupAce('Allow', RIGHTS.READ_AND_EXECUTE, false, 0), ...inheritedFileAces()]))).join(), /explicit allow for the evaluation account|another explicit ACE for TESTPC\\td-eval-sandbox/);
    assert.match(fileBlockers(planSetup(applied((inv) => (inv.protectedFiles.files[1]!.acl.aces = [groupAce('Deny', RIGHTS.WRITE_DATA, false, 0), ...inheritedFileAces()])))).join(), /another explicit ACE for TESTPC\\td-eval-sandbox; not changing it/, 'a deny of other rights is not ours');
  });

  test('Verify: every listed file must carry the recorded deny, on the same file, effective for read and write; a replaced file or a missing ACE fails', () => {
    assert.deepEqual(failed(applied()), []);
    assert.match(verifySetup(applied()).checks.find((c) => c.id === 'file-denies')!.detail, /5 listed files carry the recorded deny, on the same file, effective for read and write/);
    const missing = applied((inv) => (inv.protectedFiles.files[3]!.acl.aces = inheritedFileAces()));
    assert.deepEqual(failed(missing), ['file-denies']);
    assert.match(verifySetup(missing).checks.find((c) => c.id === 'file-denies')!.detail, /android\\app\\google-services\.json: the deny ACE is missing/);
    // Replaced after setup (an editor's save-by-rename, a restore): a new file inherits the folder's rules only.
    const replaced = applied((inv) => Object.assign(inv.protectedFiles.files[4]!, { fileId: '0000abcd-7777777777777777', acl: pathInv(PFILES[4]!, inheritedFileAces()) }));
    assert.deepEqual(failed(replaced), ['file-denies']);
    assert.match(verifySetup(replaced).checks.find((c) => c.id === 'file-denies')!.detail, /debug\.keystore: replaced after it was protected/);
    assert.match(blockers(planSetup(replaced)).join(), /debug\.keystore was replaced after it was protected .*run -Remove to clear the record, then apply again/);
    const copied = applied((inv) => (inv.protectedFiles.files[4]!.fileId = '0000abcd-7777777777777777'));
    assert.deepEqual(failed(copied), ['file-denies'], 'even with the ACE copied onto the new file');
    assert.deepEqual(failed(applied((inv) => (inv.state!.fileDenies = inv.state!.fileDenies.slice(1)))), ['file-denies'], 'an ACE this script did not record');
    assert.deepEqual(failed(applied((inv) => (inv.protectedFiles.listJson = null))), ['file-denies']);
  });

  test('the protected files also satisfy the sensitive-files check once denied', () => {
    const sensitive = (aces: Ace[]) => cleanSiblings({ sensitiveFiles: PFILES.map((p) => pathInv(p, aces)) });
    assert.deepEqual(failed(applied((inv) => (inv.siblingScan = sensitive([fileDeny(), ...inheritedFileAces()])))), []);
    assert.deepEqual(failed(applied((inv) => (inv.siblingScan = sensitive(inheritedFileAces())))), ['sensitive-files']);
  });

  test('an interrupted add-file-deny: applied -> adopted with the file identity; not applied -> planned again; no group -> discarded; an uninventoried file -> refused', () => {
    const groupOnly = (inv: Inventory) => {
      inv.group = { name: 'td-eval-sandbox', exists: true, sid: GROUP_SID, description: markerFor(G_NONCE), memberships: [], enabled: null, profilePath: null };
      inv.state = { ...emptyState(), group: { name: 'td-eval-sandbox', sid: GROUP_SID, nonce: G_NONCE }, pending: pending('add-file-deny', PFILES[1]!) };
    };
    const adopted = planSetup(inventory((inv) => (groupOnly(inv), (inv.protectedFiles.files[1]!.acl.aces = [fileDeny(), ...inheritedFileAces()]))));
    assert.equal(adopted.actions[0]!.kind, 'resolve-pending');
    assert.equal(adopted.actions[0]!.resolution, 'adopt');
    assert.deepEqual(adopted.actions[0]!.ace, fileRecord(1));
    assert.ok(!adopted.actions.some((a) => a.kind === 'add-file-deny' && a.target === PFILES[1]), 'not added twice');
    const redo = planSetup(inventory(groupOnly));
    assert.equal(redo.actions[0]!.resolution, 'discard');
    assert.ok(redo.actions.some((a) => a.kind === 'add-file-deny' && a.target === PFILES[1]), 'planned again');
    assert.equal(planSetup(inventory((inv) => (inv.state = { ...emptyState(), pending: pending('add-file-deny', PFILES[1]!) }))).actions[0]!.resolution, 'discard');
    assert.match(blockers(planSetup(inventory((inv) => (groupOnly(inv), inv.protectedFiles.files.splice(1, 1))))).join(), /interrupted file deny was for .*\.npmrc, which this run could not inventory/);
    const removal = planRemoval(inventory((inv) => (groupOnly(inv), (inv.protectedFiles.files[1]!.acl.aces = [fileDeny(), ...inheritedFileAces()]))));
    assert.deepEqual(kinds(removal).slice(0, 2), ['resolve-pending', 'remove-file-deny'], 'an interrupted apply is rolled back too');
  });

  test('restartable rollback: gone files, gone ACEs and replaced files clear their records; a replaced file carrying the same ACE, a link or an uninventoried record stops it; a resumed run removes the rest', () => {
    const forgets = (plan: Plan) => plan.actions.filter((a) => a.record === 'file-deny').map((a) => a.target);
    assert.deepEqual(forgets(planRemoval(applied((inv) => (inv.protectedFiles.files[0]!.exists = false)))), [PFILES[0]]);
    assert.deepEqual(forgets(planRemoval(applied((inv) => (inv.protectedFiles.files[1]!.acl.aces = inheritedFileAces())))), [PFILES[1]]);
    assert.deepEqual(forgets(planRemoval(applied((inv) => Object.assign(inv.protectedFiles.files[2]!, { fileId: '0000abcd-8888888888888888', acl: pathInv(PFILES[2]!, inheritedFileAces()) })))), [PFILES[2]]);
    assert.match(blockers(planRemoval(applied((inv) => (inv.protectedFiles.files[2]!.fileId = '0000abcd-8888888888888888')))).join(), /was replaced .* and the new file carries the same deny ACE; this script did not add it there/);
    assert.match(blockers(planRemoval(applied((inv) => (inv.protectedFiles.files[3]!.reparse = true)))).join(), /is now a link, reached through one/);
    assert.match(blockers(planRemoval(applied((inv) => inv.protectedFiles.files.pop()))).join(), /debug\.keystore is recorded as protected but was not inventoried/);
    const resumed = planRemoval(applied((inv) => {
      inv.state!.fileDenies = inv.state!.fileDenies.slice(2);
      for (const f of inv.protectedFiles.files.slice(0, 2)) f.acl.aces = inheritedFileAces();
    }));
    assert.deepEqual(resumed.actions.filter((a) => a.kind === 'remove-file-deny').map((a) => a.target), PFILES.slice(2));
    assert.equal(resumed.blocked, false);
    assert.equal(blockers(planRemoval(applied((inv) => (inv.protectedFiles.listJson = null)))).length, 0, 'a missing list never blocks a rollback');
  });

  test('a journal written before Step 1D.2F (no fileDenies) still parses; a recorded file that is no longer listed stops Apply', () => {
    const old: Record<string, unknown> = { ...emptyState() };
    delete old.fileDenies;
    assert.deepEqual(SetupStateSchema.parse(old).fileDenies, []);
    assert.match(blockers(planSetup(applied((inv) => (inv.protectedFiles.listJson = listJson(PFILES.slice(1)))))).join(), /\.env\.local is recorded as protected but is no longer listed; run -Remove first/);
  });
});

describe('R4b Step 1D.2F fix: a file reviewed as not sensitive (exact path, identity and fingerprint)', () => {
  const REVIEWED = 'C:\\GIT\\delta\\.npmrc';
  const OTHER = 'C:\\GIT\\epsilon\\.npmrc';
  const RID = '0000abcd-00000000000000aa';
  const SHA = 'a'.repeat(64);
  const entry = (edit: Partial<{ path: string; fileId: string; sha256: string }> = {}) => ({ path: REVIEWED, fileId: RID, sha256: SHA, ...edit });
  const found = (edit: Partial<ReviewedFile> = {}): ReviewedFile => ({ ...pfile(REVIEWED, 0), fileId: RID, sha256: SHA, ...edit });
  /** The reviewed .npmrc (and optionally another one) is readable through inherited rules, as on this machine. */
  const review = (entries: unknown[] = [entry()], files: ReviewedFile[] = [found()], sensitive: string[] = [REVIEWED]) => (inv: Inventory) => {
    inv.protectedFiles.listJson = JSON.stringify({ schema: 1, files: PFILES, reviewed: entries });
    inv.protectedFiles.reviewedFiles = files;
    inv.siblingScan = cleanSiblings({ sensitiveFiles: sensitive.map((p) => pathInv(p, inheritedFileAces())) });
  };
  const detail = (inv: Inventory) => verifySetup(inv).checks.find((c) => c.id === 'sensitive-files')!.detail;

  test('the exact reviewed file passes the sensitive-files check; the plan says so and gains no action (no permission is granted)', () => {
    assert.deepEqual(failed(applied(review())), []);
    assert.deepEqual(failed(applied(review([]))), ['sensitive-files'], 'without the review it is flagged, as before');
    const plan = planSetup(inventory(review()));
    assert.match(plan.findings.find((f) => f.topic === 'sensitive-files' && f.level === 'info')!.message, /Reviewed by the developer as not sensitive .*C:\\GIT\\delta\\\.npmrc\. This grants no permission/);
    assert.ok(!plan.findings.some((f) => f.topic === 'sensitive-files' && f.level === 'warning'));
    assert.equal(plan.sha256, planSetup(inventory()).sha256, 'same actions, same hash');
  });

  test('only that exact path: another .npmrc stays flagged, and an entry spelled differently does not match', () => {
    const both = applied(review([entry()], [found()], [REVIEWED, OTHER]));
    assert.deepEqual(failed(both), ['sensitive-files']);
    assert.match(detail(both), /C:\\GIT\\epsilon\\\.npmrc/);
    assert.doesNotMatch(detail(both), /delta/);
    const upper = REVIEWED.toUpperCase();
    const casing = applied(review([entry({ path: upper })], [found({ path: upper, canonical: REVIEWED })]));
    assert.deepEqual(failed(casing), ['sensitive-files']);
    assert.match(detail(casing), /stale review of C:\\GIT\\DELTA\\\.NPMRC: it is no longer one plain file under that exact path/);
  });

  test('a replaced, modified, missing, linked or unreadable file invalidates the review (fails closed, plan and Verify alike)', () => {
    const cases: [Partial<ReviewedFile>, RegExp][] = [
      [{ fileId: '0000abcd-00000000000000bb' }, /replaced since the review \(file identity changed\)/],
      [{ sha256: 'b'.repeat(64) }, /modified since the review \(fingerprint changed\)/],
      [{ exists: false }, /the file no longer exists/],
      [{ isFile: false }, /no longer one plain file/],
      [{ reparse: true }, /no longer one plain file/],
      [{ linkComponents: ['C:\\GIT\\delta'] }, /no longer one plain file/],
      [{ links: 2 }, /no longer one plain file/],
      [{ sha256: null }, /fingerprint could not be computed/],
    ];
    for (const [edit, message] of cases) {
      const inv = applied(review([entry()], [found(edit)]));
      assert.deepEqual(failed(inv), ['sensitive-files'], JSON.stringify(edit));
      assert.match(detail(inv), message, JSON.stringify(edit));
      const plan = planSetup(inventory(review([entry()], [found(edit)])));
      assert.match(plan.findings.find((f) => f.topic === 'sensitive-files' && f.level === 'warning')!.message, /stale review of C:\\GIT\\delta\\\.npmrc/, JSON.stringify(edit));
    }
    assert.match(detail(applied(review([entry()], []))), /stale review .*it was not inventoried/);
  });

  test('no wildcard, folder, repository, sandbox, private-folder or answer-file exception; a malformed or duplicated entry fails closed', () => {
    const invalid: [unknown[], RegExp][] = [
      [[entry({ path: 'C:\\GIT\\delta\\*.npmrc' })], /is not one exact file path/],
      [[entry({ path: 'C:\\GIT\\delta\\?npmrc' })], /is not one exact file path/],
      [[entry({ path: 'delta\\.npmrc' })], /is not one exact file path/],
      [[entry({ path: `${REPO}\\.npmrc` })], /can't be reviewed as not sensitive/],
      [[entry({ path: `${REPO}\\evals\\scenarios\\S01\\truth.json` })], /can't be reviewed as not sensitive/],
      [[entry({ path: 'C:\\GIT\\copy\\truth.json' })], /can't be reviewed as not sensitive/],
      [[entry({ path: 'C:\\td-eval\\runtime\\x.json' })], /can't be reviewed as not sensitive/],
      [[entry({ path: 'C:\\Users\\dev\\AppData\\Local\\test-detective\\eval-token.json' })], /can't be reviewed as not sensitive/],
      [[{ path: REVIEWED, fileId: RID }], /is not a valid list/],
      [[entry({ sha256: 'xyz' })], /is not a valid list/],
      [[entry(), entry()], /twice/],
    ];
    for (const [entries, message] of invalid) {
      const plan = planSetup(inventory(review(entries)));
      assert.match(blockers(plan).join(), message, JSON.stringify(entries));
      assert.deepEqual(plan.actions, [], 'nothing is planned');
      assert.ok(failed(applied(review(entries))).includes('file-denies'), 'Verify fails');
      assert.ok(failed(applied(review(entries))).includes('sensitive-files'), 'and the file stays flagged');
    }
    const folder = applied(review([entry({ path: 'C:\\GIT\\delta' })], [found({ path: 'C:\\GIT\\delta', canonical: 'C:\\GIT\\delta', isFile: false })], ['C:\\GIT\\delta\\.npmrc']));
    assert.deepEqual(failed(folder), ['sensitive-files'], 'a folder is never cleared, nor anything inside it');
  });

  test('the protected files stay mandatory: none of them can be reviewed away, and file-denies still requires each', () => {
    const plan = planSetup(inventory(review([entry({ path: PFILES[0] })], [found({ path: PFILES[0]!, canonical: PFILES[0]! })])));
    assert.match(blockers(plan).join(), /lists C:\\GIT\\alpha\\\.env\.local twice \(a protected file can't also be reviewed as not sensitive\)/);
    assert.deepEqual(failed(applied((inv) => (review()(inv), (inv.protectedFiles.files[0]!.acl.aces = inheritedFileAces())))), ['file-denies'], 'a review elsewhere never excuses a protected file');
  });

  test('Plan and Verify judge the review through the same function: a plan warning exactly when Verify fails the check', () => {
    const variants: ((inv: Inventory) => void)[] = [review(), review([]), review([entry()], [found({ sha256: 'c'.repeat(64) })]), review([entry()], [found()], [REVIEWED, OTHER]), () => {}];
    for (const v of variants) {
      const warns = planSetup(inventory(v)).findings.some((f) => f.topic === 'sensitive-files' && f.level === 'warning');
      assert.equal(warns, failed(applied(v)).includes('sensitive-files'));
    }
  });
});

describe('Step 1D.2G fix: the root-attributes ACE on the sandbox root', () => {
  /** The real installation as it stands: everything applied except the new root ACE. */
  const installedWithoutRootAce = (edit: (inv: Inventory) => void = () => {}) => applied((inv) => {
    inv.sandbox.root.aces = fullAces();
    inv.state!.rootAces = [workRecord()];
    edit(inv);
  });

  test('an existing installation gets exactly one action: the root-attributes ACE (no account, group, folder or other ACL change)', () => {
    const plan = planSetup(installedWithoutRootAce());
    assert.equal(plan.blocked, false, JSON.stringify(blockers(plan)));
    assert.deepEqual(plan.actions.map((a) => [a.kind, a.target, a.group, a.requiresElevation]), [['add-root-attributes', 'C:\\td-eval', GROUP_SID, false]]);
    assert.match(plan.actions[0]!.description, /only ReadAttributes and Synchronize \(0x100080\) on the folder C:\\td-eval itself, without inheritance/);
    assert.deepEqual(planSetup(applied()).actions, [], 'idempotent: nothing to do once applied and recorded');
    assert.equal(ROOT_ATTRIBUTES, 0x100080);
    // Neither list (0x1), read (0x1), write (0x2, 0x4), delete (0x10000, 0x40) nor any generic right.
    for (const bit of [0x1, 0x2, 0x4, 0x8, 0x10, 0x20, 0x40, 0x100, 0x10000, 0x20000, 0x40000, 0x80000, 0x10000000, 0x80000000]) assert.equal(ROOT_ATTRIBUTES & bit, 0, `0x${bit.toString(16)}`);
  });

  test('Verify requires exactly the recorded ACE on the root, and none on runtime or work', () => {
    assert.deepEqual(failed(applied()), []);
    const cases: [string, (inv: Inventory) => void, string[]][] = [
      ['missing', (inv) => (inv.sandbox.root.aces = fullAces()), ['folder:td-eval']],
      ['not recorded', (inv) => (inv.state!.rootAces = [workRecord()]), ['folder:td-eval']],
      ['inheritable', (inv) => (inv.sandbox.root.aces = [...fullAces(), groupAce('Allow', ROOT_ATTRIBUTES, false, FULL3)]), ['folder:td-eval']],
      ['broader rights', (inv) => (inv.sandbox.root.aces = [...fullAces(), groupAce('Allow', RIGHTS.READ_AND_EXECUTE, false, 0)]), ['folder:td-eval']],
      ['twice', (inv) => inv.sandbox.root.aces.push(rootAttributesAce()), ['folder:td-eval']],
      ['twice on work', (inv) => inv.sandbox.work.aces.push(rootAttributesAce()), ['folder:work']],
      ['on runtime as well', (inv) => inv.sandbox.runtime.aces.push(rootAttributesAce()), ['folder:runtime']],
      ['for someone else', (inv) => (inv.sandbox.root.aces = [...fullAces(), { ...rootAttributesAce(), sid: 'S-1-5-11', identity: 'NT AUTHORITY\\Authenticated Users' }]), ['folder:td-eval']],
    ];
    for (const [name, edit, expected] of cases) assert.deepEqual(failed(applied(edit)), expected, name);
  });

  test('unexpected root ACLs block: an unrecorded ACE, a recorded one that is gone, or any other grant', () => {
    assert.match(blockers(planSetup(installedWithoutRootAce((inv) => inv.sandbox.root.aces.push(rootAttributesAce())))).join(), /root-attributes ACE for TESTPC\\td-eval-sandbox that this script did not record/);
    assert.match(blockers(planSetup(installedWithoutRootAce((inv) => (inv.state!.rootAces = [rootRecord(), workRecord()])))).join(), /recorded for C:\\td-eval is gone; run -Remove/);
    for (const extra of [groupAce('Allow', RIGHTS.READ_AND_EXECUTE, false, 0), groupAce('Allow', ROOT_ATTRIBUTES, false, FULL3), users(false, 0)]) {
      const plan = planSetup(installedWithoutRootAce((inv) => inv.sandbox.root.aces.push(extra)));
      assert.match(blockers(plan).join(), /C:\\td-eval was created by this script but its ACL is no longer exactly the planned one/, JSON.stringify(extra));
      assert.deepEqual(plan.actions, []);
    }
  });

  test('an interrupted add-root-attributes is adopted when the exact ACE is there, planned again when not; the wrong root is refused', () => {
    const interrupted = (edit: (inv: Inventory) => void) => installedWithoutRootAce((inv) => {
      inv.state!.pending = pending('add-root-attributes', 'C:\\td-eval');
      edit(inv);
    });
    const adopted = planSetup(interrupted((inv) => inv.sandbox.root.aces.push(rootAttributesAce())));
    assert.deepEqual([adopted.actions[0]!.kind, adopted.actions[0]!.resolution, adopted.actions[0]!.ace], ['resolve-pending', 'adopt', rootRecord()]);
    assert.equal(adopted.actions.length, 1, 'adopted, nothing else to do');
    const redo = planSetup(interrupted(() => {}));
    assert.deepEqual(redo.actions.map((a) => [a.kind, a.resolution ?? null]), [['resolve-pending', 'discard'], ['add-root-attributes', null]]);
    assert.match(blockers(planSetup(installedWithoutRootAce((inv) => (inv.state!.pending = pending('add-root-attributes', 'D:\\elsewhere'))))).join(), /pass the same -SandboxRoot/);
  });

  test('Remove takes out exactly the recorded ACEs (root and work) first; an ACE already gone only clears the record; a record for another root blocks; old journals parse', () => {
    const plan = planRemoval(applied());
    const at = plan.actions.findIndex((a) => a.kind === 'remove-root-attributes');
    assert.deepEqual(plan.actions.filter((a) => a.kind === 'remove-root-attributes').map((a) => a.ace), [rootRecord(), workRecord()]);
    const last = plan.actions.map((a) => a.kind).lastIndexOf('remove-root-attributes');
    assert.ok(last < plan.actions.findIndex((a) => a.kind === 'remove-folder'), 'before the folders');
    assert.ok(at >= 0);
    assert.ok(planRemoval(applied((inv) => (inv.sandbox.root.aces = fullAces()))).actions.some((a) => a.kind === 'forget-record' && a.record === 'root-attributes'));
    assert.ok(!planRemoval(applied((inv) => (inv.sandbox.root.aces = [...fullAces(), groupAce('Allow', RIGHTS.READ_AND_EXECUTE, false, 0)]))).actions.some((a) => a.kind === 'remove-root-attributes' && a.target === 'C:\\td-eval'), 'never another ACE');
    assert.match(blockers(planRemoval(applied((inv) => (inv.state!.rootAces = [{ ...rootRecord(), path: 'D:\\td-eval' }])))).join(), /recorded on D:\\td-eval, not on this run's sandbox root/);
    const old: Record<string, unknown> = { ...emptyState() };
    delete old.rootAces;
    assert.deepEqual(SetupStateSchema.parse(old).rootAces, []);
  });
});

describe('R4b sandbox sessions: the root-attributes ACE on the work folder', () => {
  /** The installation as it stands after Step 1D.2G: the root ACE applied, the work ACE not yet. */
  const beforeWorkAce = (edit: (inv: Inventory) => void = () => {}) => applied((inv) => {
    inv.sandbox.work.aces = fullAces();
    inv.state!.rootAces = [rootRecord()];
    edit(inv);
  });

  test('the current installation gets exactly one action: the same ACE on C:\\td-eval\\work (no account, group, folder or other ACL change)', () => {
    const plan = planSetup(beforeWorkAce());
    assert.equal(plan.blocked, false, JSON.stringify(blockers(plan)));
    assert.deepEqual(plan.actions.map((a) => [a.kind, a.target, a.group, a.requiresElevation]), [['add-root-attributes', 'C:\\td-eval\\work', GROUP_SID, false]]);
    assert.match(plan.actions[0]!.description, /only ReadAttributes and Synchronize \(0x100080\) on the folder C:\\td-eval\\work itself, without inheritance, so Claude Code and the MCP server can resolve the per-run workspaces/);
  });

  test('Verify requires it, recorded; an unrecorded one blocks the plan; an interrupted add is adopted only when exactly there', () => {
    assert.deepEqual(failed(beforeWorkAce()), ['folder:work']);
    assert.deepEqual(failed(applied((inv) => (inv.state!.rootAces = [rootRecord()]))), ['folder:work'], 'present but not recorded');
    assert.match(blockers(planSetup(applied((inv) => (inv.state!.rootAces = [rootRecord()])))).join(), /C:\\td-eval\\work carries a root-attributes ACE .* that this script did not record/);
    const interrupted = (edit: (inv: Inventory) => void) => beforeWorkAce((inv) => {
      inv.state!.pending = pending('add-root-attributes', 'C:\\td-eval\\work');
      edit(inv);
    });
    const adopted = planSetup(interrupted((inv) => inv.sandbox.work.aces.push(rootAttributesAce())));
    assert.deepEqual([adopted.actions[0]!.kind, adopted.actions[0]!.resolution, adopted.actions[0]!.ace], ['resolve-pending', 'adopt', workRecord()]);
    assert.equal(adopted.actions.length, 1);
    assert.deepEqual(planSetup(interrupted(() => {})).actions.map((a) => [a.kind, a.resolution ?? null, a.target]), [['resolve-pending', 'discard', 'C:\\td-eval\\work'], ['add-root-attributes', null, 'C:\\td-eval\\work']]);
    assert.match(blockers(planSetup(beforeWorkAce((inv) => (inv.state!.pending = pending('add-root-attributes', 'C:\\td-eval\\runtime'))))).join(), /pass the same -SandboxRoot/, 'never runtime');
  });
});

describe('setup.ps1 never changes anything without -Apply/-Remove and the reviewed hash', () => {
  const script = readFileSync(SETUP_SCRIPT, 'utf8');
  // Commands and .NET calls that persist a change (in-memory ACL objects are not listed).
  const MUTATORS =
    /\b(New-LocalUser|New-LocalGroup|Add-LocalGroupMember|Remove-LocalGroupMember|Set-LocalUser|Set-LocalGroup|Enable-LocalUser|Disable-LocalUser|Remove-LocalUser|Remove-LocalGroup|Remove-CimInstance|Set-CimInstance|Export-Clixml|Set-Acl|SetAccessControl|Set-Content|Add-Content|Clear-Content|Out-File|New-Item|Remove-Item|Rename-Item|Move-Item|Copy-Item|Set-ItemProperty|New-ItemProperty|Remove-ItemProperty|icacls|takeown|cacls|net(\.exe)?\s+(user|localgroup)|CreateDirectory|WriteAllText|WriteAllBytes|AppendAllText|File\]::(Replace|Move|Delete|Copy)|Directory\]::(Move|Delete)|Start-Process|Invoke-Item|reg(\.exe)?\s+(add|delete)|Set-ExecutionPolicy)\b/;
  const ALLOWED_FUNCTIONS = new Set(['Invoke-SetupAction', 'Invoke-RemovalAction', 'Save-State']);
  const lines = script.split(/\r?\n/);

  test('every mutating command sits inside the action functions or the WhatIf-guarded state cleanup', () => {
    let current: string | null = null;
    const outside: string[] = [];
    for (const line of lines) {
      const fn = /^function ([\w-]+)/.exec(line);
      if (fn) current = fn[1]!;
      else if (/^\S/.test(line) && !line.startsWith('}')) current = null;
      if (line.trimStart().startsWith('#') || !MUTATORS.test(line)) continue;
      if (current && ALLOWED_FUNCTIONS.has(current)) continue;
      outside.push(line.trim());
    }
    assert.deepEqual(outside, ['Remove-Item -LiteralPath $StateFile -Force']);
    const at = lines.findIndex((l) => l.trim() === outside[0]);
    assert.match(lines[at - 1]!, /^if \(-not \$WhatIfPreference -and \$Mode -eq 'remove'/, 'only after a real removal emptied the state');
  });

  test('the action functions and journal writes run only inside ShouldProcess, after the hash and elevation checks; intent is journaled first', () => {
    const calls = [...script.matchAll(/^(.*)\b(Invoke-SetupAction|Invoke-RemovalAction) \$action/gm)];
    assert.equal(calls.length, 1);
    const at = script.indexOf(calls[0]![0]);
    const before = script.slice(0, at);
    const gate = before.lastIndexOf('$PSCmdlet.ShouldProcess(');
    assert.ok(gate > before.lastIndexOf('if ($PlanSha256 -ne $result.sha256)'));
    assert.ok(before.includes('if ($result.blocked) { exit 2 }') && before.includes("if ($Mode -eq 'plan') { exit 0 }"));
    assert.match(script, /SupportsShouldProcess = \$true/);
    const mainStart = script.indexOf('# Main\n') >= 0 ? script.indexOf('# Main\n') : script.indexOf('# Main\r\n');
    const mainSaves = [...script.slice(mainStart).matchAll(/Save-State \$state/g)].map((m) => mainStart + m.index!);
    assert.equal(mainSaves.length, 2);
    assert.ok(mainSaves.every((i) => i > gate), 'the journal is written only for an approved change');
    assert.ok(mainSaves[0]! < at && mainSaves[1]! > at, 'pending before the change, confirmed after it');
    assert.match(script.slice(gate, at), /\$state\.pending = \[ordered\]@\{ kind = \$action\.kind/);
  });

  test('state writes are atomic, folders are created with their ACL in one call, application files have fixed paths', () => {
    assert.match(script, /WriteAllText\(\$tmp, .*\[System\.IO\.File\]::Replace\(\$tmp, \$StateFile, \[NullString\]::Value\)/s);
    assert.doesNotMatch(script, /::Replace\([^)]*\$null\)/, 'never $null for a .NET string parameter (Windows PowerShell 5.1 passes "")');
    assert.match(script, /\[System\.IO\.Directory\]::CreateDirectory\(\$Action\.target, \(New-FolderSecurity/);
    assert.match(script, /Add-LocalGroupMember -SID \$groupSid -Member \$user \}/, 'the LocalUser object itself, never its SecurityIdentifier (PowerShell 5.1 cannot convert it)');
    assert.doesNotMatch(script, /-Member \$\w+\.SID/);
    assert.doesNotMatch(script, /New-Item -ItemType Directory -Path \$Action\.target/);
    assert.doesNotMatch(script, /\[string\]\$(CredentialFile|StateFile|TokenFile)/, 'no parameter can redirect a write');
    assert.match(script, /\$Cli = Join-Path \$RepoRoot 'src\\eval\\sandbox\\setup-cli\.ts'/);
  });

  test('R4b Step 1D.2F: a file deny changes one file by one ACE without inheritance; protected files are opened for attributes and ACLs only, never for their contents', () => {
    assert.match(script, /FileSystemAccessRule\(\$sid, 'FullControl', 'None', 'None', 'Deny'\)/, 'no inheritance flags: nothing propagates');
    assert.match(script, /CreateFileW\(path, 0x80, 7, IntPtr\.Zero, 3, 0x00200000 \| 0x02000000/, 'FILE_READ_ATTRIBUTES only, links not followed');
    const body = (name: string) => {
      const start = script.indexOf(`function ${name}`);
      assert.ok(start >= 0, name);
      return script.slice(start, start + /\r?\n\}/.exec(script.slice(start))!.index);
    };
    for (const fn of ['Get-ProtectedFileInventory', 'Get-FileIdentity', 'Test-FileDenyAce']) assert.doesNotMatch(body(fn), /ReadAll|Get-Content|OpenRead|OpenText|StreamReader|Import-|Copy-Item|Get-FileHash/, fn);
    assert.deepEqual(body('Get-ProtectedFiles').match(/ReadAll\w*\(\$?\w+/g), ['ReadAllText($ProtectedListFile'], 'the only file read there is the private list');
    // Only a file reviewed as not sensitive is fingerprinted, never a protected file.
    assert.doesNotMatch(script, /Get-FileHash|HashAlgorithm/);
    assert.equal((script.match(/SHA256/g) ?? []).length, 1);
    assert.match(body('Get-ReviewedFingerprint'), /SHA256/);
    assert.deepEqual(script.match(/Get-ReviewedFingerprint \$\w+(\.\w+)?/g), ['Get-ReviewedFingerprint $r.path'], 'called once, on a reviewed entry');
    assert.match(body('Get-ProtectedFiles'), /foreach \(\$r in @\(\$list\.reviewed\)\)[\s\S]*Get-ReviewedFingerprint \$r\.path/);
    assert.match(script, /'add-file-deny' \{\s+# Only a file the reviewed list names/, 'the apply step re-checks the list, the file kind, its identity and its links');
  });

  test('no secret handling shortcuts: no plain-text secure strings, no Invoke-Expression, nothing printed from the password', () => {
    assert.doesNotMatch(script, /ConvertTo-SecureString|AsPlainText|Invoke-Expression|\biex\b|Write-Host|GetNetworkCredential/);
    assert.doesNotMatch(script, /\$secure[^\n]*(Write-|Out-|ConvertTo-Json|Set-Content)/);
    assert.doesNotMatch(script, /(Write-Output|Write-Error|Stop-Setup)[^\n]*\$(secure|credential|cred|stored)\b/i);
    assert.match(script, /\$credentialUser = \$stored\.UserName/, 'only the user name is read from the stored credential');
  });
});

describe('I4: the elevated planner entry point imports only the planner', () => {
  test('setup-cli.ts reaches setup-plan.ts, config.ts, zod and Node built-ins, nothing else (no SDK, live harness, scorer, truth or MCP code)', () => {
    const entry = path.join(REPO_ROOT, 'src', 'eval', 'sandbox', 'setup-cli.ts');
    const importsOf = (file: string) => [...readFileSync(file, 'utf8').matchAll(/^\s*import\s[^;]*?from\s+['"]([^'"]+)['"]/gms)].map((m) => m[1]!);
    const files = new Set<string>();
    const packages = new Set<string>();
    const visit = (file: string) => {
      if (files.has(file)) return;
      files.add(file);
      for (const spec of importsOf(file)) {
        if (spec.startsWith('.')) visit(path.resolve(path.dirname(file), spec));
        else packages.add(spec);
      }
    };
    visit(entry);
    assert.deepEqual([...files].map((f) => path.basename(f)).sort(), ['config.ts', 'setup-cli.ts', 'setup-plan.ts']);
    assert.deepEqual([...packages].filter((p) => !p.startsWith('node:')), ['zod']);
    assert.doesNotMatch(readFileSync(SETUP_SCRIPT, 'utf8'), /sandbox\\main\.ts/, 'setup.ps1 never runs the general sandbox CLI');
  });
});

describe('setup.ps1 on disposable folders (no account, group, ACL or real application file is touched)', { skip: process.platform !== 'win32' && 'Windows only', timeout: 600_000 }, () => {
  /**
   * setup.ps1 has no -DenyRoot (R4b Step 1D.2E): it protects the repository it lives in. So each run
   * uses a disposable fake repository holding byte-identical copies of setup.ps1 and its planner,
   * with node_modules as a junction to the real one (never followed by the scans, removed first on
   * cleanup), next to nothing else; plus a disposable LOCALAPPDATA and sandbox root, and random
   * principal names that don't exist.
   */
  async function sandbox(t: { after: (fn: () => Promise<void>) => void }, repoName = 'repo') {
    const tmp = await mkdtemp(path.join(tmpdir(), 'td-setup-test-'));
    const parent = path.join(tmp, 'parent');
    const repo = path.join(parent, repoName);
    for (const f of ['scripts/eval-sandbox/setup.ps1', 'src/eval/sandbox/setup-cli.ts', 'src/eval/sandbox/setup-plan.ts', 'src/eval/sandbox/config.ts', 'package.json']) {
      await mkdir(path.dirname(path.join(repo, f)), { recursive: true });
      await copyFile(path.join(REPO_ROOT, f), path.join(repo, f));
    }
    const modules = path.join(repo, 'node_modules');
    await symlink(path.join(REPO_ROOT, 'node_modules'), modules, 'junction');
    t.after(async () => {
      await rmdir(modules);
      assert.ok(existsSync(path.join(REPO_ROOT, 'node_modules', 'zod')), 'the real node_modules is untouched');
      await rm(tmp, { recursive: true, force: true });
    });
    await mkdir(path.join(repo, '.git'));
    await writeFile(path.join(repo, '.git', 'config'), '[remote "origin"]\r\n\turl = https://example.invalid/td-fake.git\r\n');
    await mkdir(path.join(repo, 'repo-a', 'sub'), { recursive: true });
    await mkdir(path.join(repo, 'repo-b'), { recursive: true });
    await writeFile(path.join(repo, 'repo-a', 'sub', 'file.txt'), 'x');
    const script = path.join(repo, 'scripts', 'eval-sandbox', 'setup.ps1');
    const appData = path.join(tmp, 'appdata');
    await mkdir(appData);
    // Five disposable stand-ins for the protected files (Step 1D.2F), each with a marker that must never be read out.
    const creds = path.join(tmp, 'creds');
    const protectedFiles = ['alpha\\.env.local', 'beta\\.npmrc', 'gamma\\google-services.json', 'gamma\\android\\app\\google-services.json', 'gamma\\android\\app\\debug.keystore'].map((f) => path.join(creds, f));
    for (const [i, f] of protectedFiles.entries()) {
      await mkdir(path.dirname(f), { recursive: true });
      await writeFile(f, `${CONTENT_MARKER}-${i}`);
    }
    const listFile = path.join(appData, 'test-detective', 'eval-protected-files.json');
    const writeList = async (files: string[]) => {
      await mkdir(path.dirname(listFile), { recursive: true });
      await writeFile(listFile, JSON.stringify({ schema: 1, files }));
    };
    await writeList(protectedFiles);
    const name = `tdt${Date.now().toString(36).slice(-6)}`;
    const args = ['-Account', `${name}a`, '-Group', `${name}g`, '-SandboxRoot', path.join(tmp, 'sandbox')];
    const secret = path.join(appData, 'test-detective');
    const run = async (extra: string[], base: string[] = args, file = script) => {
      try {
        const { stdout, stderr } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, ...base, ...extra], { env: { ...process.env, LOCALAPPDATA: appData }, windowsHide: true, timeout: 120_000, maxBuffer: 32 * 1024 * 1024 });
        return { code: 0, stdout, stderr };
      } catch (error) {
        const e = error as { code: number; stdout: string; stderr: string };
        return { code: e.code, stdout: e.stdout, stderr: e.stderr };
      }
    };
    // The repository, a file in it, the folders next to it and the protected files (and their folders).
    const watched = [repo, path.join(repo, 'repo-a', 'sub', 'file.txt'), parent, creds, ...protectedFiles.flatMap((f) => [f, path.dirname(f)])];
    const sddl = async () => (await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', watched.map((p) => `(Get-Acl -LiteralPath '${p}').Sddl`).join('; ')], { windowsHide: true })).stdout;
    return { tmp, parent, repo, script, appData, secret, name, args, run, sddl, sandboxRoot: path.join(tmp, 'sandbox'), creds, protectedFiles, listFile, writeList };
  }
  const REPO_ENTRIES = ['.git', 'node_modules', 'package.json', 'repo-a', 'repo-b', 'scripts', 'src'];
  const CONTENT_MARKER = 'TD-CRED-CONTENT-1d2f';
  const KINDS_15 = ['create-group', 'create-user', 'add-member', 'add-member', 'add-deny-ace', 'add-file-deny', 'add-file-deny', 'add-file-deny', 'add-file-deny', 'add-file-deny', 'create-folder', 'create-folder', 'create-folder', 'add-root-attributes', 'add-root-attributes'];

  test('plan, -WhatIf and refusals: no account, group, folder, file or ACL appears; arbitrary destinations are not accepted', async (t) => {
    const s = await sandbox(t);
    const before = await s.sddl();
    const plan = await s.run(['-Json']);
    assert.equal(plan.code, 0, plan.stderr);
    const parsed = JSON.parse(plan.stdout) as { sha256: string; actions: { kind: string; description: string }[]; blocked: boolean };
    assert.equal(parsed.blocked, false);
    assert.deepEqual(parsed.actions.map((a) => a.kind), KINDS_15);
    const fileActions = (parsed.actions as Plan['actions']).filter((a) => a.kind === 'add-file-deny');
    assert.deepEqual(fileActions.map((a) => a.target), s.protectedFiles, 'exactly the listed files, in list order');
    assert.ok(fileActions.every((a) => /^[0-9a-f]{8}-[0-9a-f]{16}$/.test(a.fileId!)), 'each bound to its file identity');
    assert.match(parsed.actions[4]!.description, new RegExp(`on ${s.repo.replaceAll('\\', '\\\\')}, inherited`), 'the deny root is the repository the script lives in');
    assert.match(parsed.actions[4]!.description, new RegExp(`Scope: the protected repository .* only: \\d+ items in 7 top-level entries \\(${REPO_ENTRIES.join(', ').replaceAll('.', '\\.')}\\)\\. Folders next to it under .* are not denied`), 'the scope names every top-level entry');

    const noHash = await s.run(['-Apply']);
    assert.equal(noHash.code, 1);
    assert.match(noHash.stderr, /needs -PlanSha256/);
    const wrongHash = await s.run(['-Apply', '-PlanSha256', '0'.repeat(64)]);
    assert.equal(wrongHash.code, 1);
    assert.match(wrongHash.stderr, /plan changed since it was reviewed/);
    assert.equal((await s.run(['-WhatIf'])).code, 1, '-WhatIf without -Apply/-Remove is refused, not silently ignored');
    for (const param of ['-CredentialFile', '-StateFile', '-TokenFile', '-DenyRoot']) {
      const r = await s.run([param, path.join(s.tmp, 'elsewhere.json')]);
      assert.notEqual(r.code, 0, `${param} is not a parameter`);
    }
    assert.notEqual((await s.run(['-DenyRoot', s.parent])).code, 0, 'no other deny root (here the old design, the folder above the repository) can be named');

    const whatIf = await s.run(['-Apply', '-WhatIf', '-PlanSha256', parsed.sha256]);
    assert.equal(whatIf.code, 0, whatIf.stderr);
    assert.equal((whatIf.stdout.match(/What if:/g) ?? []).length, 15, 'every planned change is described');

    assert.equal(await s.sddl(), before, 'the repository, the folders next to it and the protected files keep byte-identical ACLs');
    assert.deepEqual((await readdir(s.tmp)).sort(), ['appdata', 'creds', 'parent'], 'no sandbox folder was created');
    assert.deepEqual(await readdir(s.secret), ['eval-protected-files.json'], 'no credential, journal or token was written');
    for (const out of [plan.stdout, whatIf.stdout, whatIf.stderr]) assert.ok(!out.includes(CONTENT_MARKER), 'no protected file content in the output');
    const again = JSON.parse((await s.run(['-Json'])).stdout) as { sha256: string };
    assert.equal(again.sha256, parsed.sha256, 'nothing changed in between');
    await mkdir(path.join(s.parent, 'unrelated-repo', 'src'), { recursive: true });
    assert.equal((JSON.parse((await s.run(['-Json'])).stdout) as { sha256: string }).sha256, parsed.sha256, 'work next to the repository does not change the reviewed hash');
    // A protected file replaced (deleted and written again): new identity, new hash.
    await rm(s.protectedFiles[1]!);
    await writeFile(s.protectedFiles[1]!, `${CONTENT_MARKER}-1`);
    const replaced = JSON.parse((await s.run(['-Json'])).stdout) as { sha256: string };
    assert.notEqual(replaced.sha256, parsed.sha256, 'a replaced protected file changes the reviewed hash');
    assert.notEqual((await s.run(['-Apply', '-WhatIf', '-PlanSha256', parsed.sha256])).code, 0, 'the old hash is refused');
    await writeFile(path.join(s.repo, 'repo-c.txt'), '');
    assert.notEqual((JSON.parse((await s.run(['-Json'])).stdout) as { sha256: string }).sha256, parsed.sha256, 'a new top-level entry changes the reviewed hash');
  });

  test('the deny root is the repository the script lives in, in its on-disk spelling: casing and an 8.3 alias of the script path give one plan; a junction on the path blocks; "." and ".." are refused', async (t) => {
    const s = await sandbox(t, 'Repo Root Mixed');
    await mkdir(path.join(s.tmp, 'Sandbox Root'));
    const withSandbox = (sandboxRoot: string) => s.args.map((a, i) => (s.args[i - 1] === '-SandboxRoot' ? sandboxRoot : a));
    const base = withSandbox(path.join(s.tmp, 'Sandbox Root', 'td'));
    const short = (await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(New-Object -ComObject Scripting.FileSystemObject).GetFolder('${s.repo}').ShortPath`], { windowsHide: true })).stdout.trim();
    const tail = path.relative(s.repo, s.script);
    const scripts = [s.script, s.script.toLowerCase(), s.script.toUpperCase()];
    if (path.basename(short) !== path.basename(s.repo)) scripts.push(path.join(short, tail));
    else t.diagnostic('8.3 names are disabled on this volume; the alias case is skipped');

    const plans: { sha256: string; actions: { kind: string; description: string }[] }[] = [];
    for (const file of scripts) {
      const r = await s.run(['-Json'], base, file);
      assert.equal(r.code, 0, `${file}: ${r.stderr}`);
      plans.push(JSON.parse(r.stdout) as (typeof plans)[number]);
    }
    assert.ok(plans.every((p) => p.sha256 === plans[0]!.sha256), `every spelling gives one plan identity (${scripts.length} spellings)`);
    assert.match(plans[0]!.actions.find((a) => a.kind === 'add-deny-ace')!.description, new RegExp(`on ${s.repo.replaceAll('\\', '\\\\')}, inherited`), 'the deny root is named with its on-disk casing');

    const inv = Inventory.parse(JSON.parse((await s.run(['-InventoryOnly'], withSandbox(path.join(s.tmp, 'SANDBOX ROOT', 'td')), s.script.toUpperCase())).stdout));
    assert.equal(inv.config.repoRoot, s.repo);
    assert.equal(inv.config.denyRoot, s.repo);
    assert.equal(inv.denyRoot.path, s.repo);
    assert.deepEqual(inv.denyRootLinks, []);
    assert.equal(inv.config.root, path.join(s.tmp, 'Sandbox Root', 'td'), 'an existing prefix takes its on-disk casing, the missing tail stays as given');

    // The same repository reached through a junction: the ACE would land on the link's target under another name.
    const via = path.join(s.tmp, 'via');
    await symlink(s.parent, via, 'junction');
    const linked = await s.run(['-Json'], base, path.join(via, 'Repo Root Mixed', tail));
    assert.equal(linked.code, 2, linked.stderr);
    assert.match(blockers(JSON.parse(linked.stdout) as Plan).join(), new RegExp(`reached through a link \\(${via.replaceAll('\\', '\\\\')}\\)`));

    for (const bad of [`${s.tmp}\\..\\x`, `${s.tmp}\\.`, `${s.tmp}.`]) {
      const r = await s.run(['-Json'], withSandbox(bad));
      assert.equal(r.code, 1, `${bad} is refused`);
      assert.match(r.stderr, /is not allowed|Not an absolute drive path/);
    }
    assert.deepEqual(await readdir(s.secret), ['eval-protected-files.json'], 'nothing was written');
  });

  test('-InventoryOnly: the inventory validates, every scanned item is in exactly one ACL shape or a link, and the runtime is scanned', async (t) => {
    const s = await sandbox(t);
    await mkdir(path.join(s.sandboxRoot, 'runtime', 'bin'), { recursive: true });
    await writeFile(path.join(s.sandboxRoot, 'runtime', 'bin', 'stage2.mjs'), '');
    await symlink(path.join(s.repo, 'repo-b'), path.join(s.repo, 'repo-a', 'link'), 'junction');
    const r = await s.run(['-InventoryOnly']);
    assert.equal(r.code, 0, r.stderr);
    const inv = Inventory.parse(JSON.parse(r.stdout));
    const childScan = inv.childScan;
    assert.equal(childScan.errors, 0);
    assert.deepEqual([...childScan.topLevel].sort(), REPO_ENTRIES);
    assert.equal(childScan.shapes.reduce((n, sh) => n + sh.count, 0) + childScan.reparsePoints.length, childScan.scanned, 'complete: every item counted once');
    assert.deepEqual(childScan.reparsePoints.map((p) => p.path).sort(), [path.join(s.repo, 'node_modules'), path.join(s.repo, 'repo-a', 'link')].sort(), 'links are listed, never followed');
    assert.deepEqual(inv.protectedRepo, { git: 'dir', remotes: ['https://example.invalid/td-fake.git'], worktrees: [], alternates: false });
    assert.equal(inv.siblingScan.root, s.parent);
    assert.equal(inv.siblingScan.scanned, 0, 'the repository itself is not part of the sibling search');
    assert.equal(inv.siblingScan.errors, 0);
    assert.equal(inv.protectedFiles.listFile, s.listFile);
    assert.deepEqual(inv.protectedFiles.files.map((f) => [f.path, f.canonical, f.exists, f.isFile, f.reparse, f.linkComponents.length, f.links]), s.protectedFiles.map((f) => [f, f, true, true, false, 0, 1]));
    assert.ok(inv.protectedFiles.files.every((f) => /^[0-9a-f]{8}-[0-9a-f]{16}$/.test(f.fileId!) && f.acl.protected === false));
    assert.ok(!r.stdout.includes(CONTENT_MARKER), 'metadata only: no protected file content in the inventory');
    assert.ok(childScan.shapes.every((sh) => sh.aces.every((a) => a.sid !== inv.developer.sid && a.sid !== 'S-1-5-18')), 'trusted principals are left out of the shapes');
    assert.equal(inv.sandbox.runtimeScan.scanned, 2);
    assert.equal(inv.state, null);
    assert.equal(inv.credentialUserName, null);
    assert.deepEqual(blockers(planSetup(inv)).map((b) => b.replace(s.tmp, '<tmp>')), ['<tmp>\\sandbox already exists and was not created by this script. Not taking it over.', '<tmp>\\sandbox\\runtime already exists and was not created by this script. Not taking it over.'], 'only the pre-made sandbox folders block');
  });

  test('R4b Step 1D.2E: copies of the answers next to the repository are found by name and block installation; contents and credentials never reach the output', async (t) => {
    const s = await sandbox(t);
    const P = s.parent;
    await mkdir(path.join(P, 'copy', 'evals', 'scenarios', 'S01'), { recursive: true });
    await writeFile(path.join(P, 'copy', 'evals', 'scenarios', 'S01', 'truth.json'), '{"canary":"TD-TRUTH-CONTENT-1d2e"}');
    await mkdir(path.join(P, 'wt'));
    await writeFile(path.join(P, 'wt', '.git'), `gitdir: ${path.join(s.repo, '.git', 'worktrees', 'wt')}\n`);
    for (const d of ['objects', 'refs']) await mkdir(path.join(P, 'mirror.git', d), { recursive: true });
    await writeFile(path.join(P, 'mirror.git', 'HEAD'), 'ref: refs/heads/main\n');
    await writeFile(path.join(P, 'mirror.git', 'config'), '[remote "origin"]\n\turl = https://someone:TD-SECRET-TOKEN-1d2e@example.invalid/td-fake.git\n');
    await mkdir(path.join(P, 'other', 'node_modules', 'pkg'), { recursive: true });
    await writeFile(path.join(P, 'other', '.env.local'), 'API_KEY=TD-ENV-CONTENT-1d2e');
    await writeFile(path.join(P, 'other', '.env.example'), 'API_KEY=');
    await writeFile(path.join(P, 'other', 'node_modules', 'pkg', 'test.pem'), 'x');

    const r = await s.run(['-Json']);
    assert.equal(r.code, 2, r.stderr);
    const plan = JSON.parse(r.stdout) as Plan;
    assert.equal(plan.blocked, true);
    assert.deepEqual(plan.actions, [], 'nothing is planned while a copy exists');
    const found = blockers(plan).join('\n');
    assert.match(found, new RegExp(`truth\\.json outside the protected repository: ${path.join(P, 'copy', 'evals', 'scenarios', 'S01', 'truth.json').replaceAll('\\', '\\\\').replaceAll('.', '\\.')}`));
    assert.match(found, /evals\\scenarios folders outside the protected repository/);
    assert.match(found, new RegExp(`Clones of .* outside it: ${path.join(P, 'mirror.git').replaceAll('\\', '\\\\').replaceAll('.', '\\.')}`), 'a bare mirror, by its remote (credentials stripped)');
    assert.match(found, new RegExp(`\\.git files outside the protected repository that lead into its history .*${path.join(P, 'wt', '.git').replaceAll('\\', '\\\\').replaceAll('.', '\\.')}`), 'a linked worktree');
    assert.equal(plan.findings.find((f) => f.topic === 'sensitive-files'), undefined, 'listed below, but only the developer can read it (TEMP is private), so nothing to report');

    const invText = (await s.run(['-InventoryOnly'])).stdout;
    const inv = Inventory.parse(JSON.parse(invText));
    assert.deepEqual(inv.siblingScan.sensitiveFiles.map((f) => f.path), [path.join(P, 'other', '.env.local')], 'templates and node_modules are not listed');
    assert.deepEqual(inv.siblingScan.gitDirs.map((g) => [g.path, g.remotes, g.configRead]), [[path.join(P, 'mirror.git'), ['https://example.invalid/td-fake.git'], true]]);
    for (const out of [r.stdout, r.stderr, invText]) {
      for (const marker of ['TD-TRUTH-CONTENT', 'TD-SECRET-TOKEN', 'TD-ENV-CONTENT']) assert.ok(!out.includes(marker), `${marker} never appears`);
    }
    assert.deepEqual(await readdir(s.secret), ['eval-protected-files.json'], 'nothing was written');
  });

  test('R4b Step 1D.2F: a listed file that is missing, a folder, a hard link, reached through a junction, spelled differently (casing, 8.3 alias) or a symlink blocks the whole plan; nothing is read or changed', async (t) => {
    const s = await sandbox(t);
    const [a, b, c] = s.protectedFiles as [string, string, string];
    const before = await s.sddl();
    const cases: [string, string, RegExp][] = [
      ['missing', path.join(s.creds, 'nope', '.env'), /it does not exist/],
      ['a folder', path.join(s.creds, 'alpha'), /it is not a file/],
      ['another casing', b.toUpperCase(), /listed under another spelling than its own/],
    ];
    await link(c, path.join(s.creds, 'second-name.json'));
    cases.push(['a hard link', c, /it has 2 names \(hard links\)/]);
    const via = path.join(s.tmp, 'creds-via');
    await symlink(path.join(s.creds, 'beta'), via, 'junction');
    cases.push(['a junction on the path', path.join(via, '.npmrc'), /its path goes through a link/]);
    const short = (await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(New-Object -ComObject Scripting.FileSystemObject).GetFile('${b}').ShortPath`], { windowsHide: true })).stdout.trim();
    if (short.toLowerCase() !== b.toLowerCase()) cases.push(['an 8.3 alias', short, /listed under another spelling than its own/]);
    else t.diagnostic('8.3 names are disabled on this volume; the alias case is skipped');
    try {
      await symlink(b, path.join(s.creds, 'link.npmrc'), 'file');
      cases.push(['a symlink', path.join(s.creds, 'link.npmrc'), /it is a link/]);
    } catch {
      t.diagnostic('file symlinks are not permitted on this machine; the symlink case is covered by the planner tests');
    }
    for (const [name, file, message] of cases) {
      await s.writeList([a, file]);
      const r = await s.run(['-Json']);
      assert.equal(r.code, 2, `${name}: ${r.stderr}`);
      const plan = JSON.parse(r.stdout) as Plan;
      assert.deepEqual(plan.actions, [], `${name}: nothing is planned, not even for the valid file`);
      assert.match(blockers(plan).join(), message, name);
      assert.ok(!r.stdout.includes(CONTENT_MARKER), name);
    }
    assert.equal(await s.sddl(), before, 'no ACL changed');
    for (const [i, f] of s.protectedFiles.entries()) assert.equal(await readFile(f, 'utf8'), `${CONTENT_MARKER}-${i}`, 'contents untouched');
  });

  test('R4b Step 1D.2F: -Remove -WhatIf on a synthetic journal with file denies clears records whose ACE is absent or whose file was replaced, and touches nothing', async (t) => {
    const s = await sandbox(t);
    const inv = Inventory.parse(JSON.parse((await s.run(['-InventoryOnly'])).stdout));
    const record = (i: number, fileId: string) => ({ path: s.protectedFiles[i], sid: 'S-1-5-21-1-2-3-99902', rights: RIGHTS.FULL_CONTROL, inheritance: 0, propagation: 0, fileId });
    await syntheticState(s, (state) => (state.fileDenies = [record(0, inv.protectedFiles.files[0]!.fileId!), record(1, '00000000-0000000000000001')]));
    const before = await snapshot(s);
    const plan = JSON.parse((await s.run(['-Remove', '-Json'])).stdout) as Plan;
    assert.equal(plan.blocked, false, JSON.stringify(plan.findings));
    assert.deepEqual(plan.actions.filter((a) => a.record === 'file-deny').map((a) => a.target), s.protectedFiles.slice(0, 2));
    assert.ok(!plan.actions.some((a) => a.kind === 'remove-file-deny'), 'no ACE of this script is on either file');
    const whatIf = await s.run(['-Remove', '-WhatIf', '-PlanSha256', plan.sha256]);
    assert.equal(whatIf.code, 0, whatIf.stderr);
    assert.equal((whatIf.stdout.match(/What if:/g) ?? []).length, plan.actions.length);
    assert.deepEqual(await snapshot(s), before, 'journal byte-identical, files and ACLs untouched');
  });

  test('R4b Step 1D.2F fix: a reviewed file is fingerprinted on the host (digest only), protected files never are; modifying or replacing it invalidates the review', async (t) => {
    const s = await sandbox(t);
    const reviewed = path.join(s.tmp, 'reviewed', '.npmrc');
    await mkdir(path.dirname(reviewed));
    await writeFile(reviewed, `${CONTENT_MARKER}-reviewed`);
    const writeReview = (fileId: string, sha256: string) => writeFile(s.listFile, JSON.stringify({ schema: 1, files: s.protectedFiles, reviewed: [{ path: reviewed, fileId, sha256 }] }));
    const inventoryNow = async () => {
      const r = await s.run(['-InventoryOnly']);
      assert.equal(r.code, 0, r.stderr);
      assert.ok(!r.stdout.includes(CONTENT_MARKER), 'no content in the inventory');
      return Inventory.parse(JSON.parse(r.stdout));
    };
    await writeReview('00000000-0000000000000000', '0'.repeat(64));
    const first = await inventoryNow();
    const seen = first.protectedFiles.reviewedFiles[0]!;
    assert.equal(seen.path, reviewed);
    assert.equal(seen.sha256, createHash('sha256').update(`${CONTENT_MARKER}-reviewed`).digest('hex'), 'the host computes the SHA-256 of the reviewed file');
    assert.ok(first.protectedFiles.files.every((f) => !('sha256' in f)), 'the protected files are never fingerprinted');
    // Bind the review to what the host saw: identity and fingerprint.
    await writeReview(seen.fileId!, seen.sha256!);
    const sensitiveHere = (inv: Inventory) => ((inv.siblingScan = cleanSiblings({ sensitiveFiles: [pathInv(reviewed, inheritedFileAces())] })), inv);
    assert.deepEqual([...reviewedClearance(await inventoryNow()).cleared], [reviewed]);
    assert.deepEqual(sensitiveFileProblems(sensitiveHere(await inventoryNow())), [], 'cleared while unchanged');
    // Modified in place: same identity, other fingerprint.
    await writeFile(reviewed, `${CONTENT_MARKER}-reviewed-and-changed`);
    assert.match(sensitiveFileProblems(sensitiveHere(await inventoryNow())).join(), /modified since the review/);
    // Replaced: restored to the reviewed bytes, but another file.
    await rm(reviewed);
    await writeFile(reviewed, `${CONTENT_MARKER}-reviewed`);
    assert.match(sensitiveFileProblems(sensitiveHere(await inventoryNow())).join(), /replaced since the review/);
  });

  async function syntheticState(s: Awaited<ReturnType<typeof sandbox>>, edit: (state: Record<string, unknown>) => void = () => {}) {
    for (const f of ['runtime', 'work']) await mkdir(path.join(s.sandboxRoot, f), { recursive: true });
    await mkdir(s.secret, { recursive: true });
    await writeFile(path.join(s.secret, 'eval-account.xml'), '<not a credential/>');
    await writeFile(path.join(s.secret, 'eval-token.json'), JSON.stringify({ ...TOKEN, account: `${s.name}a` }));
    // Shaped as Windows PowerShell 5.1 writes it (ConvertTo-Json): CRLF, nested objects, one-element arrays, nulls.
    const state: Record<string, unknown> = {
      schema: 2,
      computer: process.env.COMPUTERNAME,
      account: { name: `${s.name}a`, sid: 'S-1-5-21-1-2-3-99901', nonce: U_NONCE },
      group: { name: `${s.name}g`, sid: 'S-1-5-21-1-2-3-99902', nonce: G_NONCE },
      denyAces: [{ path: s.repo, sid: 'S-1-5-21-1-2-3-99902', rights: RIGHTS.FULL_CONTROL, inheritance: 3, propagation: 0 }],
      folders: [s.sandboxRoot, path.join(s.sandboxRoot, 'runtime'), path.join(s.sandboxRoot, 'work')],
      credentialFile: path.join(s.secret, 'eval-account.xml'),
      pending: null,
    };
    edit(state);
    const text = JSON.stringify(state, null, 4).replace(/\n/g, '\r\n');
    await writeFile(path.join(s.secret, 'eval-sandbox-state.json'), text);
    return text;
  }
  const snapshot = async (s: Awaited<ReturnType<typeof sandbox>>) => ({
    secret: (await readdir(s.secret)).sort(),
    state: await readFile(path.join(s.secret, 'eval-sandbox-state.json'), 'utf8'),
    sandbox: existsSync(s.sandboxRoot) ? (await readdir(s.sandboxRoot)).sort() : null,
    acl: await s.sddl(),
  });

  test('I8: -Remove -WhatIf on a synthetic journal describes every removal and changes nothing', async (t) => {
    const s = await sandbox(t);
    await syntheticState(s);
    const before = await snapshot(s);
    const plan = JSON.parse((await s.run(['-Remove', '-Json'])).stdout) as Plan;
    assert.equal(plan.blocked, false, JSON.stringify(plan.findings));
    assert.deepEqual(plan.actions.map((a) => [a.kind, a.record ?? null]), [
      ['forget-record', 'deny-ace'],
      ['remove-folder', null],
      ['remove-folder', null],
      ['remove-folder', null],
      ['forget-record', 'account'],
      ['forget-record', 'group'],
      ['remove-file', null],
      ['remove-file', null],
    ]);
    const whatIf = await s.run(['-Remove', '-WhatIf', '-PlanSha256', plan.sha256]);
    assert.equal(whatIf.code, 0, whatIf.stderr);
    assert.equal((whatIf.stdout.match(/What if:/g) ?? []).length, 8);
    assert.deepEqual(await snapshot(s), before, 'journal byte-identical, folders, files and ACLs untouched');
    assert.ok(!existsSync(path.join(s.secret, 'eval-sandbox-state.json.tmp')));
  });

  test('I8: a partly completed rollback resumes; single-element arrays, an empty list and a pending entry survive the PowerShell round trip', async (t) => {
    const s = await sandbox(t);
    await syntheticState(s, (state) => {
      state.folders = [s.sandboxRoot];
      state.denyAces = [];
      state.group = null;
      state.pending = { kind: 'remove-folder', target: path.join(s.sandboxRoot, 'runtime'), nonce: null, startedAt: '2026-11-14T00:00:00.000Z' };
    });
    await rm(path.join(s.sandboxRoot, 'runtime'), { recursive: true });
    const before = await snapshot(s);
    const plan = JSON.parse((await s.run(['-Remove', '-Json'])).stdout) as Plan;
    assert.equal(plan.blocked, false, JSON.stringify(plan.findings));
    assert.deepEqual(plan.actions.map((a) => [a.kind, a.resolution ?? a.record ?? null]), [['resolve-pending', 'discard'], ['remove-folder', null], ['forget-record', 'account'], ['remove-file', null], ['remove-file', null]]);
    const whatIf = await s.run(['-Remove', '-WhatIf', '-PlanSha256', plan.sha256]);
    assert.equal(whatIf.code, 0, whatIf.stderr);
    assert.deepEqual(await snapshot(s), before);
    // An interrupted -Remove must be finished by -Remove.
    const apply = await s.run(['-Json']);
    assert.equal(apply.code, 2);
    assert.match(apply.stdout, /earlier -Remove was interrupted/);
  });

  test('I1 through PowerShell: a folder left with inherited permissions by an interrupted create is refused, not adopted', async (t) => {
    const s = await sandbox(t);
    await syntheticState(s, (state) => {
      state.account = null;
      state.group = null;
      state.denyAces = [];
      state.folders = [];
      state.credentialFile = null;
      state.pending = { kind: 'create-folder', target: s.sandboxRoot, nonce: null, startedAt: '2026-11-14T00:00:00.000Z' };
    });
    await rm(path.join(s.secret, 'eval-account.xml'));
    const plan = await s.run(['-Json']);
    assert.equal(plan.code, 2);
    assert.match(plan.stdout, /does not have exactly the planned protected ACL; it is not treated as configured/);
  });

  test('a malformed journal or a link in the application folder fails closed before anything runs', async (t) => {
    const s = await sandbox(t);
    await syntheticState(s, (state) => (state.folders = s.sandboxRoot));
    const before = await snapshot(s);
    const malformed = await s.run(['-Remove', '-Json']);
    assert.equal(malformed.code, 1);
    assert.match(malformed.stderr, /The planner failed/);
    assert.deepEqual(await snapshot(s), before);

    const t2 = await sandbox(t);
    const elsewhere = path.join(t2.tmp, 'elsewhere');
    await mkdir(elsewhere);
    await rm(t2.secret, { recursive: true });
    await symlink(elsewhere, t2.secret, 'junction');
    const linked = await t2.run(['-Json']);
    assert.equal(linked.code, 1);
    assert.match(linked.stderr, /is a link; refusing/);
    assert.deepEqual(await readdir(elsewhere), []);
  });

  /**
   * Runs setup.ps1's own Save-State (its source extracted from the script, not a copy) in Windows
   * PowerShell 5.1 against a disposable journal, with the main loop's pending/confirm statements.
   * Each save prints one `TD-SAVE` line: the label, the journal text and whether a .tmp is left.
   */
  async function runJournal(t: { after: (fn: () => Promise<void>) => void }, steps: string, edit: (fn: string) => string = (fn) => fn, prepare: (dir: string) => Promise<void> = async () => {}) {
    const dir = await mkdtemp(path.join(tmpdir(), 'td-journal-test-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const source = readFileSync(SETUP_SCRIPT, 'utf8');
    const fn = /^function Save-State\(\$State\) \{[\s\S]*?\r?\n\}/m.exec(source);
    assert.ok(fn, 'Save-State found in setup.ps1');
    const secret = path.join(dir, 'test-detective');
    await prepare(secret);
    const harness = [
      'Set-StrictMode -Version 3.0',
      "$ErrorActionPreference = 'Stop'",
      `$SecretDir = '${secret}'`,
      "$StateFile = Join-Path $SecretDir 'eval-sandbox-state.json'",
      edit(fn[0]),
      "function Snap([string]$Label) { Write-Output ('TD-SAVE ' + (ConvertTo-Json -Compress @{ label = $Label; journal = [System.IO.File]::ReadAllText($StateFile); tmp = (Test-Path -LiteralPath \"$StateFile.tmp\") })) }",
      "Write-Output ('TD-PS ' + $PSVersionTable.PSVersion.Major)",
      steps,
    ].join('\r\n');
    const file = path.join(dir, 'harness.ps1');
    await writeFile(file, harness);
    let stdout = '';
    let stderr = '';
    let code = 0;
    try {
      ({ stdout, stderr } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { windowsHide: true, timeout: 120_000 }));
    } catch (error) {
      ({ stdout, stderr, code } = error as { stdout: string; stderr: string; code: number });
    }
    const saves = stdout.split(/\r?\n/).filter((l) => l.startsWith('TD-SAVE ')).map((l) => JSON.parse(l.slice(8)) as { label: string; journal: string; tmp: boolean });
    return { code, stdout, stderr, saves, secret, ps: /TD-PS (\d+)/.exec(stdout)?.[1] };
  }
  // The main loop's statements: journal the intent, change, confirm (setup.ps1 "# Main").
  const NEW_STATE = "$state = [pscustomobject][ordered]@{ schema = 2; computer = 'TESTPC'; account = $null; group = $null; denyAces = @(); fileDenies = @(); folders = @(); credentialFile = $null; pending = $null }";
  const step = (n: number, kind: string, target: string, change: string) =>
    [`$state.pending = [ordered]@{ kind = '${kind}'; target = '${target}'; nonce = ${kind === 'create-group' ? "'a1b2c3'" : '$null'}; startedAt = '2026-12-14T00:00:0${n}.000Z' }`, 'Save-State $state', `Snap 'pending-${n}'`, change, '$state.pending = $null', 'Save-State $state', `Snap 'confirmed-${n}'`].join('\r\n');
  const FIVE_STEPS = [
    NEW_STATE,
    step(1, 'create-group', 'TESTPC\\td-eval-sandbox', "$state.group = [ordered]@{ name = 'td-eval-sandbox'; sid = 'S-1-5-21-1-2-3-1004'; nonce = 'a1b2c3' }"),
    step(2, 'add-deny-ace', 'C:\\GIT\\test-detective', "$state.denyAces += , ([ordered]@{ path = 'C:\\GIT\\test-detective'; sid = 'S-1-5-21-1-2-3-1004'; rights = 0x1f01ff; inheritance = 3; propagation = 0 })"),
    step(3, 'add-file-deny', 'C:\\GIT\\alpha\\.env.local', "$state.fileDenies += , ([ordered]@{ path = 'C:\\GIT\\alpha\\.env.local'; sid = 'S-1-5-21-1-2-3-1004'; rights = 0x1f01ff; inheritance = 0; propagation = 0; fileId = '0000abcd-0000000000000001' })"),
    step(4, 'create-folder', 'C:\\td-eval', "$state.folders += , 'C:\\td-eval'"),
    step(5, 'create-folder', 'C:\\td-eval\\runtime', "$state.folders += , 'C:\\td-eval\\runtime'"),
  ].join('\r\n');

  test('Save-State (the script\'s own function, Windows PowerShell 5.1): creates the journal with Move, then replaces it atomically again and again; valid JSON and the right pending/confirmed state after every save, no .tmp left', async (t) => {
    const r = await runJournal(t, FIVE_STEPS);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.ps, '5', 'Windows PowerShell 5.1, where $null reaches .NET as ""');
    assert.deepEqual(r.saves.map((s) => s.label), [1, 2, 3, 4, 5].flatMap((n) => [`pending-${n}`, `confirmed-${n}`]), 'one initial Move and nine replacements');
    for (const [i, save] of r.saves.entries()) {
      const journal = SetupStateSchema.parse(JSON.parse(save.journal));
      assert.equal(save.tmp, false, `${save.label}: no .tmp left after a successful save`);
      const n = Math.floor(i / 2) + 1;
      if (save.label.startsWith('pending')) assert.equal(journal.pending?.startedAt, `2026-12-14T00:00:0${n}.000Z`, `${save.label}: the intent is on disk before the change`);
      else assert.equal(journal.pending, null, `${save.label}: confirmed`);
    }
    const last = SetupStateSchema.parse(JSON.parse(r.saves.at(-1)!.journal));
    assert.deepEqual([last.group?.sid, last.denyAces.length, last.fileDenies.map((f) => f.fileId), last.folders], ['S-1-5-21-1-2-3-1004', 1, ['0000abcd-0000000000000001'], ['C:\\td-eval', 'C:\\td-eval\\runtime']]);
    assert.deepEqual((await readdir(r.secret)).sort(), ['eval-sandbox-state.json']);
  });

  test('Save-State control: the pre-fix call ($null as the backup path) fails exactly where the first real -Apply failed, leaving the pending journal and a .tmp', async (t) => {
    const fixed = 'Replace($tmp, $StateFile, [NullString]::Value)';
    const r = await runJournal(t, FIVE_STEPS, (fn) => {
      assert.ok(fn.includes(fixed), 'the fixed call is in Save-State');
      return fn.replace(fixed, 'Replace($tmp, $StateFile, $null)');
    });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /The path is not of a legal form/);
    assert.deepEqual(r.saves.map((s) => s.label), ['pending-1'], 'the first save (Move) worked; the first replacement threw');
    assert.equal(SetupStateSchema.parse(JSON.parse(r.saves[0]!.journal)).pending?.kind, 'create-group');
    assert.deepEqual((await readdir(r.secret)).sort(), ['eval-sandbox-state.json', 'eval-sandbox-state.json.tmp']);
  });

  test('Save-State recovery: from the failed run\'s files (pending create-group journal plus a stale .tmp), the next saves replace both cleanly', async (t) => {
    // The shape the failed -Apply left on disk: the journal with the pending intent, the .tmp with the unconfirmed next state.
    const pendingJournal = JSON.stringify({ schema: 2, computer: 'TESTPC', account: null, group: null, denyAces: [], fileDenies: [], folders: [], credentialFile: null, pending: { kind: 'create-group', target: 'TESTPC\\td-eval-sandbox', nonce: '7628ff', startedAt: '2026-12-14T18:03:57.6829581Z' } }, null, 4).replace(/\n/g, '\r\n');
    const stale = JSON.stringify({ schema: 2, computer: 'TESTPC', group: { name: 'td-eval-sandbox', sid: 'S-1-5-21-1-2-3-1004', nonce: '7628ff' }, pending: null });
    const steps = [
      // As setup.ps1 loads the journal and resolves the pending create-group by adoption (Resolve-Pending), then confirms.
      '$state = Get-Content -LiteralPath $StateFile -Raw -Encoding UTF8 | ConvertFrom-Json',
      "$state.group = [ordered]@{ name = 'td-eval-sandbox'; sid = 'S-1-5-21-1-2-3-1004'; nonce = '7628ff' }",
      '$state.pending = $null',
      'Save-State $state',
      "Snap 'adopted'",
      step(2, 'create-user', 'TESTPC\\td-eval', "$state.account = [ordered]@{ name = 'td-eval'; sid = 'S-1-5-21-1-2-3-1005'; nonce = 'b2c3d4' }"),
    ].join('\r\n');
    const r = await runJournal(t, steps, undefined, async (secret) => {
      await mkdir(secret, { recursive: true });
      await writeFile(path.join(secret, 'eval-sandbox-state.json'), pendingJournal);
      await writeFile(path.join(secret, 'eval-sandbox-state.json.tmp'), stale);
    });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.saves.map((s) => s.label), ['adopted', 'pending-2', 'confirmed-2']);
    const adopted = SetupStateSchema.parse(JSON.parse(r.saves[0]!.journal));
    assert.deepEqual([adopted.group, adopted.pending], [{ name: 'td-eval-sandbox', sid: 'S-1-5-21-1-2-3-1004', nonce: '7628ff' }, null]);
    assert.ok(r.saves.every((s) => !s.tmp), 'the stale .tmp is overwritten and consumed by the first save');
    assert.equal(SetupStateSchema.parse(JSON.parse(r.saves[2]!.journal)).account?.sid, 'S-1-5-21-1-2-3-1005');
    assert.deepEqual((await readdir(r.secret)).sort(), ['eval-sandbox-state.json']);
  });
});

/**
 * R4b: setup.ps1's own action functions (every `function` of the script, extracted at test time,
 * not copies) in Windows PowerShell 5.1, on disposable folders and files. The built-in, empty group
 * Guests (S-1-5-32-546) stands in for the sandbox group, so every ACE lands on a disposable temp
 * path only. Membership runs under -WhatIf (and is skipped when elevated), so no principal changes.
 * Creating or deleting accounts and groups, a real membership change and a profile deletion need
 * elevation and stay untested here.
 */
describe('setup.ps1 action functions on disposable paths (Windows PowerShell 5.1)', { skip: process.platform !== 'win32' && 'Windows only', timeout: 300_000 }, () => {
  const GUESTS = 'S-1-5-32-546';
  const POWER_USERS = 'S-1-5-32-547';
  const FULL = String(RIGHTS.FULL_CONTROL);

  async function runActions(t: { after: (fn: () => Promise<void>) => void }) {
    const root = await mkdtemp(path.join(tmpdir(), 'td-actions-test-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const source = readFileSync(SETUP_SCRIPT, 'utf8');
    const identity = /^\$FileIdentitySource = @'\r?\n[\s\S]*?\r?\n'@/m.exec(source);
    const functions = [...source.matchAll(/^function [\w-]+[^\r\n]*\{[\s\S]*?\r?\n\}(?=\r?\n)/gm)].map((m) => m[0]);
    assert.ok(identity && functions.length > 20, 'setup.ps1 functions extracted');
    for (const name of ['Invoke-SetupAction', 'Invoke-RemovalAction', 'Save-State', 'Resolve-GroupSid', 'New-FolderSecurity', 'Get-FileIdentity']) assert.ok(functions.some((f) => f.startsWith(`function ${name}`)), name);
    const harness = [
      'Set-StrictMode -Version 3.0',
      "$ErrorActionPreference = 'Stop'",
      `$Root = '${root}'`,
      "$Computer = $env:COMPUTERNAME; $Marker = 'test-detective evaluation sandbox (R4b)'; $Group = 'Guests'; $Account = [Environment]::UserName; $Mode = 'apply'",
      "$SecretDir = Join-Path $Root 'secret'; $StateFile = Join-Path $SecretDir 'eval-sandbox-state.json'; $CredentialFile = Join-Path $SecretDir 'eval-account.xml'; $TokenFile = Join-Path $SecretDir 'eval-token.json'; $ProtectedListFile = Join-Path $SecretDir 'eval-protected-files.json'",
      "$DrivePath = '^[A-Za-z]:\\\\[^\\\\<>:\"|?*]+(\\\\[^\\\\<>:\"|?*]+)*$'",
      "$DenyRoot = Join-Path $Root 'repo'; $SandboxRoot = Join-Path $Root 'sandbox'",
      identity![0],
      ...functions,
      ACTIONS_SCENARIO,
    ].join('\r\n');
    const file = path.join(root, 'harness.ps1');
    await writeFile(file, harness);
    let stdout = '';
    let stderr = '';
    try {
      ({ stdout, stderr } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { windowsHide: true, timeout: 240_000, maxBuffer: 16 * 1024 * 1024 }));
    } catch (error) {
      ({ stdout, stderr } = error as { stdout: string; stderr: string });
    }
    const results = new Map<string, unknown>();
    for (const line of stdout.split(/\r?\n/)) if (line.startsWith('TD-RESULT ')) {
      const r = JSON.parse(line.slice(10)) as { name: string; value: unknown };
      results.set(r.name, r.value);
    }
    return { results, stdout, stderr, root };
  }
  const acesOf = (v: unknown) => (v as { protected: boolean; aces: string[] | string }).aces;
  const list = (v: unknown) => (Array.isArray(v) ? (v as string[]) : v === null || v === undefined ? [] : [v as string]);

  test('the production actions apply and remove exactly their own ACEs and folders, refuse changed files, links and stale state, and leave everything else alone', async (t) => {
    const { results: r, stdout, stderr } = await runActions(t);
    const get = (name: string) => {
      assert.ok(r.has(name), `${name} reported; stderr: ${stderr.slice(0, 2000)}`);
      return r.get(name);
    };
    assert.equal(get('ps'), 5, 'Windows PowerShell 5.1');

    // Repository deny: one explicit Deny FullControl, inherited by everything below; the unrelated ACE stays; removal takes out exactly it.
    assert.equal(get('add-deny-ace'), 'ok');
    assert.ok(list(acesOf(get('deny-root-acl'))).includes(`${GUESTS}|Deny|${FULL}|3|0|exp`));
    assert.ok(list(acesOf(get('deny-root-acl'))).some((a) => a.startsWith(`${POWER_USERS}|Allow|`) && a.endsWith('|exp')), 'the unrelated explicit ACE stays');
    assert.ok(list(acesOf(get('deny-child-acl'))).includes(`${GUESTS}|Deny|${FULL}|0|0|inh`), 'Windows propagated the inherited copy to a file below');
    assert.equal(get('deny-test-ace'), true);
    assert.equal(get('remove-deny-ace'), 'ok');
    assert.ok(!list(acesOf(get('deny-root-acl-after'))).some((a) => a.startsWith(GUESTS)));
    assert.ok(!list(acesOf(get('deny-child-acl-after'))).some((a) => a.startsWith(GUESTS)));
    assert.ok(list(acesOf(get('deny-root-acl-after'))).some((a) => a.startsWith(`${POWER_USERS}|Allow|`)));
    assert.equal(get('denyAces-after'), 0);

    // Targeted file deny: refused for another file identity, then exactly one explicit ACE without inheritance; contents untouched.
    assert.match(String(get('add-file-deny-wrong-id')), /changed since planning \(file identity or hard links\)/);
    assert.ok(!list(acesOf(get('file-acl-after-refusal'))).some((a) => a.startsWith(GUESTS)), 'nothing applied when refused');
    assert.equal(get('add-file-deny'), 'ok');
    assert.ok(list(acesOf(get('file-acl'))).includes(`${GUESTS}|Deny|${FULL}|0|0|exp`));
    assert.ok(list(acesOf(get('file-acl'))).some((a) => a.startsWith(`${POWER_USERS}|Allow|`) && a.endsWith('|exp')));
    assert.equal(get('file-content-unchanged'), true);
    assert.equal(get('file-recorded-id-matches'), true);
    assert.equal(get('remove-file-deny'), 'ok');
    assert.ok(!list(acesOf(get('file-acl-after-remove'))).some((a) => a.startsWith(GUESTS)));
    // Replaced after protection: removal refuses the new file; the stale record is cleared only because the ACE is gone.
    assert.equal(get('add-file-deny-b'), 'ok');
    assert.match(String(get('remove-file-deny-replaced')), /was replaced; not touching it/);
    assert.equal(get('forget-file-deny-replaced'), 'ok');
    assert.equal(get('fileDenies-after'), 0);

    // Sandbox folders: created with their protected ACL in one call; an existing one is refused; a folder holding a link is not deleted.
    for (const f of ['sandbox', 'runtime', 'work']) assert.equal(get(`create-folder ${f}`), 'ok', f);
    const rootAcl = get('acl sandbox') as { protected: boolean; aces: string[] };
    assert.equal(rootAcl.protected, true);
    assert.ok(list(rootAcl.aces).every((a) => a.endsWith('|exp')), 'explicit ACEs only');
    assert.ok(list(rootAcl.aces).includes(`S-1-5-18|Allow|${FULL}|3|0|exp`) && list(rootAcl.aces).includes(`S-1-5-32-544|Allow|${FULL}|3|0|exp`));
    assert.equal(list(rootAcl.aces).length, 3, 'SYSTEM, Administrators, the developer');
    assert.ok(list(acesOf(get('acl runtime'))).some((a) => a.startsWith(`${GUESTS}|Allow|`) && a.endsWith('|3|0|exp')), 'the group reads the runtime');
    assert.ok(!list(acesOf(get('acl work'))).some((a) => a.startsWith(GUESTS)), 'no group access to work');
    assert.deepEqual([get('folder-acl-test sandbox'), get('folder-acl-test runtime'), get('folder-acl-test work')], [true, true, true]);
    assert.match(String(get('create-folder again')), /appeared after planning/);

    // The root-attributes ACE: exactly ReadAttributes + Synchronize, no inheritance, only on the root; refused twice or on an inheriting folder; removed exactly.
    const ROOT = String(ROOT_ATTRIBUTES);
    assert.equal(get('add-root-attributes'), 'ok');
    assert.ok(list(acesOf(get('root-acl-with-attributes'))).includes(`${GUESTS}|Allow|${ROOT}|0|0|exp`));
    assert.equal(list(acesOf(get('root-acl-with-attributes'))).filter((a) => a.startsWith(GUESTS)).length, 1);
    assert.equal((get('root-acl-with-attributes') as { protected: boolean }).protected, true);
    assert.ok(!list(acesOf(get('runtime-acl-after-root'))).some((a) => a.startsWith(`${GUESTS}|Allow|${ROOT}`)), 'not inherited by runtime');
    assert.ok(!list(acesOf(get('work-acl-after-root'))).some((a) => a.startsWith(GUESTS)), 'work still has no group access');
    assert.ok(list(acesOf(get('runtime-acl-after-root'))).some((a) => a.startsWith(`${GUESTS}|Allow|`) && a.endsWith('|3|0|exp')), 'runtime keeps its own group read');
    assert.equal(get('root-test-folder-acl'), true, 'still protected, explicit ACEs only');
    assert.equal(get('rootAces-recorded'), 1);
    // The work folder gets exactly the same ACE (recorded with its own path), removed exactly; runtime is refused.
    assert.equal(get('add-root-attributes on work'), 'ok');
    assert.deepEqual(list(acesOf(get('work-acl-with-attributes'))).filter((a) => a.startsWith(GUESTS)), [`${GUESTS}|Allow|${ROOT}|0|0|exp`]);
    assert.equal(get('rootAces-with-work'), 2);
    assert.match(String(get('add-root-attributes on runtime')), /Unexpected root-attributes folder/);
    assert.equal(get('remove-root-attributes work'), 'ok');
    assert.ok(!list(acesOf(get('work-acl-after-remove'))).some((a) => a.startsWith(GUESTS)));
    assert.match(String(get('add-root-attributes again')), /already has an ACE for the group; not changing it/);
    assert.match(String(get('add-root-attributes on an inheriting folder')), /no longer has its protected ACL/);
    assert.equal(get('inheriting-folder-untouched'), true);
    assert.equal(get('remove-root-attributes'), 'ok');
    assert.ok(!list(acesOf(get('root-acl-after-remove'))).some((a) => a.startsWith(GUESTS)));
    assert.equal(list(acesOf(get('root-acl-after-remove'))).length, 3, 'SYSTEM, Administrators and the developer stay');
    assert.equal(get('rootAces-after'), 0);
    assert.match(String(get('forget-root-attributes')), /^ok$|not recorded|still there/, 'forgetting an already removed record is harmless');
    assert.match(String(get('remove-folder with link')), /contains links; not deleting/);
    assert.equal(get('link target intact'), true);
    for (const f of ['runtime', 'work', 'sandbox']) assert.equal(get(`remove-folder ${f}`), 'ok', f);
    assert.equal(get('sandbox gone'), true);
    assert.equal(get('folders-after'), 0);

    // Membership: the fixed statement binds (under -WhatIf: nothing changes); the pre-fix statement fails to bind, as in the real run.
    if (get('elevated') === true) {
      t.diagnostic('elevated session: the -WhatIf membership check is skipped');
    } else {
      assert.equal(get('add-member-whatif'), 'ok');
      assert.match(stdout, /What if: Performing the operation "Add member [^"]+" on target "S-1-5-32-546"/, 'the cmdlet accepted the member and stopped at -WhatIf');
      assert.equal(get('guests-unchanged'), true);
      assert.match(String(get('pre-fix-binding')), /Cannot bind parameter 'Member'.*SecurityIdentifier.*LocalPrincipal/s);
    }
    // A membership failure leaves the journal pending (recovered by the planner below).
    assert.match(String(get('member-failure')), /is not the recorded account|Unexpected group reference/);
    const journal = SetupStateSchema.parse(JSON.parse(String(get('journal-after-failure'))));
    assert.equal(journal.pending?.kind, 'add-member');

    // Rollback cmdlets bind their SID parameters from the journal's strings (-WhatIf stops them before any lookup or change).
    for (const name of ['remove-user-missing', 'remove-group-missing']) assert.equal(get(name), 'ok', name);
    assert.match(stdout, /What if: Performing the operation "Remove local user" on target "S-1-5-21-1-2-3-999998"/);
    assert.match(stdout, /What if: Performing the operation "Remove local group" on target "S-1-5-21-1-2-3-999997"/);
    assert.equal(get('remove-profile-missing'), 'ok', 'no profile for an unknown SID: nothing removed');
    assert.equal(get('journal valid at end'), true);
  });
});

/**
 * Real Windows behavior behind the root-attributes ACE (Step 1D.2G fix): Node resolves a script's path
 * with lstat() on every component, and a direct child of a volume root that grants nothing makes it
 * fail (EPERM), as the second real account check showed for C:\td-eval. The developer's non-elevated
 * token stands in for td-eval (both have Bypass traverse checking; Administrators is deny-only). A
 * disposable folder directly under C:\ is created, written with SetFileSecurityW (WRITE_DAC only, so
 * cleanup can't get stuck), and always deleted. Skipped, not faked, when elevated or when C:\ refuses.
 */
describe('a direct child of the volume root: what Node needs on it (real Windows, disposable folder)', { skip: process.platform !== 'win32' && 'Windows only', timeout: 180_000 }, () => {
  test('no grant and ReadAttributes alone fail like C:\\td-eval did; exactly ReadAttributes + Synchronize lets Node start, and listing, writing, work and runtime stay denied', async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'td-rootlab-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'lab.ps1');
    await writeFile(file, ROOT_LAB_SCRIPT);
    let stdout = '';
    try {
      ({ stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, '-Node', process.execPath], { windowsHide: true, timeout: 150_000 }));
    } catch (error) {
      stdout = (error as { stdout: string }).stdout;
    }
    const skip = /TD-LAB-SKIP (.+)/.exec(stdout);
    if (skip) return t.skip(skip[1]);
    const rows = new Map(stdout.split(/\r?\n/).filter((l) => l.startsWith('TD-LAB ')).map((l) => JSON.parse(l.slice(7)) as { variant: string; node: string; listParent: string; writeParent: string; readWork: string; listWork: string; writeRuntime: string; runtimeGotRootAce: boolean }).map((r) => [r.variant, r]));
    assert.match(stdout, /TD-LAB-CLEANED True/, 'the lab folder was deleted');
    assert.deepEqual([...rows.keys()], ['none', 'read-attributes', 'read-attributes+synchronize']);
    assert.match(rows.get('none')!.node, /EPERM.*lstat/, 'reproduces the real failure');
    assert.match(rows.get('read-attributes')!.node, /EPERM.*lstat/, 'ReadAttributes alone is not enough (opening asks for Synchronize too)');
    assert.equal(rows.get('read-attributes+synchronize')!.node, 'started');
    for (const r of rows.values()) {
      assert.deepEqual([r.listParent, r.writeParent, r.readWork, r.listWork, r.writeRuntime], ['denied', 'denied', 'denied', 'denied', 'denied'], r.variant);
      assert.equal(r.runtimeGotRootAce, false, `${r.variant}: nothing inherited by runtime`);
    }
  });
});

const ROOT_LAB_SCRIPT = String.raw`param([string]$Node)
Set-StrictMode -Version 3.0
$ErrorActionPreference = 'Stop'
$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
if ((New-Object System.Security.Principal.WindowsPrincipal $identity).IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)) { Write-Output 'TD-LAB-SKIP elevated: Administrators would grant access'; exit 0 }
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class TdRootLab {
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool SetFileSecurityW(string name, int info, byte[] sd);
  public static void Set(string path, string sddl) {
    var sd = new System.Security.AccessControl.RawSecurityDescriptor(sddl);
    var bytes = new byte[sd.BinaryLength]; sd.GetBinaryForm(bytes, 0);
    if (!SetFileSecurityW(path, unchecked((int)0x80000004), bytes)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
  }
}
'@
$me = $identity.User.Value
$p = 'C:\td-lab-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
try { New-Item -ItemType Directory -Path $p -ErrorAction Stop | Out-Null } catch { Write-Output 'TD-LAB-SKIP C:\ refused a new folder'; exit 0 }
$r = Join-Path $p 'runtime'; $bin = Join-Path $r 'bin'; $w = Join-Path $p 'work'
$script = Join-Path $bin 'x.js'; $secret = Join-Path $w 'secret.txt'
try {
  New-Item -ItemType Directory -Path $bin, $w -Force | Out-Null
  [System.IO.File]::WriteAllText($script, "console.log('started')"); [System.IO.File]::WriteAllText($secret, 'TD-LAB')
  $admins = '(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)'
  [TdRootLab]::Set($script, "D:P$admins(A;;0x1200a9;;;$me)"); [TdRootLab]::Set($bin, "D:P$admins(A;OICI;0x1200a9;;;$me)"); [TdRootLab]::Set($r, "D:P$admins(A;OICI;0x1200a9;;;$me)")
  [TdRootLab]::Set($secret, "D:P$admins"); [TdRootLab]::Set($w, "D:P$admins")
  $variants = [ordered]@{ 'none' = ''; 'read-attributes' = "(A;;0x80;;;$me)"; 'read-attributes+synchronize' = "(A;;0x100080;;;$me)" }
  foreach ($name in $variants.Keys) {
    # OWNER RIGHTS (OW) keeps only WRITE_DAC: like td-eval, the developer gets no implicit read here.
    [TdRootLab]::Set($p, "D:P$admins(A;;0x40000;;;OW)" + $variants[$name])
    $out = & { $ErrorActionPreference = 'Continue'; & $Node $script 2>&1 } | Out-String
    $nodeResult = if ($LASTEXITCODE -eq 0 -and $out -match 'started') { 'started' } else { ([regex]::Match($out, 'Error: \w+: [^\r\n]+')).Value }
    $try = { param($b) try { & $b | Out-Null; 'allowed' } catch { 'denied' } }
    $row = [ordered]@{
      variant = $name; node = $nodeResult
      listParent = & $try { Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop }
      writeParent = & $try { [System.IO.File]::WriteAllText((Join-Path $p 'probe.tmp'), 'x') }
      readWork = & $try { [System.IO.File]::ReadAllText($secret) }
      listWork = & $try { Get-ChildItem -LiteralPath $w -Force -ErrorAction Stop }
      writeRuntime = & $try { [System.IO.File]::WriteAllText((Join-Path $r 'probe.tmp'), 'x') }
      runtimeGotRootAce = [bool](@((Get-Acl -LiteralPath $r).Access | Where-Object { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value -eq $me -and [int]$_.FileSystemRights -eq 0x100080 }).Count)
    }
    Write-Output ('TD-LAB ' + (ConvertTo-Json -Compress $row))
  }
} finally {
  foreach ($x in $p, $r, $bin, $script, $w, $secret) { if (Test-Path -LiteralPath $x) { try { [TdRootLab]::Set($x, "D:P(A;OICI;FA;;;$me)") } catch { } } }
  Remove-Item -LiteralPath $p -Recurse -Force -ErrorAction SilentlyContinue
  Write-Output ('TD-LAB-CLEANED ' + (-not (Test-Path -LiteralPath $p)))
}
`;

/** The scenario setup.ps1's extracted functions run (see the describe above). No backticks or ${ in it. */
const ACTIONS_SCENARIO = String.raw`
$GuestsSid = 'S-1-5-32-546'
function Emit($Name, $Value) { Write-Output ('TD-RESULT ' + (ConvertTo-Json -Compress -Depth 6 ([ordered]@{ name = $Name; value = $Value }))) }
function Try-Run($Name, [scriptblock]$Block) { try { & $Block; Emit $Name 'ok' } catch { Emit $Name ('error: ' + $_.Exception.Message) } }
function Aces($Path) {
  $a = (Get-Item -LiteralPath $Path -Force).GetAccessControl([System.Security.AccessControl.AccessControlSections]::Access)
  [ordered]@{ protected = $a.AreAccessRulesProtected; aces = @($a.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) | ForEach-Object { '{0}|{1}|{2}|{3}|{4}|{5}' -f $_.IdentityReference.Value, $_.AccessControlType, (ConvertTo-Rights ([int]$_.FileSystemRights)), [int]$_.InheritanceFlags, [int]$_.PropagationFlags, $(if ($_.IsInherited) { 'inh' } else { 'exp' }) }) }
}
# Actions shaped as setup.ps1 receives them from the planner (JSON, then ConvertFrom-Json).
function New-Act($Hash) { ($Hash | ConvertTo-Json -Depth 6) | ConvertFrom-Json }
function Add-Unrelated($Path, $Inherit) {
  $item = Get-Item -LiteralPath $Path -Force
  $acl = $item.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Access)
  $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule((New-Object System.Security.Principal.SecurityIdentifier 'S-1-5-32-547'), 'Read', $Inherit, 'None', 'Allow')))
  $item.SetAccessControl($acl)
}
Emit 'ps' $PSVersionTable.PSVersion.Major
Emit 'elevated' ((New-Object System.Security.Principal.WindowsPrincipal ([System.Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator))

# A journal as a resumed run loads it (ConvertFrom-Json), with the stand-in group recorded.
$fresh = [pscustomobject][ordered]@{ schema = 2; computer = $Computer; account = $null; group = [ordered]@{ name = $Group; sid = $GuestsSid; nonce = 'a1b2c3' }; denyAces = @(); fileDenies = @(); rootAces = @(); folders = @(); credentialFile = $null; pending = $null }
Save-State $fresh
$State = Get-Content -LiteralPath $StateFile -Raw -Encoding UTF8 | ConvertFrom-Json

# --- repository deny ---
New-Item -ItemType Directory -Path (Join-Path $DenyRoot 'sub') -Force | Out-Null
$child = Join-Path $DenyRoot 'sub\file.txt'
[System.IO.File]::WriteAllText($child, 'x')
Add-Unrelated $DenyRoot 'ContainerInherit, ObjectInherit'
Try-Run 'add-deny-ace' { Invoke-SetupAction (New-Act @{ kind = 'add-deny-ace'; target = $DenyRoot; group = "$Computer\$Group"; description = 'test'; requiresElevation = $false }) $State $null }
Emit 'deny-root-acl' (Aces $DenyRoot)
Emit 'deny-child-acl' (Aces $child)
$rec = @($State.denyAces)[0]
Emit 'deny-test-ace' (Test-DenyAce (New-Act $rec))
Try-Run 'remove-deny-ace' { Invoke-RemovalAction (New-Act @{ kind = 'remove-deny-ace'; target = $DenyRoot; ace = $rec; description = 'test'; requiresElevation = $false }) $State }
Emit 'deny-root-acl-after' (Aces $DenyRoot)
Emit 'deny-child-acl-after' (Aces $child)
Emit 'denyAces-after' @($State.denyAces).Count

# --- targeted file deny ---
$creds = Join-Path $Root 'creds'
New-Item -ItemType Directory -Path $creds | Out-Null
$fileA = Join-Path $creds '.env.local'
$fileB = Join-Path $creds 'debug.keystore'
[System.IO.File]::WriteAllText($fileA, 'TD-CONTENT-A')
[System.IO.File]::WriteAllText($fileB, 'TD-CONTENT-B')
Add-Unrelated $fileA 'None'
$inventory = [pscustomobject]@{ protectedFiles = [pscustomobject]@{ files = @([pscustomobject]@{ path = $fileA }, [pscustomobject]@{ path = $fileB }) } }
$idA = Get-FileIdentity $fileA
Try-Run 'add-file-deny-wrong-id' { Invoke-SetupAction (New-Act @{ kind = 'add-file-deny'; target = $fileA; group = $GuestsSid; fileId = '00000000-0000000000000000'; description = 'test'; requiresElevation = $false }) $State $null }
Emit 'file-acl-after-refusal' (Aces $fileA)
Try-Run 'add-file-deny' { Invoke-SetupAction (New-Act @{ kind = 'add-file-deny'; target = $fileA; group = $GuestsSid; fileId = $idA.fileId; description = 'test'; requiresElevation = $false }) $State $null }
Emit 'file-acl' (Aces $fileA)
Emit 'file-content-unchanged' ([System.IO.File]::ReadAllText($fileA) -eq 'TD-CONTENT-A')
$frec = @($State.fileDenies | Where-Object { $_.path -ceq $fileA })[0]
Emit 'file-recorded-id-matches' ($frec.fileId -eq $idA.fileId)
Try-Run 'remove-file-deny' { Invoke-RemovalAction (New-Act @{ kind = 'remove-file-deny'; target = $fileA; ace = $frec; description = 'test'; requiresElevation = $false }) $State }
Emit 'file-acl-after-remove' (Aces $fileA)
$idB = Get-FileIdentity $fileB
Try-Run 'add-file-deny-b' { Invoke-SetupAction (New-Act @{ kind = 'add-file-deny'; target = $fileB; group = $GuestsSid; fileId = $idB.fileId; description = 'test'; requiresElevation = $false }) $State $null }
$brec = @($State.fileDenies | Where-Object { $_.path -ceq $fileB })[0]
Remove-Item -LiteralPath $fileB -Force
[System.IO.File]::WriteAllText($fileB, 'TD-CONTENT-B')
Try-Run 'remove-file-deny-replaced' { Invoke-RemovalAction (New-Act @{ kind = 'remove-file-deny'; target = $fileB; ace = $brec; description = 'test'; requiresElevation = $false }) $State }
Try-Run 'forget-file-deny-replaced' { Invoke-RemovalAction (New-Act @{ kind = 'forget-record'; record = 'file-deny'; target = $fileB; ace = $brec; description = 'test'; requiresElevation = $false }) $State }
Emit 'fileDenies-after' @($State.fileDenies).Count

# --- sandbox folders ---
foreach ($f in @(@($SandboxRoot, $false, 'sandbox'), @((Join-Path $SandboxRoot 'runtime'), $true, 'runtime'), @((Join-Path $SandboxRoot 'work'), $false, 'work'))) {
  $target = $f[0]; $grant = $f[1]; $label = $f[2]
  Try-Run "create-folder $label" { Invoke-SetupAction (New-Act @{ kind = 'create-folder'; target = $target; grantGroupRead = $grant; description = 'test'; requiresElevation = $false }) $State $null }
  if (Test-Path -LiteralPath $target) { Emit "acl $label" (Aces $target); Emit "folder-acl-test $label" (Test-FolderAcl $target) }
}
Try-Run 'create-folder again' { Invoke-SetupAction (New-Act @{ kind = 'create-folder'; target = (Join-Path $SandboxRoot 'work'); grantGroupRead = $false; description = 'test'; requiresElevation = $false }) $State $null }

# --- the root-attributes ACE on the sandbox root ---
Try-Run 'add-root-attributes' { Invoke-SetupAction (New-Act @{ kind = 'add-root-attributes'; target = $SandboxRoot; group = $GuestsSid; description = 'test'; requiresElevation = $false }) $State $null }
Emit 'root-acl-with-attributes' (Aces $SandboxRoot)
Emit 'runtime-acl-after-root' (Aces (Join-Path $SandboxRoot 'runtime'))
Emit 'work-acl-after-root' (Aces (Join-Path $SandboxRoot 'work'))
Emit 'root-test-folder-acl' (Test-FolderAcl $SandboxRoot)
Emit 'rootAces-recorded' @($State.rootAces).Count
# --- the same ACE on the work folder (sandbox sessions); never on runtime or anywhere else ---
Try-Run 'add-root-attributes on work' { Invoke-SetupAction (New-Act @{ kind = 'add-root-attributes'; target = (Join-Path $SandboxRoot 'work'); group = $GuestsSid; description = 'test'; requiresElevation = $false }) $State $null }
Emit 'work-acl-with-attributes' (Aces (Join-Path $SandboxRoot 'work'))
Emit 'rootAces-with-work' @($State.rootAces).Count
Try-Run 'add-root-attributes on runtime' { Invoke-SetupAction (New-Act @{ kind = 'add-root-attributes'; target = (Join-Path $SandboxRoot 'runtime'); group = $GuestsSid; description = 'test'; requiresElevation = $false }) $State $null }
$wrec = @($State.rootAces | Where-Object { $_.path -eq (Join-Path $SandboxRoot 'work') })[0]
Try-Run 'remove-root-attributes work' { Invoke-RemovalAction (New-Act @{ kind = 'remove-root-attributes'; target = $wrec.path; ace = $wrec; description = 'test'; requiresElevation = $false }) $State }
Emit 'work-acl-after-remove' (Aces (Join-Path $SandboxRoot 'work'))
Try-Run 'add-root-attributes again' { Invoke-SetupAction (New-Act @{ kind = 'add-root-attributes'; target = $SandboxRoot; group = $GuestsSid; description = 'test'; requiresElevation = $false }) $State $null }
$plainFolder = Join-Path $Root 'inheriting-root'
New-Item -ItemType Directory -Path $plainFolder | Out-Null
Try-Run 'add-root-attributes on an inheriting folder' { $SandboxRoot = $plainFolder; Invoke-SetupAction (New-Act @{ kind = 'add-root-attributes'; target = $plainFolder; group = $GuestsSid; description = 'test'; requiresElevation = $false }) $State $null }
Emit 'inheriting-folder-untouched' (-not (@((Aces $plainFolder).aces) -match '^S-1-5-32-546'))
$rrec = @($State.rootAces)[0]
Try-Run 'remove-root-attributes' { Invoke-RemovalAction (New-Act @{ kind = 'remove-root-attributes'; target = $SandboxRoot; ace = $rrec; description = 'test'; requiresElevation = $false }) $State }
Emit 'root-acl-after-remove' (Aces $SandboxRoot)
Emit 'rootAces-after' @($State.rootAces).Count
Try-Run 'forget-root-attributes' { Invoke-RemovalAction (New-Act @{ kind = 'forget-record'; record = 'root-attributes'; target = $SandboxRoot; ace = $rrec; description = 'test'; requiresElevation = $false }) $State }
$outside = Join-Path $Root 'outside'
New-Item -ItemType Directory -Path $outside | Out-Null
[System.IO.File]::WriteAllText((Join-Path $outside 'keep.txt'), 'keep')
$link = Join-Path $SandboxRoot 'work\link'
cmd /c mklink /J "$link" "$outside" | Out-Null
Try-Run 'remove-folder with link' { Invoke-RemovalAction (New-Act @{ kind = 'remove-folder'; target = (Join-Path $SandboxRoot 'work'); description = 'test'; requiresElevation = $false }) $State }
Emit 'link target intact' (Test-Path -LiteralPath (Join-Path $outside 'keep.txt'))
cmd /c rmdir "$link" | Out-Null
foreach ($label in 'runtime', 'work', 'sandbox') {
  $target = if ($label -eq 'sandbox') { $SandboxRoot } else { Join-Path $SandboxRoot $label }
  Try-Run "remove-folder $label" { Invoke-RemovalAction (New-Act @{ kind = 'remove-folder'; target = $target; description = 'test'; requiresElevation = $false }) $State }
}
Emit 'sandbox gone' (-not (Test-Path -LiteralPath $SandboxRoot))
Emit 'folders-after' @($State.folders).Count

# --- membership (never changes anything: -WhatIf, and skipped when elevated) ---
$elevated = (New-Object System.Security.Principal.WindowsPrincipal ([System.Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $elevated) {
  $me = Get-LocalUser -Name $Account
  $State.account = [pscustomobject]@{ name = $Account; sid = $me.SID.Value; nonce = 'd4e5f6' }
  $before = @(Get-MemberSids 'Guests') -join ','
  $WhatIfPreference = $true
  Try-Run 'add-member-whatif' { Invoke-SetupAction (New-Act @{ kind = 'add-member'; target = "$Computer\$Account"; group = $GuestsSid; description = 'test'; requiresElevation = $true }) $State $null }
  Try-Run 'pre-fix-binding' { Add-LocalGroupMember -SID $GuestsSid -Member $me.SID }
  $WhatIfPreference = $false
  Emit 'guests-unchanged' ((@(Get-MemberSids 'Guests') -join ',') -eq $before)
  $State.account = $null
}
# A membership failure after its intent was journaled (as the main loop does): the journal stays pending.
$State.account = [pscustomobject]@{ name = $Account; sid = 'S-1-5-21-1-2-3-999998'; nonce = 'd4e5f6' }
$act = New-Act @{ kind = 'add-member'; target = "$Computer\$Account"; group = 'S-1-5-21-1-2-3-999999'; description = 'test'; requiresElevation = $true }
$State.pending = [ordered]@{ kind = $act.kind; target = $act.target; nonce = $null; startedAt = [DateTime]::UtcNow.ToString('o') }
Save-State $State
Try-Run 'member-failure' { Invoke-SetupAction $act $State $null }
Emit 'journal-after-failure' ([System.IO.File]::ReadAllText($StateFile))

# --- rollback cmdlets bind their SID parameters (unknown principals; -WhatIf) ---
$WhatIfPreference = $true
$State.account = [pscustomobject]@{ name = 'td-missing'; sid = 'S-1-5-21-1-2-3-999998'; nonce = 'd4e5f6' }
Try-Run 'remove-profile-missing' { Invoke-RemovalAction (New-Act @{ kind = 'remove-profile'; target = 'C:\Users\td-missing'; sid = 'S-1-5-21-1-2-3-999998'; description = 'test'; requiresElevation = $true }) $State }
Try-Run 'remove-user-missing' { Invoke-RemovalAction (New-Act @{ kind = 'remove-user'; target = "$Computer\td-missing"; sid = 'S-1-5-21-1-2-3-999998'; description = 'test'; requiresElevation = $true }) $State }
$State.group = [pscustomobject]@{ name = 'td-missing-g'; sid = 'S-1-5-21-1-2-3-999997'; nonce = 'a1b2c3' }
Try-Run 'remove-group-missing' { Invoke-RemovalAction (New-Act @{ kind = 'remove-group'; target = "$Computer\td-missing-g"; sid = 'S-1-5-21-1-2-3-999997'; description = 'test'; requiresElevation = $true }) $State }
$WhatIfPreference = $false
$State.pending = $null
Save-State $State
Emit 'journal valid at end' ($null -ne (Get-Content -LiteralPath $StateFile -Raw | ConvertFrom-Json))
`;
