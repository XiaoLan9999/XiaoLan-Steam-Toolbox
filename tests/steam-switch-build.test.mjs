import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildSteamSwitchHost, steamSwitchHostBuildPlan } from '../scripts/build-steam-switch-host.mjs'

const work = []
function temporary() {
  const dir = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'switch-build-test-')))
  work.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of work.splice(0)) {
    expect(dirname(realpathSync(dir))).toBe(realpathSync(tmpdir()))
    expect(basename(dir).startsWith('switch-build-test-')).toBe(true)
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Steam switch helper build', () => {
  it('builds the same helper before Electron in development and release', () => {
    const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    for (const task of ['build', 'dev']) {
      expect(scripts[task]).toContain('node scripts/build-steam-switch-host.mjs && electron-vite ' + task)
    }
    expect(() => steamSwitchHostBuildPlan({ platform: 'linux' })).toThrow('requires Windows')
  })

  it('refuses an x86 compiler output and leaves the previous artifact intact', () => {
    const root = temporary(), compiler = join(root, 'fixture.exe')
    mkdirSync(join(root, 'scripts'))
    writeFileSync(join(root, 'scripts', 'steam-switch-host.cs'), 'fixture')
    writeFileSync(compiler, 'fixture')
    const options = { root, platform: 'win32', windowsDirectory: root, compiler }
    const { fileName, outputDirectory } = steamSwitchHostBuildPlan(options)
    expect(outputDirectory).toBe(join(root, 'resources', 'steam-switch'))
    expect(fileName).toBe('steam-switch-host-x64.exe')
    mkdirSync(outputDirectory, { recursive: true })
    writeFileSync(join(outputDirectory, fileName), 'previous')
    const run = (_file, args) => {
      const x86 = Buffer.alloc(256)
      x86.writeUInt16LE(0x5a4d)
      x86.writeUInt32LE(64, 0x3c)
      x86.writeUInt32LE(0x4550, 64)
      x86.writeUInt16LE(0x14c, 68)
      x86.writeUInt16LE(0x10b, 88)
      writeFileSync(args.find(arg => arg.startsWith('/out:')).slice(5), x86)
      return { status: 0 }
    }
    expect(() => buildSteamSwitchHost({ ...options, run })).toThrow('x64')
    expect(readdirSync(outputDirectory)).toEqual([fileName])
    expect(readFileSync(join(outputDirectory, fileName), 'utf8')).toBe('previous')
  })

  it.skipIf(process.platform !== 'win32')('compiles but never invokes the real x64 helper', () => {
    const outputDirectory = temporary()
    const artifact = buildSteamSwitchHost({ outputDirectory })
    const file = join(outputDirectory, artifact.fileName)
    expect(existsSync(file)).toBe(true)
    expect(readdirSync(outputDirectory)).toEqual(['steam-switch-host-x64.exe'])
    expect(artifact.architecture).toBe('x64')
    expect(artifact.sha256).toBe(createHash('sha256').update(readFileSync(file)).digest('hex'))
  })
})
