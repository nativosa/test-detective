#Requires -Version 5.1
<#
.SYNOPSIS
  Plans, applies, verifies or removes the OS-enforced evaluation sandbox (R4b Step 1D).

.DESCRIPTION
  Default (no switch): read-only. Collects an inventory of the evaluation account and group, the
  ACLs of the deny root (always the repository this script lives in, e.g. C:\GIT\test-detective;
  there is no parameter for it) and of every item below it, the folder next to the repository
  (searched for copies of the answers and for sensitive-looking files, names and ACLs only), the
  developer's private folders, the sandbox folders, the files listed for targeted protection in
  %LOCALAPPDATA%\test-detective\eval-protected-files.json (metadata and ACLs only, never their
  contents) and this script's own journal, and prints every change -Apply would make, with the
  plan's SHA-256. The decisions are made by
  src/eval/sandbox/setup-plan.ts (unit-tested), run through the minimal entry point setup-cli.ts;
  this script only collects facts and executes the planned actions through fixed functions.

  -Apply -PlanSha256 <hash>   Executes exactly the reviewed plan (refuses if the hash differs or a
                              blocker exists). Creating the account and group needs an elevated shell.
  -Remove -PlanSha256 <hash>  Rolls back only what the journal records this script created.
  -Verify                     Read-only checks of the applied state. Exit 0 when all pass.
  -InventoryOnly              Read-only: prints the inventory JSON (for review and tests).
  -WhatIf                     With -Apply or -Remove: describes every change and makes none.
  -Json                       Prints the plan or report as JSON only.

  The credential, the journal and the observed token always live in
  %LOCALAPPDATA%\test-detective\ under fixed names; no other destination is accepted, and a link
  there is refused. Every change is journaled as pending before it starts and confirmed after it,
  with atomic writes, so an interrupted run is reconciled (exact identities only) or rolled back.

  Never prints or logs the password. Never touches shadow copies, system-wide security policy,
  other accounts, or ACEs it did not add.

.NOTES
  Exit codes: 0 done / nothing blocked / verification passed, 1 refused or error, 2 blocked or
  verification failed.
#>
[CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = 'High')]
param(
  [switch]$Apply,
  [switch]$Remove,
  [switch]$Verify,
  [switch]$InventoryOnly,
  [string]$PlanSha256,
  [switch]$Json,
  [string]$Account = 'td-eval',
  [string]$Group = 'td-eval-sandbox',
  [string]$SandboxRoot = 'C:\td-eval'
)

Set-StrictMode -Version 3.0
$ErrorActionPreference = 'Stop'

$Marker = 'test-detective evaluation sandbox (R4b)'
$NamePattern = '^[A-Za-z][A-Za-z0-9-]{1,19}$'
$DrivePath = '^[A-Za-z]:\\[^\\<>:"|?*]+(\\[^\\<>:"|?*]+)*$'
$RepoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).ProviderPath
$Node = Join-Path $env:ProgramFiles 'nodejs\node.exe'
$Cli = Join-Path $RepoRoot 'src\eval\sandbox\setup-cli.ts'
$Computer = $env:COMPUTERNAME

function Stop-Setup([string]$Message, [int]$Code = 1) {
  [Console]::Error.WriteLine("setup.ps1: $Message")
  exit $Code
}

