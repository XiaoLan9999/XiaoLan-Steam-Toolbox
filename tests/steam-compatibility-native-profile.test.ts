import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const root = fileURLToPath(new URL('../', import.meta.url))
const source = join(root, 'scripts/steam-public-interface-profiles.cs')
const code = readFileSync(source, 'utf8')
const compiler = join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
const canCompile = process.platform === 'win32' && existsSync(compiler)
const hash = 'a'.repeat(64)
const currentHash = '253e0a11a4415b38c78a42f7bdd6ecc426455f06c1ba6453a48090df3142dbbc'
const previousHash = 'e9045710ec7ee47d7b7488d1c5dda2d933dec7e251e965967a5c48f4df68eb4e'
type Row = { vtableRva: number; slot: number; functionRva: number }
function profile() {
  const current = code.slice(code.indexOf('private static readonly SteamPublicProfile Current'))
  const methods: Record<string, Row> = {}
  for (const row of current.matchAll(/new Call\(SteamPublicMethod\.(\w+), (0x[a-f0-9]+), (\d+), (0x[a-f0-9]+)\)/g)) {
    methods[row[1]!] = { vtableRva: Number(row[2]), slot: Number(row[3]), functionRva: Number(row[4]) }
  }
  return { sha256: hash, fileVersion: '11.23.65.88', architecture: 'x64', abi: 'steam-public-v1',
    capabilities: ['presence', 'identity', 'screenshots'], methods,
    exports: { Steam_BGetCallback: 0x984d00, Steam_FreeLastCallback: 0x984d30, Steam_ReleaseThreadLocalMemory: 0x984db0 } }
}
let directory = '', fixture = ''
const harness = `using System;
using System.IO;
internal static class CompatibilityProfileFixture {
  public static int Main(string[] args) {
    try {
      if (args[0] == "json") {
        SteamPublicProfile parsed = SteamPublicProfile.ParseProfile(Console.In.ReadToEnd());
        Console.WriteLine("ok|" + parsed.Hash + "|" + parsed.FileVersion + "|" + parsed.Supports("presence") + "|" + parsed.Supports("identity") + "|" + parsed.Supports("screenshots")); return 0;
      }
      if (args[0] == "file") {
        SteamPublicProfile parsed = SteamPublicProfile.LoadApproved(args[1], args[2]); Console.WriteLine("ok|" + parsed.Hash); return 0;
      }
      if (args[0] == "configure") {
        string[] command = new string[] { "base", "--compat-profile", args[1], "--compat-sha256", args[2] };
        string[] trimmed = SteamPublicProfile.ConfigureArguments(command, args[3] == "yes");
        SteamPublicProfile selected; bool present = SteamPublicProfile.TrySelect(args[4], out selected);
        Console.WriteLine("ok|" + trimmed.Length + "|" + present + "|" + SteamPublicProfile.IsSupported(args[4], "presence") + "|" + SteamPublicProfile.IsSupported(args[4], "identity") + "|" + SteamPublicProfile.IsSupported(args[4], "screenshots")); return 0;
      }
      if (args[0] == "argv") {
        string[] command = new string[args.Length - 1]; Array.Copy(args, 1, command, 0, command.Length);
        Console.WriteLine("ok|" + SteamPublicProfile.ConfigureArguments(command, true).Length); return 0;
      }
      if (args[0] == "caps") {
        Console.WriteLine(SteamPublicProfile.IsSupported(args[1], "presence") + "|" + SteamPublicProfile.IsSupported(args[1], "identity") + "|" + SteamPublicProfile.IsSupported(args[1], "screenshots")); return 0;
      }
      return 2;
    } catch { Console.WriteLine("rejected"); return 0; }
  }
}`
beforeAll(() => {
  if (!canCompile) return
  directory = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'steam-compat-native-')))
  fixture = join(directory, 'fixture.exe')
  const main = join(directory, 'fixture.cs'); writeFileSync(main, harness)
  const result = spawnSync(compiler, ['/nologo', '/target:exe', '/platform:x64', '/warnaserror+', '/main:CompatibilityProfileFixture', `/out:${fixture}`, source, main], { windowsHide: true, encoding: 'utf8', timeout: 30000 })
  expect(result.status, result.stdout + result.stderr).toBe(0)
})
afterAll(() => {
  if (!directory) return
  expect(dirname(realpathSync(directory))).toBe(realpathSync(tmpdir()))
  expect(basename(directory).startsWith('steam-compat-native-')).toBe(true)
  rmSync(directory, { recursive: true, force: true })
})
function run(input: string, ...args: string[]) {
  const result = spawnSync(fixture, args, { input, encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 1024 * 1024 })
  expect(result.error).toBeUndefined(); expect(result.status, result.stderr).toBe(0)
  return result.stdout.trim()
}
function file(bytes: Buffer | string = JSON.stringify(profile())) {
  const path = join(directory, `profile-${Math.random().toString(36).slice(2)}.json`)
  writeFileSync(path, bytes)
  return { path, digest: createHash('sha256').update(bytes).digest('hex') }
}

