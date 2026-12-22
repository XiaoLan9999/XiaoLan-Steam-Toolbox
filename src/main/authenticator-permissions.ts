import { execFile } from 'node:child_process'
import type { BigIntStats } from 'node:fs'
import { chmod, lstat, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, resolve, win32 } from 'node:path'
import { DomainError } from '../shared/domain'

const denied = () => new DomainError('AUTHENTICATOR_LOCAL_PERMISSIONS', 'AUTHENTICATOR_LOCAL_PERMISSIONS')

// Windows ignores POSIX write modes. Set an inheritable user-only DACL *before*
// creating the temporary file. No key material, paths or user input in argv.
const restrictAccess = String.raw`
$ErrorActionPreference = 'Stop'
$dir = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine()))
$file = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine()))
if ([IO.DriveInfo]::new([IO.Path]::GetPathRoot($dir)).DriveType -ne 'Fixed') { throw 'drive' }
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
function Test-Private($acl, $folder) {
  $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
  if ($rules.Count -ne 1 -or $acl.GetOwner([Security.Principal.SecurityIdentifier]) -ne $sid) { return $false }
  $rule = $rules[0]
  if ($rule.IdentityReference -ne $sid -or $rule.AccessControlType -ne 'Allow' -or
      $rule.FileSystemRights -ne 'FullControl' -or $rule.PropagationFlags -ne 'None') { return $false }
  return !$folder -or ($acl.AreAccessRulesProtected -and $rule.InheritanceFlags -eq 'ContainerInherit,ObjectInherit')
}
function Set-Private($item, $folder) {
  if ($item.Attributes -band [IO.FileAttributes]'ReparsePoint,Offline') { throw 'unsafe' }
  $existing = $item.GetAccessControl()
  if (Test-Private $existing $folder) { return }
  if ($folder) {
    # Updating a directory ACL can propagate to its children. Never apply it to unrelated paths.
    foreach ($path in [IO.Directory]::EnumerateFileSystemEntries($dir)) {
      if ($path -cne $file -or [IO.File]::GetAttributes($path) -band [IO.FileAttributes]'Directory,ReparsePoint,Offline') { throw 'unexpected child' }
    }
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $inherit = 'ContainerInherit,ObjectInherit'
  } else {
    $acl = [Security.AccessControl.FileSecurity]::new()
    $inherit = 'None'
  }
  $acl.SetAccessRuleProtection($true, $false)
  if ($existing.GetOwner([Security.Principal.SecurityIdentifier]) -ne $sid) { $acl.SetOwner($sid) }
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', $inherit, 'None', 'Allow'))
  $item.SetAccessControl($acl)
  if (!(Test-Private $item.GetAccessControl() $folder)) { throw 'acl' }
}
Set-Private ([IO.DirectoryInfo]::new($dir)) $true
if ([Console]::ReadLine() -eq '1') { Set-Private ([IO.FileInfo]::new($file)) $false }
[Console]::Write('OK')
`

function protectWindows(directory: string, file: string, exists: boolean): Promise<void> {
  const executable = win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return new Promise((accept, reject) => {
    const child = execFile(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', restrictAccess],
      { windowsHide: true, shell: false, timeout: 8000, maxBuffer: 4096, encoding: 'utf8' },
      (error, stdout) => error || stdout !== 'OK' ? reject(denied()) : accept())
    if (!child.stdin) return reject(denied())
    child.stdin.once('error', () => reject(denied()))
    child.stdin.end([directory, file].map(path => Buffer.from(path).toString('base64')).join('\n') + (exists ? '\n1\n' : '\n0\n'))
  })
}

async function inspect(directory: string, file: string) {
  const parent = await lstat(directory, { bigint: true })
  const target = await lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw denied()
  })
  if (!parent.isDirectory() || parent.isSymbolicLink() || target && (!target.isFile() || target.isSymbolicLink() || target.nlink !== 1n)) throw denied()
  const identity = (stat: BigIntStats | null) => stat && [stat.dev, stat.ino, stat.birthtimeNs].join('/')
  return { parent, target, identity: JSON.stringify([file, identity(parent), identity(target)]) }
}

// NTFS change time includes ACL changes. Avoid starting PowerShell for every
// unmodified code refresh. Switching directories or replacing a file invalidates this.
let verified: { identity: string; parent: bigint; target?: bigint } | undefined
const sameDirectory = (a: string, b: string) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b

export async function ensurePrivateAuthenticatorDirectory(directory: string, file: string): Promise<void> {
  try {
    if (!isAbsolute(directory) || resolve(directory) !== directory || resolve(file) !== file ||
        dirname(file) !== directory || dirname(directory) === directory || directory.startsWith('//') ||
        process.platform === 'win32' && (!/^[A-Za-z]:\\/.test(directory) || /[:*?"<>|]|[. ]$/.test(basename(file)))) throw denied()
    if (!sameDirectory(await realpath(directory), directory)) throw denied()
    const before = await inspect(directory, file)
    if (process.platform === 'win32') {
      if (verified?.identity === before.identity && verified.parent === before.parent.ctimeNs && verified.target === before.target?.ctimeNs) return
      verified = undefined
      await protectWindows(directory, file, !!before.target)
    } else {
      if ((before.parent.mode & 0o7777n) !== 0o700n) await chmod(directory, 0o700)
      if (before.target && (before.target.mode & 0o7777n) !== 0o600n) await chmod(file, 0o600)
    }
    const after = await inspect(directory, file)
    if (before.identity !== after.identity || !sameDirectory(await realpath(directory), directory)) throw denied()
    if (process.platform === 'win32') verified = { identity: after.identity, parent: after.parent.ctimeNs, target: after.target?.ctimeNs }
    else if ((after.parent.mode & 0o7777n) !== 0o700n || after.target && (after.target.mode & 0o7777n) !== 0o600n) throw denied()
  } catch { throw denied() }
}