# The on-disk spelling of a drive path: every existing component as the directory lists it (long name, its own
# casing; an 8.3 alias resolves to the long name), the drive letter upper-case, a missing tail as given. The plan
# and its hash then don't depend on how the path was typed. Nothing is followed or created; "." / ".." and
# components Windows would trim (trailing dots or spaces) are refused.
function Resolve-OnDiskPath([string]$Path) {
  if ($Path -notmatch $DrivePath) { throw "Not an absolute drive path: $Path" }
  $parts = $Path.Split('\')
  $current = $parts[0].ToUpperInvariant() + '\'
  $exists = $true
  for ($i = 1; $i -lt $parts.Count; $i++) {
    $part = $parts[$i]
    if ($part -eq '.' -or $part -eq '..' -or $part -ne $part.TrimEnd(' ', '.')) { throw "Path component '$part' in $Path is not allowed." }
    if ($exists) {
      try { $found = @(([System.IO.DirectoryInfo]$current).GetFileSystemInfos($part)) }
      catch { throw "Cannot read the on-disk spelling of $current\$part ($($_.Exception.GetType().Name))." }
      if ($found.Count -gt 1) { throw "$current has more than one entry matching '$part'." }
      if ($found.Count -eq 1) { $part = $found[0].Name } else { $exists = $false }
    }
    $current = if ($i -eq 1) { $current + $part } else { "$current\$part" }
  }
  if ($current -notmatch $DrivePath) { throw "Not an absolute drive path: $current" }
  $current
}

function Get-CanonicalPath([string]$Path) {
  try { Resolve-OnDiskPath $Path } catch { Stop-Setup $_.Exception.Message }
}

# ---------------------------------------------------------------------------
# Arguments

$modes = @(@($Apply, $Remove, $Verify, $InventoryOnly) | Where-Object { $_ })
if ($modes.Count -gt 1) { Stop-Setup 'Use at most one of -Apply, -Remove, -Verify and -InventoryOnly.' }
$Mode = if ($Apply) { 'apply' } elseif ($Remove) { 'remove' } elseif ($Verify) { 'verify' } elseif ($InventoryOnly) { 'inventory' } else { 'plan' }
if ($WhatIfPreference -and $Mode -notin 'apply', 'remove') { Stop-Setup '-WhatIf applies to -Apply and -Remove; the other modes never change anything.' }
foreach ($n in $Account, $Group) { if ($n -notmatch $NamePattern) { Stop-Setup "Invalid account or group name: $n" } }
if ($Account -eq $Group) { Stop-Setup 'The account and the group need different names.' }
# The deny root is the repository itself (R4b Step 1D.2E), in its on-disk spelling, so plan, Apply,
# Verify and Remove always name the same folder. The planner refuses a drive root or a path reached
# through a link.
$RepoRoot = Get-CanonicalPath $RepoRoot
$DenyRoot = $RepoRoot
if (-not $env:LOCALAPPDATA) { Stop-Setup 'LOCALAPPDATA is not set.' }
# The application-private folder: fixed file names, never a parameter (no arbitrary destinations).
$SecretDir = Join-Path $env:LOCALAPPDATA 'test-detective'
$CredentialFile = Join-Path $SecretDir 'eval-account.xml'
$StateFile = Join-Path $SecretDir 'eval-sandbox-state.json'
$TokenFile = Join-Path $SecretDir 'eval-token.json'
# The developer's private list of files for targeted protection (Step 1D.2F); never in the repository.
$ProtectedListFile = Join-Path $SecretDir 'eval-protected-files.json'
foreach ($p in $SandboxRoot, $SecretDir) { if ($p -notmatch $DrivePath) { Stop-Setup "Not an absolute drive path: $p" } }
$SandboxRoot = Get-CanonicalPath $SandboxRoot
foreach ($p in $SecretDir, $CredentialFile, $StateFile, "$StateFile.tmp", $TokenFile, $ProtectedListFile) {
  $existing = Get-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue
  if ($existing -and ($existing.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { Stop-Setup "$p is a link; refusing to read or write through it." }
}
if (-not (Test-Path -LiteralPath $Node -PathType Leaf)) { Stop-Setup "Node not found at $Node" }

# ---------------------------------------------------------------------------
# Read-only inventory

function ConvertTo-Rights([int]$Value) { [BitConverter]::ToUInt32([BitConverter]::GetBytes($Value), 0) }

$script:SidNames = @{}
function Get-SidName([string]$Sid) {
  if (-not $script:SidNames.ContainsKey($Sid)) {
    $name = $Sid
    try { $name = (New-Object System.Security.Principal.SecurityIdentifier $Sid).Translate([System.Security.Principal.NTAccount]).Value } catch { }
    $script:SidNames[$Sid] = $name
  }
  $script:SidNames[$Sid]
}

function ConvertTo-AceRecord($Rule) {
  $sid = $Rule.IdentityReference.Value
  [ordered]@{
    identity    = Get-SidName $sid
    sid         = $sid
    type        = "$($Rule.AccessControlType)"
    rights      = ConvertTo-Rights ([int]$Rule.FileSystemRights)
    inherited   = [bool]$Rule.IsInherited
    inheritance = [int]$Rule.InheritanceFlags
    propagation = [int]$Rule.PropagationFlags
  }
}

function Get-AceList($Acl) {
  $list = New-Object System.Collections.Generic.List[object]
  foreach ($r in $Acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) { $list.Add((ConvertTo-AceRecord $r)) }
  , $list.ToArray()
}

function Get-PathInventory([string]$Path) {
  $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
  if (-not $item) { return [ordered]@{ path = $Path; exists = $false; owner = $null; ownerSid = $null; protected = $null; aces = @() } }
  $acl = $item.GetAccessControl([System.Security.AccessControl.AccessControlSections]'Access, Owner')
  $owner = $null
  $ownerSid = $null
  try { $ownerSid = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value; $owner = Get-SidName $ownerSid } catch { }
  [ordered]@{ path = $Path; exists = $true; owner = $owner; ownerSid = $ownerSid; protected = [bool]$acl.AreAccessRulesProtected; aces = (Get-AceList $acl) }
}

function Get-MemberSids([string]$GroupName) {
  $sids = New-Object System.Collections.Generic.List[string]
  $adsi = [ADSI]"WinNT://$Computer/$GroupName,group"
  foreach ($m in @($adsi.psbase.Invoke('Members'))) {
    $bytes = $m.GetType().InvokeMember('objectSid', 'GetProperty', $null, $m, $null)
    $sids.Add((New-Object System.Security.Principal.SecurityIdentifier($bytes, 0)).Value)
  }
  , $sids.ToArray()
}

function Get-GroupNameBySid([string]$Sid) {
  (New-Object System.Security.Principal.SecurityIdentifier $Sid).Translate([System.Security.Principal.NTAccount]).Value.Split('\')[-1]
}

function Get-PrincipalInventory([string]$Name, [string]$Kind, [string]$GroupSid) {
  $obj = if ($Kind -eq 'user') { Get-LocalUser -Name $Name -ErrorAction SilentlyContinue } else { Get-LocalGroup -Name $Name -ErrorAction SilentlyContinue }
  if (-not $obj) { return [ordered]@{ name = $Name; exists = $false; sid = $null; description = $null; memberships = @(); enabled = $null; profilePath = $null } }
  $sid = $obj.SID.Value
  $memberships = New-Object System.Collections.Generic.List[string]
  $profilePath = $null
  $enabled = $null
  if ($Kind -eq 'user') {
    $enabled = [bool]$obj.Enabled
    $groups = @('S-1-5-32-544', 'S-1-5-32-545')
    if ($GroupSid) { $groups += $GroupSid }
    foreach ($g in $groups) { if ((Get-MemberSids (Get-GroupNameBySid $g)) -contains $sid) { $memberships.Add($g) } }
    $userProfile = Get-CimInstance Win32_UserProfile -Filter "SID='$sid'" -ErrorAction SilentlyContinue
    if ($userProfile) { $profilePath = $userProfile.LocalPath }
  } else {
    foreach ($m in (Get-MemberSids $Name)) { $memberships.Add($m) }
  }
  [ordered]@{ name = $obj.Name; exists = $true; sid = $sid; description = $obj.Description; memberships = $memberships.ToArray(); enabled = $enabled; profilePath = $profilePath }
}

# Groups every item below $Root by its ACL as it matters for the evaluation account (folder or file,
# protected or not, an untrusted owner, all ACEs of untrusted principals), counting each item in
# exactly one shape. Never follows links (they are listed), counts every unreadable item as an
# error, and marks the scan truncated when there are more distinct shapes than it keeps.
function Get-AclShapes([string]$Root, [string[]]$TrustedSids, [int]$ShapeLimit = 400, [int]$TopLimit = 200) {
  if (-not (Test-Path -LiteralPath $Root -PathType Container)) {
    return [ordered]@{ root = $Root; scanned = 0; topLevel = @(); topLevelTruncated = $false; shapes = @(); truncated = $false; reparsePoints = @(); errors = 0 }
  }
  $byKey = @{}
  $shapes = New-Object System.Collections.Generic.List[object]
  $reparse = New-Object System.Collections.Generic.List[object]
  $top = New-Object System.Collections.Generic.List[string]
  $scanned = 0; $errors = 0; $truncated = $false; $topTruncated = $false
  $sections = [System.Security.AccessControl.AccessControlSections]'Access, Owner'
  $sidType = [System.Security.Principal.SecurityIdentifier]
  $stack = New-Object System.Collections.Generic.Stack[object]
  $stack.Push(@((New-Object System.IO.DirectoryInfo ("\\?\" + $Root)), $true))
  while ($stack.Count -gt 0) {
    $frame = $stack.Pop()
    try { $entries = $frame[0].GetFileSystemInfos() } catch { $errors++; continue }
    foreach ($e in $entries) {
      $scanned++
      $display = $e.FullName.Substring(4)
      if ($frame[1]) { if ($top.Count -lt $TopLimit) { $top.Add($e.Name) } else { $topTruncated = $true } }
      if ($e.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
        $target = $null
        try { $target = @((Get-Item -LiteralPath $display -Force).Target)[0] } catch { }
        if ($reparse.Count -lt 200) { $reparse.Add([ordered]@{ path = $display; target = $target }) }
        continue
      }
      try {
        $acl = $e.GetAccessControl($sections)
        $owner = $acl.GetOwner($sidType).Value
        $rules = @($acl.GetAccessRules($true, $true, $sidType))
      } catch { $errors++; continue }
      if ($TrustedSids -contains $owner) { $owner = $null }
      $kept = New-Object System.Collections.Generic.List[object]
      $parts = New-Object System.Collections.Generic.List[string]
      foreach ($r in $rules) {
        if ($TrustedSids -contains $r.IdentityReference.Value) { continue }
        $kept.Add($r)
        $parts.Add("$($r.IdentityReference.Value)/$($r.AccessControlType)/$([int]$r.FileSystemRights)/$($r.IsInherited)/$([int]$r.InheritanceFlags)/$([int]$r.PropagationFlags)")
      }
      $container = $e -is [System.IO.DirectoryInfo]
      $key = "$container|$($acl.AreAccessRulesProtected)|$owner|$($parts -join ';')"
      $shape = $byKey[$key]
      if ($null -eq $shape) {
        if ($shapes.Count -ge $ShapeLimit) { $truncated = $true } else {
          $aces = New-Object System.Collections.Generic.List[object]
          foreach ($r in $kept) { $aces.Add((ConvertTo-AceRecord $r)) }
          $shape = [ordered]@{ container = $container; protected = [bool]$acl.AreAccessRulesProtected; owner = $owner; aces = $aces.ToArray(); count = 0; samples = (New-Object System.Collections.Generic.List[string]) }
          $byKey[$key] = $shape
          $shapes.Add($shape)
        }
      }
      if ($null -ne $shape) {
        $shape.count++
        if ($shape.samples.Count -lt 3) { $shape.samples.Add($display) }
      }
      if ($container) { $stack.Push(@($e, $false)) }
    }
  }
  foreach ($s in $shapes) { $s.samples = $s.samples.ToArray() }
  [ordered]@{ root = $Root; scanned = $scanned; topLevel = $top.ToArray(); topLevelTruncated = $topTruncated; shapes = $shapes.ToArray(); truncated = $truncated; reparsePoints = $reparse.ToArray(); errors = $errors }
}

# Counts links under a folder without following any (Get-ChildItem -Recurse may follow junctions in 5.1).
function Get-ReparseCount([string]$Root) {
  if (-not (Test-Path -LiteralPath $Root -PathType Container)) { return 0 }
  $count = 0
  $stack = New-Object System.Collections.Generic.Stack[System.IO.DirectoryInfo]
  $stack.Push((New-Object System.IO.DirectoryInfo ("\\?\" + $Root)))
  while ($stack.Count -gt 0) {
    foreach ($e in $stack.Pop().GetFileSystemInfos()) {
      if ($e.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { $count++ } elseif ($e -is [System.IO.DirectoryInfo]) { $stack.Push($e) }
    }
  }
  $count
}

# The components of a drive path that are links (junctions, symlinks): the path is then an alias.
function Get-LinkComponents([string]$Path) {
  $links = New-Object System.Collections.Generic.List[string]
  $parts = $Path.Split('\')
  $current = $parts[0]
  for ($i = 1; $i -lt $parts.Count; $i++) {
    $current = "$current\$($parts[$i])"
    $item = Get-Item -LiteralPath $current -Force -ErrorAction SilentlyContinue
    if ($item -and ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { $links.Add($current) }
  }
  $links.ToArray()
}

# The path a small pointer file names (a worktree's `gitdir`, or a `.git` file's "gitdir: <path>"),
# resolved against the file's folder; $null when it can't be read or parsed.
function Read-PointerFile([string]$File, [string]$Prefix) {
  try {
    if ((Get-Item -LiteralPath $File -Force).Length -gt 4096) { return $null }
    $text = [System.IO.File]::ReadAllText($File).Trim()
    if ($Prefix) {
      if ($text -notmatch "^$Prefix\s*(.+)") { return $null }
      $text = $Matches[1].Trim()
    }
    if (-not [System.IO.Path]::IsPathRooted($text)) { $text = Join-Path (Split-Path -Parent $File) $text }
    [System.IO.Path]::GetFullPath($text)
  } catch { $null }
}

# Remote URLs from a git config (url and pushurl lines, submodules included). Credentials (user
# info) and queries are stripped here and never leave this function.
function Get-RemoteUrls([string]$ConfigFile) {
  $urls = New-Object System.Collections.Generic.List[string]
  try { $lines = [System.IO.File]::ReadAllLines($ConfigFile) } catch { return [ordered]@{ read = $false; urls = @() } }
  foreach ($line in $lines) {
    if ($line -notmatch '^\s*(push)?url\s*=\s*(.+?)\s*$') { continue }
    $url = $Matches[2].Trim('"') -replace '[?#].*$', ''
    $url = if ($url -match '^[A-Za-z][A-Za-z0-9+.-]*://') { $url -replace '^([A-Za-z][A-Za-z0-9+.-]*://)[^/@]*@', '$1' } else { $url -replace '^[^@/\\]*@', '' }
    $urls.Add($url)
  }
  [ordered]@{ read = $true; urls = $urls.ToArray() }
}

# Git facts of the protected repository: what its .git is, its remotes, registered worktrees and alternates.
function Get-ProtectedRepo([string]$Root) {
  $git = Join-Path $Root '.git'
  $item = Get-Item -LiteralPath $git -Force -ErrorAction SilentlyContinue
  $kind = if (-not $item) { 'missing' } elseif ($item.PSIsContainer) { 'dir' } else { 'file' }
  $remotes = @()
  $worktrees = New-Object System.Collections.Generic.List[object]
  $alternates = $false
  if ($kind -eq 'dir') {
    $remotes = @((Get-RemoteUrls (Join-Path $git 'config')).urls)
    $wt = Join-Path $git 'worktrees'
    if (Test-Path -LiteralPath $wt -PathType Container) {
      foreach ($d in @(Get-ChildItem -LiteralPath $wt -Directory -Force)) {
        $target = Read-PointerFile (Join-Path $d.FullName 'gitdir') ''
        $worktrees.Add($(if ($target) { Split-Path -Parent $target } else { $null }))
      }
    }
    $alternates = Test-Path -LiteralPath (Join-Path $git 'objects\info\alternates') -PathType Leaf
  }
  [ordered]@{ git = $kind; remotes = $remotes; worktrees = $worktrees.ToArray(); alternates = [bool]$alternates }
}

# File names that usually hold secrets. Templates (.env.example and the like) are not listed.
function Test-SensitiveName([string]$Name) {
  if ($Name -match '^\.env(\..+)?$') { return $Name -notmatch '\.(example|sample|template|dist)$' }
  $Name -match '^(\.npmrc|\.pypirc|\.netrc|\.git-credentials|credentials(\.json)?|secrets?\.[^.]+|service[-_]?account.*\.json|google-services\.json|GoogleService-Info\.plist|id_(rsa|dsa|ecdsa|ed25519)|.+\.(pem|key|pfx|p12|keystore|jks))$'
}

# Searches the folder next to the protected repository (its parent) for copies of the answers:
# truth.json files, evals\scenarios folders, git folders with their remotes, .git files and links
# (never followed). Names only; the repository itself is skipped. Sensitive-looking files outside
# node_modules are listed with their ACL, never opened. Every unlistable folder counts as an error,
# and a list longer than $Cap is cut and marked truncated.
function Get-SiblingScan([string]$Protected, [int]$Cap = 200) {
  $result = [ordered]@{ root = $null; skipped = $null; scanned = 0; errors = 0; truncated = $false; truthFiles = @(); scenarioDirs = @(); gitDirs = @(); gitLinks = @(); reparsePoints = @(); sensitiveFiles = @() }
  $parent = Split-Path -Parent $Protected
  if (-not $parent -or $parent -match '^[A-Za-z]:\\?$') {
    $result.skipped = "the repository sits directly under a drive root; searching a whole drive is not supported, so move the repository into a folder"
    return $result
  }
  $result.root = $parent
  $lists = @{}
  foreach ($k in 'truthFiles', 'scenarioDirs', 'gitDirs', 'gitLinks', 'reparsePoints', 'sensitiveFiles') { $lists[$k] = New-Object System.Collections.Generic.List[object] }
  $stack = New-Object System.Collections.Generic.Stack[System.IO.DirectoryInfo]
  $stack.Push((New-Object System.IO.DirectoryInfo ("\\?\" + $parent)))
  while ($stack.Count -gt 0) {
    $dir = $stack.Pop()
    try { $entries = $dir.GetFileSystemInfos() } catch { $result.errors++; continue }
    $byName = @{}
    foreach ($e in $entries) { $byName[$e.Name.ToLowerInvariant()] = $e }
    # A git folder: a .git folder or a bare repository.
    if ($byName['head'] -is [System.IO.FileInfo] -and $byName['objects'] -is [System.IO.DirectoryInfo] -and $byName['refs'] -is [System.IO.DirectoryInfo]) {
      $config = Get-RemoteUrls (Join-Path $dir.FullName.Substring(4) 'config')
      $lists.gitDirs.Add([ordered]@{ path = $dir.FullName.Substring(4); remotes = @($config.urls); configRead = [bool]$config.read })
    }
    foreach ($e in $entries) {
      $display = $e.FullName.Substring(4)
      if ($display -ieq $Protected) { continue }
      $result.scanned++
      if ($e.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
        $target = $null
        try { $target = @((Get-Item -LiteralPath $display -Force).Target)[0] } catch { }
        $lists.reparsePoints.Add([ordered]@{ path = $display; target = $target })
        continue
      }
      if ($e -is [System.IO.DirectoryInfo]) {
        if ($e.Name -ieq 'scenarios' -and $dir.Name -ieq 'evals') { $lists.scenarioDirs.Add($display) }
        $stack.Push($e)
      } elseif ($e.Name -ieq 'truth.json') {
        $lists.truthFiles.Add($display)
      } elseif ($e.Name -ieq '.git') {
        $lists.gitLinks.Add([ordered]@{ path = $display; target = (Read-PointerFile $display 'gitdir:') })
      } elseif ((Test-SensitiveName $e.Name) -and $display -notmatch '\\node_modules\\') {
        try { $lists.sensitiveFiles.Add((Get-PathInventory $display)) }
        catch { $lists.sensitiveFiles.Add([ordered]@{ path = $display; exists = $true; owner = $null; ownerSid = $null; protected = $null; aces = @() }) }
      }
    }
  }
  foreach ($k in @($lists.Keys)) {
    if ($lists[$k].Count -gt $Cap) { $result.truncated = $true }
    $result[$k] = @($lists[$k] | Select-Object -First $Cap)
  }
  $result
}

# A file's identity (volume serial and file index) and its number of names (hard links). The handle
# asks for FILE_READ_ATTRIBUTES only (no data access) and never follows a link: no content is read.
$FileIdentitySource = @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class TdFileIdentity {
  [StructLayout(LayoutKind.Sequential)]
  struct Info { public uint Attributes, C1, C2, A1, A2, W1, W2, Serial, SizeHigh, SizeLow, Links, IndexHigh, IndexLow; }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetFileInformationByHandle(SafeFileHandle handle, out Info info);
  public static string[] Query(string path) {
    // 0x80 FILE_READ_ATTRIBUTES; share read, write and delete; OPEN_EXISTING; OPEN_REPARSE_POINT | BACKUP_SEMANTICS.
    using (SafeFileHandle h = CreateFileW(path, 0x80, 7, IntPtr.Zero, 3, 0x00200000 | 0x02000000, IntPtr.Zero)) {
      if (h.IsInvalid) return null;
      Info i;
      if (!GetFileInformationByHandle(h, out i)) return null;
      return new string[] { i.Serial.ToString("x8") + "-" + i.IndexHigh.ToString("x8") + i.IndexLow.ToString("x8"), i.Links.ToString() };
    }
  }
}
'@

function Get-FileIdentity([string]$Path) {
  if (-not ('TdFileIdentity' -as [type])) { Add-Type -TypeDefinition $FileIdentitySource }
  $r = [TdFileIdentity]::Query($Path)
  if ($null -eq $r) { return $null }
  [ordered]@{ fileId = $r[0]; links = [int]$r[1] }
}

# Whether a file carries exactly the recorded explicit Deny ACE (no inheritance flags).
function Test-FileDenyAce([string]$Path, $Record) {
  $acl = (Get-Item -LiteralPath $Path -Force).GetAccessControl([System.Security.AccessControl.AccessControlSections]::Access)
  foreach ($r in $acl.GetAccessRules($true, $false, [System.Security.Principal.SecurityIdentifier])) {
    if ("$($r.AccessControlType)" -eq 'Deny' -and $r.IdentityReference.Value -eq $Record.sid -and (ConvertTo-Rights ([int]$r.FileSystemRights)) -eq [uint32]$Record.rights -and [int]$r.InheritanceFlags -eq 0 -and [int]$r.PropagationFlags -eq 0) { return $true }
  }
  $false
}

# One listed or journaled file for targeted protection: metadata only (existence, kind, links on its
# path, on-disk spelling, identity, link count, security descriptor). Never its contents.
function Get-ProtectedFileInventory([string]$Path) {
  $entry = [ordered]@{ path = $Path; canonical = $null; exists = $false; isFile = $false; reparse = $false; linkComponents = @(); fileId = $null; links = $null; acl = [ordered]@{ path = $Path; exists = $false; owner = $null; ownerSid = $null; protected = $null; aces = @() } }
  if ($Path -notmatch $DrivePath) { return $entry }
  $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
  if (-not $item) { return $entry }
  $entry.exists = $true
  $entry.isFile = $item -is [System.IO.FileInfo]
  $entry.reparse = [bool]($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)
  try { $entry.canonical = Resolve-OnDiskPath $Path } catch { }
  $entry.linkComponents = @(Get-LinkComponents (Split-Path -Parent $Path))
  $id = Get-FileIdentity $Path
  if ($id) { $entry.fileId = $id.fileId; $entry.links = $id.links }
  try { $entry.acl = Get-PathInventory $Path } catch { $entry.acl = [ordered]@{ path = $Path; exists = $true; owner = $null; ownerSid = $null; protected = $null; aces = @() } }
  $entry
}

# The SHA-256 of a file the developer reviewed as not sensitive, and only of such a file (never of
# a protected file): read here, as the developer on the trusted host, to tell whether it changed
# since the review. Only the digest leaves this function; nothing of the contents is printed.
function Get-ReviewedFingerprint([string]$Path) {
  try {
    $stream = [System.IO.File]::Open($Path, 'Open', 'Read', 'ReadWrite')
    try {
      $sha = [System.Security.Cryptography.SHA256]::Create()
      (($sha.ComputeHash($stream)) | ForEach-Object { $_.ToString('x2') }) -join ''
    } finally { $stream.Dispose() }
  } catch { $null }
}

# The private list (as raw text for the planner to validate), every listed or journaled file, and
# every reviewed file with its fingerprint.
function Get-ProtectedFiles($Recorded) {
  $listJson = $null
  $paths = New-Object System.Collections.Generic.List[string]
  $reviewed = New-Object System.Collections.Generic.List[object]
  if (Test-Path -LiteralPath $ProtectedListFile -PathType Leaf) {
    $listJson = [System.IO.File]::ReadAllText($ProtectedListFile, [System.Text.Encoding]::UTF8)
    try { foreach ($p in @((ConvertFrom-Json $listJson).files)) { if ($p -is [string] -and -not $paths.Contains($p)) { $paths.Add($p) } } } catch { }
    try {
      $list = ConvertFrom-Json $listJson
      if ($list.PSObject.Properties.Name -contains 'reviewed') {
        foreach ($r in @($list.reviewed)) {
          if (-not ($r.path -is [string])) { continue }
          $entry = Get-ProtectedFileInventory $r.path
          $digest = $null
          if ($entry.exists -and $entry.isFile -and -not $entry.reparse -and $entry.links -eq 1) { $digest = Get-ReviewedFingerprint $r.path }
          $entry['sha256'] = $digest
          $reviewed.Add($entry)
        }
      }
    } catch { }
  }
  if ($Recorded -and ($Recorded.PSObject.Properties.Name -contains 'fileDenies')) {
    foreach ($r in @($Recorded.fileDenies)) { if ($r -and -not $paths.Contains([string]$r.path)) { $paths.Add([string]$r.path) } }
  }
  $files = New-Object System.Collections.Generic.List[object]
  foreach ($p in $paths) { $files.Add((Get-ProtectedFileInventory $p)) }
  [ordered]@{ listFile = $ProtectedListFile; listJson = $listJson; files = $files.ToArray(); reviewedFiles = $reviewed.ToArray() }
}

function Get-Inventory {
  $me = [System.Security.Principal.WindowsIdentity]::GetCurrent()
  $elevated = (New-Object System.Security.Principal.WindowsPrincipal $me).IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
  $groupInfo = Get-PrincipalInventory $Group 'group' $null
  $accountInfo = Get-PrincipalInventory $Account 'user' $groupInfo.sid
  $trusted = @('S-1-5-18', 'S-1-5-32-544', 'S-1-3-0', $me.User.Value)
  $recorded = $null
  if (Test-Path -LiteralPath $StateFile -PathType Leaf) { $recorded = Get-Content -LiteralPath $StateFile -Raw -Encoding UTF8 | ConvertFrom-Json }
  # Only the user name is read from the stored credential; the password is never touched.
  $credentialUser = $null
  if (Test-Path -LiteralPath $CredentialFile -PathType Leaf) {
    try {
      $stored = Import-Clixml -LiteralPath $CredentialFile
      if ($stored -is [System.Management.Automation.PSCredential]) { $credentialUser = $stored.UserName }
    } catch { }
    $stored = $null
  }
  $tokenJson = $null
  # A plain string: Get-Content's result carries provider properties that ConvertTo-Json would serialize.
  if (Test-Path -LiteralPath $TokenFile -PathType Leaf) { $tokenJson = [System.IO.File]::ReadAllText($TokenFile, [System.Text.Encoding]::UTF8) }
  $temp = [System.IO.Path]::GetTempPath().TrimEnd('\')
  $private = New-Object System.Collections.Generic.List[object]
  foreach ($p in @($env:USERPROFILE, (Join-Path $env:USERPROFILE '.claude'), $env:LOCALAPPDATA, $temp) | Select-Object -Unique) { $private.Add((Get-PathInventory $p)) }
  $runtime = Join-Path $SandboxRoot 'runtime'
  [ordered]@{
    schema               = 3
    computer             = $Computer
    developer            = [ordered]@{ name = $me.Name; sid = $me.User.Value; profile = $env:USERPROFILE }
    elevated             = $elevated
    config               = [ordered]@{ account = $Account; group = $Group; root = $SandboxRoot; repoRoot = $RepoRoot; denyRoot = $DenyRoot; credentialFile = $CredentialFile; stateFile = $StateFile; tokenFile = $TokenFile }
    account              = $accountInfo
    group                = $groupInfo
    nameCollisions       = [ordered]@{ accountIsGroup = [bool](Get-LocalGroup -Name $Account -ErrorAction SilentlyContinue); groupIsUser = [bool](Get-LocalUser -Name $Group -ErrorAction SilentlyContinue) }
    denyRoot             = Get-PathInventory $DenyRoot
    denyRootLinks        = @(Get-LinkComponents $DenyRoot)
    childScan            = Get-AclShapes $DenyRoot $trusted
    protectedRepo        = Get-ProtectedRepo $DenyRoot
    siblingScan          = Get-SiblingScan $DenyRoot
    protectedFiles       = Get-ProtectedFiles $recorded
    privateRoots         = $private.ToArray()
    sandbox              = [ordered]@{
      root          = Get-PathInventory $SandboxRoot
      runtime       = Get-PathInventory $runtime
      work          = Get-PathInventory (Join-Path $SandboxRoot 'work')
      reparsePoints = Get-ReparseCount $SandboxRoot
      runtimeScan   = Get-AclShapes $runtime $trusted
    }
    credentialFileExists = Test-Path -LiteralPath $CredentialFile -PathType Leaf
    credentialUserName   = $credentialUser
    tokenFileExists      = Test-Path -LiteralPath $TokenFile -PathType Leaf
    observedTokenJson    = $tokenJson
    state                = $recorded
  }
}

# The planner (src/eval/sandbox/setup-cli.ts, which imports only setup-plan.ts and config.ts) reads
# the inventory as JSON on stdin; nothing from it is ever evaluated as code here.
function Invoke-Planner($Inventory, [string]$Kind) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $Node
  $psi.Arguments = "`"$Cli`" $Kind"
  $psi.UseShellExecute = $false
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = New-Object System.Text.UTF8Encoding $false
  $proc = [System.Diagnostics.Process]::Start($psi)
  $writer = New-Object System.IO.StreamWriter($proc.StandardInput.BaseStream, (New-Object System.Text.UTF8Encoding $false))
  $writer.Write(($Inventory | ConvertTo-Json -Depth 12 -Compress))
  $writer.Close()
  $out = $proc.StandardOutput.ReadToEnd()
  $err = $proc.StandardError.ReadToEnd()
  $proc.WaitForExit()
  if ($proc.ExitCode -ne 0) { Stop-Setup "The planner failed: $err" }
  $out | ConvertFrom-Json
}

# ---------------------------------------------------------------------------
# Changes. Only reached from the ShouldProcess-gated loop below, after the plan hash was confirmed.

# Atomic: the journal is written to a temporary file and swapped in, so an interruption leaves
# either the previous or the new journal, never a partial one.
function Save-State($State) {
  if (-not (Test-Path -LiteralPath $SecretDir -PathType Container)) { New-Item -ItemType Directory -Path $SecretDir | Out-Null }
  $tmp = "$StateFile.tmp"
  [System.IO.File]::WriteAllText($tmp, ($State | ConvertTo-Json -Depth 8), (New-Object System.Text.UTF8Encoding $false))
  # [NullString]::Value, not $null: Windows PowerShell 5.1 passes $null to a .NET string parameter as
  # "", which File.Replace rejects as a backup path ("The path is not of a legal form").
  if (Test-Path -LiteralPath $StateFile -PathType Leaf) { [System.IO.File]::Replace($tmp, $StateFile, [NullString]::Value) } else { [System.IO.File]::Move($tmp, $StateFile) }
}

function New-RandomPassword {
  $alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!#%+-=?@_'
  $bytes = New-Object byte[] 32
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  $rng.GetBytes($bytes)
  $secure = New-Object System.Security.SecureString
  foreach ($b in $bytes) { $secure.AppendChar($alphabet[$b % $alphabet.Length]) }
  foreach ($c in 'K', 'k', '7', '#') { $secure.AppendChar($c) }
  [Array]::Clear($bytes, 0, $bytes.Length)
  $rng.Dispose()
  $secure.MakeReadOnly()
  $secure
}

# Six hex digits written into a new principal's description and journaled before it is created,
# so an interrupted run can recognize exactly the object it created.
function New-Nonce {
  $bytes = New-Object byte[] 3
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  $rng.GetBytes($bytes)
  $rng.Dispose()
  ($bytes | ForEach-Object { $_.ToString('x2') }) -join ''
}

# Users (fixed SID) or the group this script recorded; never any other group.
function Resolve-GroupSid([string]$Ref, $State) {
  if ($Ref -eq 'S-1-5-32-545') { return $Ref }
  if (-not $State.group) { throw 'No group is recorded.' }
  if ($Ref -ne $State.group.sid -and $Ref -ne "$Computer\$Group") { throw "Unexpected group reference $Ref" }
  $sid = (Get-LocalGroup -Name $Group).SID.Value
  if ($sid -ne $State.group.sid) { throw "$Group is not the recorded group." }
  $sid
}

function New-FolderSecurity([bool]$GrantGroupRead, $State) {
  $security = New-Object System.Security.AccessControl.DirectorySecurity
  $security.SetAccessRuleProtection($true, $false)
  $inherit = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
  $none = [System.Security.AccessControl.PropagationFlags]::None
  $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
  foreach ($sid in @((New-Object System.Security.Principal.SecurityIdentifier 'S-1-5-18'), (New-Object System.Security.Principal.SecurityIdentifier 'S-1-5-32-544'), $me)) {
    $security.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', $inherit, $none, 'Allow')))
  }
  if ($GrantGroupRead) {
    $groupSid = New-Object System.Security.Principal.SecurityIdentifier (Resolve-GroupSid "$Computer\$Group" $State)
    $security.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($groupSid, 'ReadAndExecute', $inherit, $none, 'Allow')))
  }
  $security
}

# A folder created by this script: protected, only explicit ACEs.
function Test-FolderAcl([string]$Path) {
  $acl = (Get-Item -LiteralPath $Path -Force).GetAccessControl([System.Security.AccessControl.AccessControlSections]::Access)
  $acl.AreAccessRulesProtected -and @($acl.GetAccessRules($false, $true, [System.Security.Principal.SecurityIdentifier])).Count -eq 0
}

# Whether the deny root carries exactly the recorded explicit Deny ACE.
function Test-DenyAce($Record) {
  $acl = (Get-Item -LiteralPath $DenyRoot -Force).GetAccessControl([System.Security.AccessControl.AccessControlSections]::Access)
  foreach ($r in $acl.GetAccessRules($true, $false, [System.Security.Principal.SecurityIdentifier])) {
    if ("$($r.AccessControlType)" -eq 'Deny' -and $r.IdentityReference.Value -eq $Record.sid -and (ConvertTo-Rights ([int]$r.FileSystemRights)) -eq [uint32]$Record.rights -and [int]$r.InheritanceFlags -eq $Record.inheritance -and [int]$r.PropagationFlags -eq $Record.propagation) { return $true }
  }
  $false
}

# The only folders that may carry a root-attributes ACE: the sandbox root and its work folder.
function Get-AttributeFolders { @($SandboxRoot, (Join-Path $SandboxRoot 'work')) }

# Whether the recorded folder (sandbox root or work) carries exactly the recorded root-attributes Allow ACE (0x100080, no inheritance).
function Test-RootAttributesAce($Record) {
  if ((Get-AttributeFolders) -notcontains $Record.path) { throw "Unexpected root-attributes folder $($Record.path)" }
  $acl = (Get-Item -LiteralPath $Record.path -Force).GetAccessControl([System.Security.AccessControl.AccessControlSections]::Access)
  foreach ($r in $acl.GetAccessRules($true, $false, [System.Security.Principal.SecurityIdentifier])) {
    if ("$($r.AccessControlType)" -eq 'Allow' -and $r.IdentityReference.Value -eq $Record.sid -and (ConvertTo-Rights ([int]$r.FileSystemRights)) -eq [uint32]$Record.rights -and [int]$r.InheritanceFlags -eq 0 -and [int]$r.PropagationFlags -eq 0) { return $true }
  }
  $false
}

# Reconciles the interrupted operation the planner identified, re-checking the exact identity first.
# Only changes the journal in memory; the caller saves it.
function Resolve-Pending($Action, $State) {
  if ($Action.resolution -eq 'discard') { return }
  if ($Action.resolution -ne 'adopt') { throw "Unknown resolution $($Action.resolution)" }
  $p = $State.pending
  if (-not $p -or $p.kind -ne $Action.pendingKind -or $p.target -ne $Action.target) { throw 'The journal changed since planning.' }
  switch ($Action.pendingKind) {
    'create-group' {
      $g = Get-LocalGroup -SID $Action.sid
      if ($p.nonce -ne $Action.nonce -or $g.Description -ne "$Marker #$($Action.nonce)" -or $g.Name -ne $Group) { throw 'The group does not carry the journaled marker.' }
      $State.group = [ordered]@{ name = $Group; sid = $Action.sid; nonce = $Action.nonce }
    }
    'create-user' {
      $u = Get-LocalUser -SID $Action.sid
      if ($p.nonce -ne $Action.nonce -or $u.Description -ne "$Marker #$($Action.nonce)" -or $u.Name -ne $Account) { throw 'The account does not carry the journaled marker.' }
      $State.account = [ordered]@{ name = $Account; sid = $Action.sid; nonce = $Action.nonce }
      if (Test-Path -LiteralPath $CredentialFile -PathType Leaf) {
        if ($Mode -eq 'apply' -and (Import-Clixml -LiteralPath $CredentialFile).UserName -ne "$Computer\$Account") { throw 'The stored credential is not for this account.' }
        $State.credentialFile = $CredentialFile
      } elseif ($Mode -eq 'apply') { throw 'The credential was not stored.' }
    }
    'add-deny-ace' {
      if (-not (Test-DenyAce $Action.ace) -or $Action.ace.sid -ne $State.group.sid) { throw 'The recorded deny ACE is not on the deny root.' }
      $State.denyAces += , ([ordered]@{ path = $DenyRoot; sid = $Action.ace.sid; rights = 0x1f01ff; inheritance = 3; propagation = 0 })
    }
    'add-root-attributes' {
      if ((Get-AttributeFolders) -notcontains $Action.target -or $Action.ace.path -ne $Action.target -or $Action.ace.sid -ne $State.group.sid -or -not (Test-RootAttributesAce $Action.ace)) { throw "The recorded root-attributes ACE is not on $($Action.target)." }
      $State.rootAces += , ([ordered]@{ path = $Action.target; sid = $Action.ace.sid; rights = 0x100080; inheritance = 0; propagation = 0 })
    }
    'add-file-deny' {
      $id = Get-FileIdentity $Action.target
      if (-not $id -or $id.fileId -ne $Action.ace.fileId -or $Action.ace.sid -ne $State.group.sid -or -not (Test-FileDenyAce $Action.target $Action.ace)) { throw "The recorded deny ACE is not on $($Action.target) (same file)." }
      $State.fileDenies += , ([ordered]@{ path = $Action.target; sid = $Action.ace.sid; rights = 0x1f01ff; inheritance = 0; propagation = 0; fileId = $id.fileId })
    }
    'create-folder' {
      $allowed = @($SandboxRoot, (Join-Path $SandboxRoot 'runtime'), (Join-Path $SandboxRoot 'work'))
      if ($allowed -notcontains $Action.target -or -not (Test-FolderAcl $Action.target)) { throw "$($Action.target) does not have the planned protected ACL." }
      $State.folders += , $Action.target
    }
    default { throw "Cannot adopt $($Action.pendingKind)" }
  }
}

function Invoke-SetupAction($Action, $State, [string]$Nonce) {
  switch ($Action.kind) {
    'resolve-pending' { Resolve-Pending $Action $State }
    'create-group' {
      if ($Nonce -notmatch '^[0-9a-f]{6}$') { throw 'No nonce journaled.' }
      $g = New-LocalGroup -Name $Group -Description "$Marker #$Nonce"
      $State.group = [ordered]@{ name = $Group; sid = $g.SID.Value; nonce = $Nonce }
    }
    'create-user' {
      if ($Nonce -notmatch '^[0-9a-f]{6}$') { throw 'No nonce journaled.' }
      $secure = New-RandomPassword
      $u = New-LocalUser -Name $Account -Password $secure -Description "$Marker #$Nonce" -PasswordNeverExpires -UserMayNotChangePassword -AccountNeverExpires
      $State.account = [ordered]@{ name = $Account; sid = $u.SID.Value; nonce = $Nonce }
      Save-State $State
      New-Object System.Management.Automation.PSCredential("$Computer\$Account", $secure) | Export-Clixml -LiteralPath $CredentialFile
      if ((Import-Clixml -LiteralPath $CredentialFile).UserName -ne "$Computer\$Account") { throw 'The stored credential does not round-trip.' }
      $State.credentialFile = $CredentialFile
    }
    'add-member' {
      $user = Get-LocalUser -Name $Account
      if (-not $State.account -or $user.SID.Value -ne $State.account.sid) { throw "$Account is not the recorded account." }
      $groupSid = Resolve-GroupSid $Action.group $State
      # Idempotent: the account may already be a member. -Member takes LocalPrincipal[], which converts
      # only from a string; $user (a LocalUser, so a LocalPrincipal carrying the SID just checked) binds
      # as it is, with no name or SID string to resolve.
      if ((Get-MemberSids (Get-GroupNameBySid $groupSid)) -notcontains $user.SID.Value) { Add-LocalGroupMember -SID $groupSid -Member $user }
    }
    'add-deny-ace' {
      if ($Action.target -ne $DenyRoot) { throw "Unexpected deny target $($Action.target)" }
      $sid = New-Object System.Security.Principal.SecurityIdentifier (Resolve-GroupSid $Action.group $State)
      $item = Get-Item -LiteralPath $DenyRoot -Force
      $acl = $item.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Access)
      $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Deny')))
      $item.SetAccessControl($acl)
      $State.denyAces += , ([ordered]@{ path = $DenyRoot; sid = $sid.Value; rights = 0x1f01ff; inheritance = 3; propagation = 0 })
    }
    'add-file-deny' {
      # Only a file the reviewed list names, still the same file (identity in the plan hash), a plain
      # file with one name; only its own DACL changes, by one ACE without inheritance flags.
      if (@($inventory.protectedFiles.files | Where-Object { $_.path -ceq $Action.target }).Count -ne 1) { throw "Unexpected protected file $($Action.target)" }
      $item = Get-Item -LiteralPath $Action.target -Force
      if (-not ($item -is [System.IO.FileInfo]) -or ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { throw "$($Action.target) is no longer a plain file." }
      $id = Get-FileIdentity $Action.target
      if (-not $id -or $id.fileId -ne $Action.fileId -or $id.links -ne 1) { throw "$($Action.target) changed since planning (file identity or hard links)." }
      $sid = New-Object System.Security.Principal.SecurityIdentifier (Resolve-GroupSid $Action.group $State)
      $acl = $item.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Access)
      $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'None', 'None', 'Deny')))
      $item.SetAccessControl($acl)
      $record = [ordered]@{ path = $Action.target; sid = $sid.Value; rights = 0x1f01ff; inheritance = 0; propagation = 0; fileId = $id.fileId }
      if (-not (Test-FileDenyAce $Action.target $record)) { throw "The deny ACE is not on $($Action.target) after applying it." }
      $State.fileDenies += , $record
    }
    'add-root-attributes' {
      # Exactly one Allow ACE on the folder itself (the sandbox root or its work folder):
      # ReadAttributes + Synchronize, no inheritance (so nothing below changes), on a folder that
      # still has exactly its protected ACL.
      $target = $Action.target
      if ((Get-AttributeFolders) -notcontains $target) { throw "Unexpected root-attributes folder $target" }
      $item = Get-Item -LiteralPath $target -Force
      if (-not $item.PSIsContainer -or ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { throw "$target is not a plain folder." }
      if (-not (Test-FolderAcl $target)) { throw "$target no longer has its protected ACL." }
      $sid = New-Object System.Security.Principal.SecurityIdentifier (Resolve-GroupSid $Action.group $State)
      $acl = $item.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Access)
      if (@($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) | Where-Object { $_.IdentityReference.Value -eq $sid.Value }).Count -gt 0) { throw "$target already has an ACE for the group; not changing it." }
      $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($sid, [System.Security.AccessControl.FileSystemRights]0x100080, 'None', 'None', 'Allow')))
      $item.SetAccessControl($acl)
      $record = [ordered]@{ path = $target; sid = $sid.Value; rights = 0x100080; inheritance = 0; propagation = 0 }
      if (-not (Test-RootAttributesAce $record)) { throw "The root-attributes ACE is not on $target exactly as planned after applying it." }
      $State.rootAces += , $record
    }
    'create-folder' {
      $allowed = @($SandboxRoot, (Join-Path $SandboxRoot 'runtime'), (Join-Path $SandboxRoot 'work'))
      if ($allowed -notcontains $Action.target) { throw "Unexpected folder $($Action.target)" }
      if (Test-Path -LiteralPath $Action.target) { throw "$($Action.target) appeared after planning." }
      # Created with its protected security descriptor in one call: there is never a moment when the
      # folder exists with inherited permissions.
      [void][System.IO.Directory]::CreateDirectory($Action.target, (New-FolderSecurity ([bool]$Action.grantGroupRead) $State))
      if (-not (Test-FolderAcl $Action.target)) { throw "$($Action.target) was not created with its protected ACL." }
      $State.folders += , $Action.target
    }
    default { throw "Unknown setup action $($Action.kind)" }
  }
}

function Invoke-RemovalAction($Action, $State) {
  switch ($Action.kind) {
    'resolve-pending' { Resolve-Pending $Action $State }
    'remove-deny-ace' {
      $ace = $Action.ace
      if ($ace.path -ne $DenyRoot) { throw "Unexpected deny target $($ace.path)" }
      if (-not @($State.denyAces | Where-Object { $_.path -eq $ace.path -and $_.sid -eq $ace.sid })) { throw 'The deny ACE is not recorded.' }
      $item = Get-Item -LiteralPath $DenyRoot -Force
      $acl = $item.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Access)
      $rule = New-Object System.Security.AccessControl.FileSystemAccessRule((New-Object System.Security.Principal.SecurityIdentifier $ace.sid), [System.Security.AccessControl.FileSystemRights][int]$ace.rights, [System.Security.AccessControl.InheritanceFlags][int]$ace.inheritance, [System.Security.AccessControl.PropagationFlags][int]$ace.propagation, 'Deny')
      $acl.RemoveAccessRuleSpecific($rule)
      $item.SetAccessControl($acl)
      $State.denyAces = @($State.denyAces | Where-Object { -not ($_.path -eq $ace.path -and $_.sid -eq $ace.sid) })
    }
    'remove-file-deny' {
      $ace = $Action.ace
      if (-not @($State.fileDenies | Where-Object { $_.path -ceq $ace.path -and $_.sid -eq $ace.sid -and $_.fileId -eq $ace.fileId })) { throw 'The file deny is not recorded.' }
      $item = Get-Item -LiteralPath $ace.path -Force
      if (-not ($item -is [System.IO.FileInfo]) -or ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { throw "$($ace.path) is no longer a plain file." }
      $id = Get-FileIdentity $ace.path
      if (-not $id -or $id.fileId -ne $ace.fileId) { throw "$($ace.path) was replaced; not touching it." }
      $acl = $item.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Access)
      $rule = New-Object System.Security.AccessControl.FileSystemAccessRule((New-Object System.Security.Principal.SecurityIdentifier $ace.sid), [System.Security.AccessControl.FileSystemRights][int]$ace.rights, 'None', 'None', 'Deny')
      $acl.RemoveAccessRuleSpecific($rule)
      $item.SetAccessControl($acl)
      $State.fileDenies = @($State.fileDenies | Where-Object { -not ($_.path -ceq $ace.path -and $_.sid -eq $ace.sid) })
    }
    'remove-root-attributes' {
      $ace = $Action.ace
      if ((Get-AttributeFolders) -notcontains $ace.path) { throw "Unexpected root-attributes folder $($ace.path)" }
      if (-not @($State.rootAces | Where-Object { $_.path -eq $ace.path -and $_.sid -eq $ace.sid })) { throw 'The root-attributes ACE is not recorded.' }
      $item = Get-Item -LiteralPath $ace.path -Force
      $acl = $item.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Access)
      $rule = New-Object System.Security.AccessControl.FileSystemAccessRule((New-Object System.Security.Principal.SecurityIdentifier $ace.sid), [System.Security.AccessControl.FileSystemRights][int]$ace.rights, 'None', 'None', 'Allow')
      $acl.RemoveAccessRuleSpecific($rule)
      $item.SetAccessControl($acl)
      $State.rootAces = @($State.rootAces | Where-Object { -not ($_.path -eq $ace.path -and $_.sid -eq $ace.sid) })
    }
    'remove-folder' {
      if ($State.folders -notcontains $Action.target) { throw "Folder $($Action.target) is not recorded" }
      if ((Get-ReparseCount $Action.target) -gt 0) { throw "$($Action.target) contains links; not deleting." }
      Remove-Item -LiteralPath $Action.target -Recurse -Force
      $State.folders = @($State.folders | Where-Object { $_ -ne $Action.target })
    }
    'remove-profile' {
      if ($Action.sid -ne $State.account.sid -or $Action.sid -notmatch '^S-1-5-21-[0-9-]+$') { throw 'Profile SID does not match the recorded account.' }
      Get-CimInstance Win32_UserProfile -Filter "SID='$($Action.sid)'" | Remove-CimInstance
    }
    'remove-user' {
      if ($Action.sid -ne $State.account.sid) { throw 'User SID does not match the recorded account.' }
      Remove-LocalUser -SID $Action.sid
      $State.account = $null
    }
    'remove-group' {
      if ($Action.sid -ne $State.group.sid) { throw 'Group SID does not match the recorded group.' }
      Remove-LocalGroup -SID $Action.sid
      $State.group = $null
    }
    'remove-file' {
      if ($Action.target -eq $CredentialFile -and $Action.target -eq $State.credentialFile) {
        Remove-Item -LiteralPath $CredentialFile -Force
        $State.credentialFile = $null
      } elseif ($Action.target -eq $TokenFile) {
        Remove-Item -LiteralPath $TokenFile -Force
      } else { throw 'Unexpected file.' }
    }
    'forget-record' {
      # Clears the record of an object that no longer exists, after checking that it is really gone.
      switch ($Action.record) {
        'account' { if ($Action.sid -ne $State.account.sid -or (Get-LocalUser -SID $Action.sid -ErrorAction SilentlyContinue)) { throw 'The recorded account still exists.' }; $State.account = $null }
        'group' { if ($Action.sid -ne $State.group.sid -or (Get-LocalGroup -SID $Action.sid -ErrorAction SilentlyContinue)) { throw 'The recorded group still exists.' }; $State.group = $null }
        'deny-ace' {
          if (Test-DenyAce $Action.ace) { throw 'The recorded deny ACE is still there.' }
          $State.denyAces = @($State.denyAces | Where-Object { -not ($_.path -eq $Action.ace.path -and $_.sid -eq $Action.ace.sid) })
        }
        'file-deny' {
          $id = if (Test-Path -LiteralPath $Action.ace.path -PathType Leaf) { Get-FileIdentity $Action.ace.path } else { $null }
          if ($id -and $id.fileId -eq $Action.ace.fileId -and (Test-FileDenyAce $Action.ace.path $Action.ace)) { throw 'The recorded file deny is still there.' }
          $State.fileDenies = @($State.fileDenies | Where-Object { -not ($_.path -ceq $Action.ace.path -and $_.sid -eq $Action.ace.sid) })
        }
        'root-attributes' {
          if ((Test-Path -LiteralPath $Action.ace.path -PathType Container) -and (Test-RootAttributesAce $Action.ace)) { throw 'The recorded root-attributes ACE is still there.' }
          $State.rootAces = @($State.rootAces | Where-Object { -not ($_.path -eq $Action.ace.path -and $_.sid -eq $Action.ace.sid) })
        }
        'folder' { if (Test-Path -LiteralPath $Action.target) { throw "$($Action.target) still exists." }; $State.folders = @($State.folders | Where-Object { $_ -ne $Action.target }) }
        'credential' { if (Test-Path -LiteralPath $CredentialFile) { throw 'The credential still exists.' }; $State.credentialFile = $null }
        default { throw "Unknown record $($Action.record)" }
      }
    }
    default { throw "Unknown removal action $($Action.kind)" }
  }
}

# ---------------------------------------------------------------------------
# Main

$inventory = Get-Inventory
if ($Mode -eq 'inventory') { $inventory | ConvertTo-Json -Depth 12; exit 0 }
$kind = if ($Mode -eq 'plan') { 'apply' } else { $Mode }
$result = Invoke-Planner $inventory $kind

if ($Mode -eq 'verify') {
  if ($Json) { $result | ConvertTo-Json -Depth 8 } else {
    foreach ($c in $result.checks) { Write-Output ("[{0}] {1}: {2}" -f $(if ($c.ok) { 'ok' } else { 'FAIL' }), $c.id, $c.detail) }
  }
  exit $(if ($result.ok) { 0 } else { 2 })
}

if ($Json) { $result | ConvertTo-Json -Depth 8 } else {
  Write-Output "Mode: $Mode ($($result.mode) plan)"
  foreach ($f in $result.findings) { Write-Output ("[{0}] {1}: {2}" -f $f.level, $f.topic, $f.message) }
  if ($result.actions.Count -eq 0) { Write-Output 'Planned changes: none.' } else {
    Write-Output 'Planned changes:'
    $i = 1
    foreach ($a in $result.actions) { Write-Output ("  {0}. {1}{2}" -f $i++, $a.description, $(if ($a.requiresElevation) { ' [elevated]' } else { '' })) }
  }
  Write-Output "Plan SHA-256: $($result.sha256)"
}
if ($result.blocked) { exit 2 }
if ($Mode -eq 'plan') { exit 0 }

if (-not $PlanSha256) { Stop-Setup "-$Mode needs -PlanSha256 <hash> from a reviewed plan." }
if ($PlanSha256 -ne $result.sha256) { Stop-Setup 'The plan changed since it was reviewed (hash differs). Nothing was changed.' }
if (-not $WhatIfPreference -and -not $inventory.elevated -and @($result.actions | Where-Object { $_.requiresElevation }).Count -gt 0) {
  Stop-Setup 'This plan creates or deletes accounts: run it from an elevated PowerShell. Nothing was changed.'
}

$state = if ($inventory.state) { $inventory.state } else { [pscustomobject][ordered]@{ schema = 2; computer = $Computer; account = $null; group = $null; denyAces = @(); fileDenies = @(); rootAces = @(); folders = @(); credentialFile = $null; pending = $null } }
# A journal written before Step 1D.2F has no file denies, one before the Step 1D.2G fix no root ACEs.
if (-not ($state.PSObject.Properties.Name -contains 'fileDenies')) { $state | Add-Member -NotePropertyName fileDenies -NotePropertyValue @() }
if (-not ($state.PSObject.Properties.Name -contains 'rootAces')) { $state | Add-Member -NotePropertyName rootAces -NotePropertyValue @() }
foreach ($action in $result.actions) {
  if ($PSCmdlet.ShouldProcess($action.target, $action.description)) {
    $nonce = if ($action.kind -in 'create-group', 'create-user') { New-Nonce } else { $null }
    # Intent first: the journal names the change before it starts, so an interruption is reconciled.
    if ($action.kind -notin 'resolve-pending', 'forget-record') {
      $state.pending = [ordered]@{ kind = $action.kind; target = $action.target; nonce = $nonce; startedAt = [DateTime]::UtcNow.ToString('o') }
      Save-State $state
    }
    if ($Mode -eq 'apply') { Invoke-SetupAction $action $state $nonce } else { Invoke-RemovalAction $action $state }
    $state.pending = $null
    Save-State $state
  }
}
if (-not $WhatIfPreference -and $Mode -eq 'remove' -and -not $state.account -and -not $state.group -and @($state.denyAces).Count -eq 0 -and @($state.fileDenies).Count -eq 0 -and @($state.rootAces).Count -eq 0 -and @($state.folders).Count -eq 0 -and -not $state.credentialFile -and -not $state.pending) {
  Remove-Item -LiteralPath $StateFile -Force
}
exit 0