describe.skipIf(!canCompile)('Main-approved native compatibility data without loading a Steam DLL', () => {
  it('accepts all fixed methods/capabilities from exact digest-pinned bytes', () => {
    const value = profile(); expect(Object.keys(value.methods)).toHaveLength(24)
    expect(run(JSON.stringify(value), 'json')).toBe(`ok|${hash}|11.23.65.88|True|True|True`)
    const saved = file(); expect(run('', 'file', saved.path, saved.digest)).toBe(`ok|${hash}`)
    expect(run('', 'configure', saved.path, saved.digest, 'yes', hash)).toBe('ok|1|True|True|True|True')
  })
  it('preserves previous/current capability boundaries and does not infer screenshot support for the old profile', () => {
    expect(run('', 'caps', previousHash)).toBe('True|False|False')
    expect(run('', 'caps', currentHash)).toBe('True|True|True')
  })
  it('honors capability narrowing in Main-approved data even for a builtin hash', () => {
    const value = profile(); value.sha256 = currentHash; value.capabilities = ['identity']
    const saved = file(JSON.stringify(value))
    expect(run('', 'configure', saved.path, saved.digest, 'yes', currentHash)).toBe('ok|1|True|False|True|False')
  })
  it('only accepts the optional pair at the end, never on an unsupported helper mode', () => {
    const saved = file()
    expect(run('', 'configure', saved.path, saved.digest, 'no', hash)).toBe('rejected')
    expect(run('', 'configure', saved.path, saved.digest, 'yes', 'b'.repeat(64))).toBe('ok|1|False|False|False|False')
    expect(run('', 'argv', 'base')).toBe('ok|1')
    expect(run('', 'argv', '--compat-profile', saved.path)).toBe('rejected')
    expect(run('', 'argv', '--compat-sha256', saved.digest)).toBe('rejected')
    expect(run('', 'argv', '--compat-profile', saved.path, '--compat-sha256', saved.digest, 'trailing')).toBe('rejected')
    expect(run('', 'argv', '--compat-profile', saved.path, 'base', '--compat-profile', saved.path, '--compat-sha256', saved.digest)).toBe('rejected')
  })
  it.each([
    { sha256: 'A'.repeat(64) }, { architecture: 'x86' }, { abi: 'steam-public-v2' }, { fileVersion: 'invalid' },
    { capabilities: [] }, { capabilities: ['presence', 'presence'] }, { capabilities: ['persona'] }, { extra: true }, { methods: [] },
    { exports: { unreviewed: 123 } }
  ])('rejects unknown or malformed profile properties %j', patch => {
    expect(run(JSON.stringify({ ...profile(), ...patch }), 'json')).toBe('rejected')
  })
  it.each(['CreatePipe', 'SetPresence', 'AddScreenshot'])('requires the fixed ABI slot and complete keys for %s', name => {
    for (const patch of [{ slot: 99 }, { functionRva: 0 }, { vtableRva: 1 }, { functionRva: 0x10000000 }, { functionRva: 0x10000001 }, { extra: 1 }]) {
      const value = profile(); Object.assign(value.methods[name]!, patch)
      expect(run(JSON.stringify(value), 'json')).toBe('rejected')
    }
    const missing = profile(); delete missing.methods[name]
    expect(run(JSON.stringify(missing), 'json')).toBe('rejected')
  })
  it('rejects conflicting vtables within the same public interface', () => {
    const value = profile(); value.methods.GetUser!.vtableRva += 8
    expect(run(JSON.stringify(value), 'json')).toBe('rejected')
  })
  it('requires the cleanup export for identity and all callback exports for screenshots', () => {
    const value = profile(); delete (value.exports as Partial<typeof value.exports>).Steam_ReleaseThreadLocalMemory
    expect(run(JSON.stringify(value), 'json')).toBe('rejected')
    const other = profile(); delete (other.exports as Partial<typeof other.exports>).Steam_BGetCallback
    expect(run(JSON.stringify(other), 'json')).toBe('rejected')
  })
  it.each([
    '{"sha256":"a","sha256":"b"}',
    '{"sha256":"a","\\u0073ha256":"b"}',
    '{"x":01}', '{"x":-0}', '{"x":+1}', '{"x":1.0}', '{"x":1e0}', '{"x":2147483648}',
    '{"x":"\\uZZZZ"}', '{"x":"\\q"}', '{"x":"\n"}', '{"x":0,}', '{"x":[0,]}', '{} trailing',
    '['.repeat(10) + '0' + ']'.repeat(10), JSON.stringify({ x: 'a'.repeat(257) })
  ])('rejects noncanonical, ambiguous or over-deep JSON %s', json => {
    expect(run(json, 'json')).toBe('rejected')
  })
  it('rejects duplicated method keys after Unicode unescaping', () => {
    const json = JSON.stringify(profile()).replace('"slot":0', '"slot":0,"\\u0073lot":0')
    expect(run(json, 'json')).toBe('rejected')
  })
  it('accepts ordinary JSON whitespace/Unicode escapes without accepting a different field name', () => {
    const value = JSON.stringify(profile(), null, 2).replace('"sha256"', '"\\u0073ha256"')
    expect(run(value, 'json')).toBe(`ok|${hash}|11.23.65.88|True|True|True`)
  })
  it('rejects changed digest, invalid UTF8, absent files, oversized files and non-rooted or UNC paths', () => {
    const saved = file()
    expect(run('', 'file', saved.path, '0'.repeat(64))).toBe('rejected')
    writeFileSync(saved.path, JSON.stringify({ ...profile(), fileVersion: '11.23.65.89' }))
    expect(run('', 'file', saved.path, saved.digest)).toBe('rejected')
    for (const bytes of [Buffer.from([0xff, 0xfe]), Buffer.alloc(256 * 1024 + 1, 32)]) {
      const bad = file(bytes); expect(run('', 'file', bad.path, bad.digest)).toBe('rejected')
    }
    for (const path of ['relative.json', '\\\\server\\profile.json', join(directory, 'missing.json')]) expect(run('', 'file', path, saved.digest)).toBe('rejected')
  })
  it('rejects a reparse-point directory even when its target contains the expected profile bytes', () => {
    const actual = join(directory, 'actual-profile'), linked = join(directory, 'linked-profile')
    mkdirSync(actual); symlinkSync(actual, linked, 'junction')
    const data = JSON.stringify(profile()), digest = createHash('sha256').update(data).digest('hex')
    writeFileSync(join(actual, 'profile.json'), data)
    expect(run('', 'file', join(linked, 'profile.json'), digest)).toBe('rejected')
    expect(run('', 'file', join(actual, 'profile.json'), digest)).toBe(`ok|${hash}`)
  })
})
