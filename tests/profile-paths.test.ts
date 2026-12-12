import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { initializeProfileDirectory, PROFILE_DIRECTORY_NAME, resolveProfileDirectory, type ProfilePathApp } from '../src/main/profile-paths'

const syntheticRoot = process.platform === 'win32' ? 'Q:\\synthetic-profile-tests' : '/synthetic-profile-tests'

function fixture(explicitDirectory?: string, locked = true): { app: ProfilePathApp; calls: unknown[][]; create: (path: string) => void } {
  const calls: unknown[][] = []
  return {
    calls,
    create: path => { calls.push(['mkdir', path]) },
    app: {
      commandLine: { hasSwitch: () => explicitDirectory !== undefined, getSwitchValue: () => explicitDirectory ?? '' },
      getPath: name => { calls.push(['getPath', name]); return syntheticRoot },
      setPath: (name, path) => { calls.push(['setPath', name, path]) },
      requestSingleInstanceLock: () => { calls.push(['lock']); return locked }
    }
  }
}

describe('stable profile directory', () => {
  it('uses the storage identity without consulting the product name or previous userData', () => {
    const { app, create, calls } = fixture()
    expect(initializeProfileDirectory(app, create)).toBe(true)
    const expected = join(syntheticRoot, PROFILE_DIRECTORY_NAME)
    expect(calls).toEqual([
      ['getPath', 'appData'], ['mkdir', expected], ['setPath', 'userData', expected],
      ['setPath', 'sessionData', expected], ['lock']
    ])
  })

  it('keeps an explicitly isolated directory for both application and Chromium storage before locking', () => {
    const explicit = join(syntheticRoot, 'preview with spaces')
    const { app, create, calls } = fixture(explicit)
    expect(initializeProfileDirectory(app, create)).toBe(true)
    expect(calls.slice(1)).toEqual([
      ['mkdir', explicit], ['setPath', 'userData', explicit], ['setPath', 'sessionData', explicit], ['lock']
    ])
  })

  it.each(['', ' ', '.', '../preview', 'preview', 'file:///preview', 'bad\0path'])('fails closed for malformed explicit isolation: %j', explicit => {
    const { app, create, calls } = fixture(explicit)
    expect(() => initializeProfileDirectory(app, create)).toThrow('PROFILE_DIRECTORY_INVALID')
    expect(calls).toEqual([['getPath', 'appData']])
  })

  it.each(['Q:preview', '\\preview', '/preview'])('rejects Windows drive-relative isolation: %j', explicit => {
    expect(() => resolveProfileDirectory('Q:\\synthetic', explicit, 'win32')).toThrow('PROFILE_DIRECTORY_INVALID')
  })

  it('normalizes fully qualified Windows and POSIX directories without changing their root', () => {
    expect(resolveProfileDirectory('Q:\\synthetic', 'Q:/synthetic/one/../preview', 'win32')).toBe('Q:\\synthetic\\preview')
    expect(resolveProfileDirectory('/synthetic', '/synthetic/one/../preview', 'linux')).toBe('/synthetic/preview')
    expect(resolveProfileDirectory('Q:\\synthetic', '\\\\synthetic-host\\synthetic-share\\preview', 'win32')).toBe('\\\\synthetic-host\\synthetic-share\\preview')
  })

  it('does not request a lock if directory creation or path binding fails', () => {
    const first = fixture()
    expect(() => initializeProfileDirectory(first.app, () => { throw new Error('synthetic permission failure') })).toThrow()
    expect(first.calls).toEqual([['getPath', 'appData']])
    const second = fixture()
    second.app.setPath = vi.fn(() => { throw new Error('synthetic setPath failure') })
    expect(() => initializeProfileDirectory(second.app, second.create)).toThrow()
    expect(second.calls.some(call => call[0] === 'lock')).toBe(false)
  })

  it('returns lock rejection to prevent the caller opening a second database', () => {
    const { app, create } = fixture(undefined, false)
    expect(initializeProfileDirectory(app, create)).toBe(false)
  })

  it('guards the production ready handler before importing or opening data', () => {
    const source = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8')
    const ready = source.slice(source.indexOf('app.whenReady().then(async () => {'))
    const guard = ready.indexOf('if (!hasSingleInstanceLock || shuttingDown) return')
    expect(guard).toBeGreaterThan(0)
    expect(guard).toBeLessThan(ready.indexOf('applyPendingDataImport('))
    expect(guard).toBeLessThan(ready.indexOf('new SqliteStore('))
    const afterImport = ready.slice(ready.indexOf('await applyPendingDataImport('), ready.indexOf('new SqliteStore('))
    expect(afterImport).toContain('if (shuttingDown) return')
    expect(source).toContain('hasSingleInstanceLock = initializeProfileDirectory(app)')
  })
})
