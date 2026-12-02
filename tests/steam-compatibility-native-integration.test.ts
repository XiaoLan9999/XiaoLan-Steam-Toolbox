import { spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { UPDATE_KEY_ID } from '../src/shared/update-public-key'
import { DEFAULT_UPDATE_PREFERENCES } from '../src/shared/update-types'
import { STEAM_COMPATIBILITY_EXPORTS, STEAM_COMPATIBILITY_METHOD_SLOTS, type SteamCompatibilityCatalog } from '../src/shared/steam-compatibility'
import { SteamCompatibilityManager, STEAM_COMPATIBILITY_URL } from '../src/main/steam-compatibility'

const project = fileURLToPath(new URL('../', import.meta.url))
const compiler = join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
const supported = process.platform === 'win32' && existsSync(compiler)
const input = JSON.parse(readFileSync(join(project, 'resources/steam-compatibility/catalog.json'), 'utf8')) as SteamCompatibilityCatalog
const targetHash = '669fa08e259277fbf5a1dfe15ce88afe734e89151194304b44d92f418dcc985b'
const target = input.profiles.find(profile => profile.sha256 === targetHash)!
const clock = Date.parse('2026-11-15T12:00:00.000Z')
const keys = generateKeyPairSync('ed25519')
const publicKey = keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
const digest = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')
let directory = '', executable = ''
const managers: SteamCompatibilityManager[] = []
const fixtureSource = `using System;
internal static class VerifiedProfileConsumer {
  public static int Main(string[] args) {
    try {
      SteamPublicProfile loaded = SteamPublicProfile.LoadApproved(args[0], args[1]);
      SteamPublicProfile.ConfigureArguments(new string[] { "--offline-consumer", "--compat-profile", args[0], "--compat-sha256", args[1] }, true);
      SteamPublicProfile selected;
      if (!SteamPublicProfile.TrySelect(args[2], out selected) || loaded.Hash != selected.Hash) throw new InvalidOperationException();
      Console.WriteLine("profile|" + selected.Hash + "|" + selected.FileVersion);
      foreach (string cap in new string[] { "presence", "identity", "screenshots" }) Console.WriteLine("cap|" + cap + "|" + selected.Supports(cap));
      foreach (SteamPublicMethod method in Enum.GetValues(typeof(SteamPublicMethod))) {
        SteamPublicProfile.Call call = selected.Get(method);
        Console.WriteLine("method|" + method + "|" + call.VtableRva + "|" + call.Slot + "|" + call.FunctionRva);
      }
      foreach (string name in new string[] { "Steam_BGetCallback", "Steam_FreeLastCallback", "Steam_ReleaseThreadLocalMemory" }) Console.WriteLine("export|" + name + "|" + selected.Export(name));
      return 0;
    } catch { Console.WriteLine("rejected"); return 0; }
  }
}`

beforeAll(async () => {
  if (!supported) return
  directory = await realpath(await mkdtemp(join(await realpath(tmpdir()), 'steam-compat-integration-')))
  const source = join(directory, 'consumer.cs'); executable = join(directory, 'consumer.exe')
  await writeFile(source, fixtureSource)
  const compiled = spawnSync(compiler, ['/nologo', '/target:exe', '/platform:x64', '/warnaserror+', '/main:VerifiedProfileConsumer', `/out:${executable}`, join(project, 'scripts/steam-public-interface-profiles.cs'), source], { encoding: 'utf8', windowsHide: true, timeout: 30000 })
  expect(compiled.status, compiled.stdout + compiled.stderr).toBe(0)
})
afterAll(async () => {
  for (const manager of managers) await manager.shutdown()
  if (!directory) return
  expect(dirname(await realpath(directory))).toBe(await realpath(tmpdir()))
  expect(basename(directory).startsWith('steam-compat-integration-')).toBe(true)
  await rm(directory, { recursive: true, force: true })
})

function signed(catalog: SteamCompatibilityCatalog) {
  const payload = Buffer.from(JSON.stringify(catalog))
  return JSON.stringify({ schema: 1, keyId: UPDATE_KEY_ID, payload: payload.toString('base64'), signature: sign(null, payload, keys.privateKey).toString('base64') })
}
function consume(path: string, sha256: string) {
  const result = spawnSync(executable, [path, sha256, targetHash], { encoding: 'utf8', windowsHide: true, timeout: 10000 })
  expect(result.error).toBeUndefined(); expect(result.status, result.stderr).toBe(0)
  return result.stdout.trim().split(/\r?\n/)
}

describe.skipIf(!supported)('offline signed download to native profile consumption', () => {
  it('verifies the new audited profile through Main, consumes all rows in C#, rejects tampering and preserves revocation over bundled fallback', async () => {
    expect(target?.fileVersion).toBe('11.23.65.88')
    const current: SteamCompatibilityCatalog = { schema: 1, revision: 100, publishedAt: '2026-11-15T00:00:00.000Z', minToolboxVersion: '0.19.0', profiles: [target] }
    let served = signed(current)
    const fetcher = vi.fn(async () => new Response(served, { headers: { 'Content-Type': 'application/json' } }))
    const cacheDirectory = join(directory, 'verified-cache')
    const manager = new SteamCompatibilityManager({ cacheDirectory, currentVersion: '0.19.0', now: () => clock, publicKey,
      preferences: () => ({ ...DEFAULT_UPDATE_PREFERENCES, useMirrors: false }), fetchImpl: fetcher as typeof fetch })
    managers.push(manager)
    const receipt = await manager.ensure(targetHash, 'presence')
    expect(receipt).not.toBeNull()
    expect(fetcher).toHaveBeenCalledOnce()
    expect(fetcher).toHaveBeenCalledWith(STEAM_COMPATIBILITY_URL, expect.objectContaining({ method: 'GET', credentials: 'omit' }))
    const bytes = await readFile(receipt!.profilePath)
    expect(digest(bytes)).toBe(receipt!.profileSha256)
    expect(JSON.parse(bytes.toString('utf8')).sha256).toBe(targetHash)
    const native = consume(receipt!.profilePath, receipt!.profileSha256)
    expect(native[0]).toBe(`profile|${targetHash}|11.23.65.88`)
    for (const cap of ['presence', 'identity', 'screenshots']) expect(native).toContain(`cap|${cap}|True`)
    expect(native.filter(line => line.startsWith('method|'))).toHaveLength(24)
    for (const name of Object.keys(STEAM_COMPATIBILITY_METHOD_SLOTS) as Array<keyof typeof STEAM_COMPATIBILITY_METHOD_SLOTS>) {
      const row = target.methods[name]!
      expect(native).toContain(`method|${name}|${row.vtableRva}|${row.slot}|${row.functionRva}`)
    }
    expect(native.filter(line => line.startsWith('export|'))).toHaveLength(3)
    for (const name of STEAM_COMPATIBILITY_EXPORTS) expect(native).toContain(`export|${name}|${target.exports![name]}`)

    await writeFile(receipt!.profilePath, Buffer.concat([bytes, Buffer.from(' ')]))
    expect(consume(receipt!.profilePath, receipt!.profileSha256)).toEqual(['rejected'])
    await manager.shutdown()
    served = signed({ ...current, revision: 101, profiles: [], revokedSha256: [targetHash] })
    const withBundle = new SteamCompatibilityManager({ cacheDirectory, currentVersion: '0.19.0', now: () => clock, publicKey, bundledProfiles: [target],
      preferences: () => ({ ...DEFAULT_UPDATE_PREFERENCES, useMirrors: false }), fetchImpl: fetcher as typeof fetch })
    managers.push(withBundle)
    expect((await withBundle.check()).revision).toBe(101)
    for (const capability of ['presence', 'identity', 'screenshots'] as const) expect(await withBundle.ensure(targetHash, capability)).toBeNull()
    expect(withBundle.getState().profiles.some(profile => profile.sha256 === targetHash)).toBe(false)
    await withBundle.shutdown()
    const offline = vi.fn(async () => { throw new Error('synthetic offline') })
    const restored = new SteamCompatibilityManager({ cacheDirectory, currentVersion: '0.19.0', now: () => clock, publicKey, bundledProfiles: [target],
      preferences: () => ({ ...DEFAULT_UPDATE_PREFERENCES, useMirrors: false }), fetchImpl: offline as typeof fetch })
    managers.push(restored)
    expect(await restored.ensure(targetHash, 'presence')).toBeNull()
    expect(restored.getState().revision).toBe(101)
  })
})
