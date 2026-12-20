import { link, mkdir, mkdtemp, readFile, realpath, rm, rmdir, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { assertStorageExportPath } from '../src/main/storage-export-path'

const prefix = 'sfc-export-test-'
let root: string, data: string, backup: string, vault: string

beforeEach(async () => {
  root = await mkdtemp(join(await realpath(tmpdir()), prefix))
  data = join(root, 'userData')
  backup = join(root, 'userData-backups')
  vault = join(data, 'steam-authenticators.vault.json')
  await mkdir(data)
  await mkdir(backup)
  await writeFile(vault, 'synthetic fixture')
})

afterEach(async () => {
  if (dirname(root) !== await realpath(tmpdir()) || !basename(root).startsWith(prefix) || await realpath(root) !== root) {
    throw new Error('Unsafe export test cleanup boundary')
  }
  await rm(root, { recursive: true, force: true })
})

const reject = (file: string, directory = data) => expect(assertStorageExportPath(file, directory)).rejects
  .toMatchObject({ name: 'DomainError', code: 'INVALID_EXPORT_PATH' })

describe('storage export destination', () => {
  it('allows new and existing regular files in a sibling with the same name prefix without writing', async () => {
    const file = join(backup, '备份.sqlite3')
    await expect(assertStorageExportPath(file, data)).resolves.toBeUndefined()
    await writeFile(file, 'untouched', { flag: 'wx' })
    await expect(assertStorageExportPath(file, data)).resolves.toBeUndefined()
    expect(await readFile(file, 'utf8')).toBe('untouched')
  })

  it('blocks the entire tree, including case variants, dot segments and files not yet created', async () => {
    for (const file of [data, vault, join(data, 'steam-friend-commenter.sqlite3-wal'), join(data, 'nested', 'secret'),
      join(root, 'USERDATA', 'steam-account-switch.recovery.json'), [backup, '..', 'userData', 'backup.sqlite3'].join(sep)]) {
      await reject(file)
    }
    expect(await readFile(vault, 'utf8')).toBe('synthetic fixture')
  })

  it('checks both the real user data directory and the real parent of a new export', async () => {
    const alias = join(backup, 'redirect')
    const nested = join(data, 'nested')
    await mkdir(nested)
    await symlink(data, alias, 'junction')
    await reject(join(alias, 'backup.sqlite3'))
    await reject(join(alias, 'nested', 'backup.sqlite3'))
    await reject(join(nested, 'new.sqlite3'), alias)
    await reject(join(alias, basename(vault)))
  })

  it('blocks a hard link to the vault outside the protected tree', async () => {
    const file = join(backup, 'alias.sqlite3')
    await link(vault, file)
    await reject(file)
    expect(await readFile(vault, 'utf8')).toBe('synthetic fixture')
  })

  it('rejects symlink entries including dangling ones', async () => {
    const file = join(backup, 'alias.sqlite3')
    // A Windows junction exercises the same lstat guard without requiring developer mode.
    const target = process.platform === 'win32' ? join(root, 'folder') : vault
    if (process.platform === 'win32') await mkdir(target)
    await symlink(target, file, process.platform === 'win32' ? 'junction' : 'file')
    await reject(file)
    if (process.platform === 'win32') await rmdir(target)
    else await rm(target)
    await reject(file)
  })

  it('rejects unknown roots, missing parents, relative paths and directories', async () => {
    await reject(join(backup, 'new.sqlite3'), join(root, 'missing'))
    await reject(join(root, 'missing', 'new.sqlite3'))
    await reject('new.sqlite3')
    await reject(backup)
  })

  it.runIf(process.platform === 'win32')('rejects alternate streams and ambiguous Win32 filenames', async () => {
    for (const name of ['backup.sqlite3:stream', 'backup.sqlite3.', 'backup.sqlite3 ']) await reject(join(backup, name))
  })
})
