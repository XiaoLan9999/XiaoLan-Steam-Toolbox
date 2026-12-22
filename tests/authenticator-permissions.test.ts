import { execFile } from 'node:child_process'
import { chmod, link, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, win32 } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ensurePrivateAuthenticatorDirectory as protect } from '../src/main/authenticator-permissions'

const prefix = 'sfc-acl-test-'
let root: string, directory: string, file: string
beforeEach(async () => {
  root = await mkdtemp(join(await realpath(tmpdir()), prefix))
  directory = join(root, "测试 [folder]'s")
  file = join(directory, 'authenticators.local.json')
  await mkdir(directory)
})

afterEach(async () => {
  if (dirname(root) !== await realpath(tmpdir()) || !basename(root).startsWith(prefix) || await realpath(root) !== root) throw Error('Test boundary')
  await rm(root, { recursive: true, force: true })
})

const failure = { code: 'AUTHENTICATOR_LOCAL_PERMISSIONS' }

async function permissions(path: string, widen = false) {
  if (process.platform !== 'win32') {
    if (widen) await chmod(path, 0o644)
    return Number((await lstat(path)).mode & 0o777).toString(8)
  }
  const shell = win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const { stdout } = await promisify(execFile)(shell, ['-NoProfile', '-NonInteractive', '-Command', [
    "$ErrorActionPreference = 'Stop'",
    '$p = $env:SFC_ACL_TEST_FILE',
    ...(widen ? [
      '$a = [IO.File]::GetAccessControl($p)',
      "$a.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-1-0'), 'Read', 'Allow'))",
      '[IO.File]::SetAccessControl($p, $a)'
    ] : []),
    '$acl = if ([IO.Directory]::Exists($p)) { [IO.Directory]::GetAccessControl($p) } else { [IO.File]::GetAccessControl($p) }',
    '$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User',
    "$rules = $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])",
    "if ($rules.Count -ne 1 -or $rules[0].IdentityReference -ne $sid -or $rules[0].FileSystemRights -ne 'FullControl' -or $rules[0].AccessControlType -ne 'Allow') { 'broad' }",
    "elseif ($rules[0].InheritanceFlags -eq 'None') { '600' } elseif ($acl.AreAccessRulesProtected) { '700' }"
  ].join('\n')], { windowsHide: true, env: { ...process.env, SFC_ACL_TEST_FILE: path } })
  return stdout.trim()
}

describe('private local authenticator storage', () => {
  it('restricts the directory before the first write, including inherited access on Windows', async () => {
    await protect(directory, file)
    await expect(permissions(directory)).resolves.toBe('700')
    await expect(lstat(file)).rejects.toMatchObject({ code: 'ENOENT' })
    const temp = join(directory, '.authenticator-test.tmp')
    await writeFile(temp, 'test item', { flag: 'wx', mode: 0o600 })
    await expect(permissions(temp)).resolves.toBe('600')
  }, 20000)
  it('repairs copied files and observes changed ACLs without changing the data', async () => {
    await writeFile(file, 'fixture')
    await protect(directory, file)
    await protect(directory, file)
    await expect(permissions(file)).resolves.toBe('600')
    await expect(permissions(file, true)).resolves.not.toBe('600')
    await protect(directory, file)
    await expect(permissions(file)).resolves.toBe('600')
    await expect(readFile(file, 'utf8')).resolves.toBe('fixture')
  }, 20000)
  it('rejects traversal, hard links, and redirected directories', async () => {
    const unrelated = join(root, 'outside')
    await writeFile(unrelated, 'unchanged')
    await expect(protect(directory, unrelated)).rejects.toMatchObject(failure)
    await expect(protect(directory, join(directory, 'nested', 'other'))).rejects.toMatchObject(failure)
    await link(unrelated, file)
    await expect(protect(directory, file)).rejects.toMatchObject(failure)
    const redirect = join(root, 'alias')
    await symlink(directory, redirect, 'junction')
    await expect(protect(redirect, join(redirect, 'local'))).rejects.toMatchObject(failure)
    await expect(readFile(unrelated, 'utf8')).resolves.toBe('unchanged')
  })
  it.runIf(process.platform === 'win32')('does not propagate ACL changes to unrelated files', async () => {
    const unrelated = join(directory, 'other.txt')
    await writeFile(unrelated, 'untouched')
    await permissions(unrelated, true)
    await expect(protect(directory, file)).rejects.toMatchObject(failure)
    await expect(permissions(unrelated)).resolves.toBe('broad')
    await expect(protect(directory, file + ':stream')).rejects.toMatchObject(failure)
  }, 20000)
})
