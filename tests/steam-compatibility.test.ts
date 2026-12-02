import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile, link, symlink, readdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { UPDATE_KEY_ID } from '../src/shared/update-public-key'
import { DEFAULT_UPDATE_PREFERENCES } from '../src/shared/update-types'
import { STEAM_COMPATIBILITY_METHOD_SLOTS, type SteamCompatibilityCatalog, type SteamCompatibilityProfile } from '../src/shared/steam-compatibility'
import { parseSteamCompatibilityJson, SteamCompatibilityManager, STEAM_COMPATIBILITY_TIMEOUT_MS, STEAM_COMPATIBILITY_URL,
  validateSteamCompatibilityCatalog, validateSteamCompatibilityProfile, verifySignedSteamCompatibilityCatalog } from '../src/main/steam-compatibility'

const keys = generateKeyPairSync('ed25519')
const publicKey = keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
const version = '0.19.0'
const directories: string[] = [], managers: SteamCompatibilityManager[] = []
const clock = Date.parse('2026-11-15T00:00:00.000Z')
const digest = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')
function profile(sha256 = '1'.repeat(64)): SteamCompatibilityProfile {
  const methods: SteamCompatibilityProfile['methods'] = {}
  for (const [index, [name, slot]] of Object.entries(STEAM_COMPATIBILITY_METHOD_SLOTS).entries()) {
    const table = ['CreatePipe', 'ReleasePipe', 'ConnectUser', 'ReleaseUser', 'GetUser', 'GetFriends', 'GetUtils', 'GetGeneric', 'GetApps', 'GetScreenshots'].includes(name) ? 0x1000
      : ['LoggedOn', 'SteamId'].includes(name) ? 0x2000 : name === 'GetAppId' ? 0x3000 : name === 'SubscribedApp' ? 0x4000
        : ['SetPresence', 'GetPresence', 'CountPresence', 'IndexPresence'].includes(name) ? 0x5000 : name === 'AddScreenshot' ? 0x7000 : 0x6000
    methods[name as keyof typeof methods] = { vtableRva: table, slot, functionRva: 0x10000 + index * 16 }
  }
  return { sha256, fileVersion: '11.23.65.88', architecture: 'x64', abi: 'steam-public-v1', capabilities: ['presence', 'identity', 'screenshots'], methods,
    exports: { Steam_BGetCallback: 0x20000, Steam_FreeLastCallback: 0x20020, Steam_ReleaseThreadLocalMemory: 0x20040 } }
}
function catalog(revision = 1, profiles = [profile()]): SteamCompatibilityCatalog {
  return { schema: 1, revision, publishedAt: '2026-11-14T00:00:00.000Z', minToolboxVersion: version, profiles }
}
function envelope(value: unknown, payloadOverride?: string | Buffer): string {
  const payload = payloadOverride === undefined ? Buffer.from(JSON.stringify(value)) : Buffer.from(payloadOverride)
  return JSON.stringify({ schema: 1, keyId: UPDATE_KEY_ID, payload: payload.toString('base64'), signature: sign(null, payload, keys.privateKey).toString('base64') })
}
async function fixture(fetchImpl: typeof fetch, extra: Partial<ConstructorParameters<typeof SteamCompatibilityManager>[0]> = {}) {
  const directory = await realpath(await mkdtemp(join(await realpath(tmpdir()), 'steam-compat-test-'))); directories.push(directory)
  const manager = new SteamCompatibilityManager({ cacheDirectory: join(directory, 'cache'), currentVersion: version,
    preferences: () => ({ ...DEFAULT_UPDATE_PREFERENCES, useMirrors: false }), publicKey, now: () => clock, fetchImpl, ...extra })
  managers.push(manager)
  return { manager, directory, cache: join(directory, 'cache') }
}
const response = (text: string) => new Response(text, { headers: { 'Content-Type': 'application/json' } })
afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.shutdown()
  vi.useRealTimers()
  const root = await realpath(tmpdir())
  for (const directory of directories.splice(0)) {
    expect(dirname(await realpath(directory))).toBe(root); expect(basename(directory).startsWith('steam-compat-test-')).toBe(true)
    await rm(directory, { recursive: true, force: true })
  }
})

describe('signed compatibility data contracts', () => {
  it('verifies a signed bounded catalog and canonicalizes method/profile order', () => {
    const value = verifySignedSteamCompatibilityCatalog(envelope(catalog()), version, publicKey, clock)
    expect(value).toEqual(catalog())
    expect(value.profiles[0]?.methods.GetScreenshots?.slot).toBe(18)
  })
  it.each([
    (p: any) => { p.sha256 = p.sha256.toUpperCase().replace('1', 'A') },
    (p: any) => { p.fileVersion = 'latest' }, (p: any) => { p.architecture = 'x86' }, (p: any) => { p.abi = 'guess-v2' },
    (p: any) => { p.capabilities.push('identity') }, (p: any) => { p.capabilities = ['arbitrary'] },
    (p: any) => { p.methods.CreatePipe.slot = 99 }, (p: any) => { p.methods.CreatePipe.argument = 'code' },
    (p: any) => { p.methods.CreatePipe.vtableRva = 0x1001 }, (p: any) => { p.methods.CreatePipe.vtableRva = 0x1800 },
    (p: any) => { p.methods.CreatePipe.functionRva = -1 }, (p: any) => { p.methods.CreatePipe.functionRva = 0x10000000 },
    (p: any) => { p.methods.ArbitraryCall = { slot: 1, vtableRva: 0x1000, functionRva: 0x10000 } },
    (p: any) => { delete p.methods.SendNotification }, (p: any) => { delete p.methods.AddScreenshot },
    (p: any) => { delete p.exports.Steam_ReleaseThreadLocalMemory }, (p: any) => { p.exports.Eval = 0x12340 },
    (p: any) => { p.url = 'https://untrusted.example/code.dll' }
  ])('rejects unknown ABI, addresses, capabilities, fields or incomplete rows %#', mutate => {
    const value = profile(); mutate(value)
    expect(() => validateSteamCompatibilityProfile(value)).toThrow('compat.invalid')
  })
  it('allows an identity-only table only with its required release export', () => {
    const p = profile(); p.capabilities = ['identity']
    for (const name of Object.keys(p.methods)) if (!['CreatePipe', 'ReleasePipe', 'ConnectUser', 'ReleaseUser', 'GetUser', 'LoggedOn', 'SteamId'].includes(name)) delete p.methods[name as keyof typeof p.methods]
    p.exports = { Steam_ReleaseThreadLocalMemory: 0x20040 }
    expect(validateSteamCompatibilityProfile(p).capabilities).toEqual(['identity'])
  })
  it.each([
    (c: any) => { c.revision = 0 }, (c: any) => { c.revision = 1.5 }, (c: any) => { c.revision = 0x80000000 },
    (c: any) => { c.publishedAt = '2026-02-30T00:00:00Z' }, (c: any) => { c.publishedAt = '2026-11-17T00:00:00Z' },
    (c: any) => { c.profiles.push(c.profiles[0]) }, (c: any) => { c.schema = 2 }, (c: any) => { c.profiles = [] },
    (c: any) => { c.minToolboxVersion = '1.0.0-beta' }, (c: any) => { c.url = 'https://bad.example/' }
  ])('rejects invalid catalog boundaries %#', mutate => {
    const value = catalog(); mutate(value)
    expect(() => validateSteamCompatibilityCatalog(value, version, clock)).toThrow('compat.invalid')
  })
  it('refuses a catalog requiring a newer toolbox', () => {
    expect(() => verifySignedSteamCompatibilityCatalog(envelope({ ...catalog(), minToolboxVersion: '0.20.0' }), version, publicKey, clock)).toThrow('compat.tooNew')
  })
  it('accepts a revocation-only catalog but rejects duplicate, malformed or contradictory withdrawals', () => {
    const value = { ...catalog(), profiles: [], revokedSha256: [profile().sha256] }
    expect(validateSteamCompatibilityCatalog(value, version, clock).revokedSha256).toEqual([profile().sha256])
    for (const revokedSha256 of [[profile().sha256, profile().sha256], ['NOT-A-HASH'], Array.from({ length: 65 }, (_, index) => index.toString(16).padStart(64, '0'))]) {
      expect(() => validateSteamCompatibilityCatalog({ ...value, revokedSha256 }, version, clock)).toThrow('compat.invalid')
    }
    expect(() => validateSteamCompatibilityCatalog({ ...catalog(), revokedSha256: [profile().sha256] }, version, clock)).toThrow('compat.invalid')
  })
  it('rejects duplicate and escaped-alias keys even when the attacker signed that exact JSON', () => {
    const text = JSON.stringify(catalog())
    for (const malformed of [text.replace('"revision":1', '"revision":1,"revision":2'), text.replace('"sha256":', '"sha256":"' + '2'.repeat(64) + '","\\u0073ha256":')]) {
      expect(() => verifySignedSteamCompatibilityCatalog(envelope(null, malformed), version, publicKey, clock)).toThrow('compat.invalid')
    }
    const signed = envelope(catalog())
    expect(() => verifySignedSteamCompatibilityCatalog(signed.replace('"schema":1', '"schema":1,"schema":1'), version, publicKey, clock)).toThrow('compat.invalid')
  })
  it('rejects invalid UTF-8, nested/oversized JSON, incorrect signatures, key IDs and encodings', () => {
    expect(() => verifySignedSteamCompatibilityCatalog(envelope(null, Buffer.from([0xff])), version, publicKey, clock)).toThrow('compat.invalid')
    expect(() => parseSteamCompatibilityJson('['.repeat(18) + '0' + ']'.repeat(18))).toThrow('compat.invalid')
    expect(() => parseSteamCompatibilityJson(' '.repeat(4097) + '{}', 4096)).toThrow('compat.invalid')
    const signed = JSON.parse(envelope(catalog()))
    expect(() => verifySignedSteamCompatibilityCatalog({ ...signed, signature: Buffer.alloc(64).toString('base64') }, version, publicKey, clock)).toThrow('compat.signature')
    expect(() => verifySignedSteamCompatibilityCatalog({ ...signed, keyId: 'untrusted' }, version, publicKey, clock)).toThrow('compat.signature')
    expect(() => verifySignedSteamCompatibilityCatalog({ ...signed, payload: '%%%=' }, version, publicKey, clock)).toThrow('compat.invalid')
    expect(() => verifySignedSteamCompatibilityCatalog({ ...signed, more: 1 }, version, publicKey, clock)).toThrow('compat.invalid')
  })
})

describe('automatic compatibility acquisition without Steam access', () => {
  it('uses trusted bundled data immediately without fetching and exports only a digest-bound profile', async () => {
    const fetcher = vi.fn(async () => { throw new Error('must not fetch') }) as unknown as typeof fetch
    const f = await fixture(fetcher, { bundledProfiles: [profile()] })
    const result = await f.manager.ensure(profile().sha256, 'presence')
    expect(result).not.toBeNull()
    const bytes = await readFile(result!.profilePath)
    expect(digest(bytes)).toBe(result!.profileSha256)
    expect(JSON.parse(bytes.toString())).toEqual(profile())
    expect(fetcher).not.toHaveBeenCalled()
    expect(JSON.stringify(f.manager.getState())).not.toContain(f.directory)
  })

  it('uses the signed built-in catalog revision as a floor before the first successful download', async () => {
    const fetcher = vi.fn(async () => response(envelope(catalog(1))))
    const f = await fixture(fetcher as typeof fetch, { bundledEnvelope: envelope(catalog(2)) })
    expect(await f.manager.ensure(profile().sha256, 'presence')).not.toBeNull()
    expect(fetcher).not.toHaveBeenCalled()
    const checked = await f.manager.check()
    expect(checked.revision).toBe(2)
    expect(checked.error).toBe('compat.stale')
  })
  it('fetches the fixed feed without credentials once for concurrent requests, then restores verified cache offline', async () => {
    const fetcher = vi.fn(async () => response(envelope(catalog())))
    const f = await fixture(fetcher as typeof fetch)
    const [a, b] = await Promise.all([f.manager.ensure(profile().sha256, 'presence'), f.manager.ensure(profile().sha256, 'identity')])
    expect(a).toEqual(b); expect(fetcher).toHaveBeenCalledOnce()
    expect(fetcher).toHaveBeenCalledWith(STEAM_COMPATIBILITY_URL, expect.objectContaining({ method: 'GET', credentials: 'omit', redirect: 'manual', headers: { Accept: 'application/json' } }))
    expect(f.manager.getState()).toMatchObject({ phase: 'ready', revision: 1, sourceRouteId: 'github', error: null })
    await f.manager.shutdown()
    const offline = vi.fn(async () => { throw new Error('offline') })
    const restored = new SteamCompatibilityManager({ cacheDirectory: f.cache, currentVersion: version, preferences: () => DEFAULT_UPDATE_PREFERENCES, publicKey, now: () => clock, fetchImpl: offline as typeof fetch }); managers.push(restored)
    expect(await restored.ensure(profile().sha256, 'screenshots')).toEqual(a)
    expect(offline).not.toHaveBeenCalled()
  })
  it('rejects signed downgrades and same-revision conflicts while retaining the last verified profile', async () => {
    let served = envelope(catalog(2))
    const f = await fixture((async () => response(served)) as typeof fetch)
    const first = await f.manager.ensure(profile().sha256, 'presence')
    served = envelope(catalog(1)); expect((await f.manager.check()).error).toBe('compat.stale')
    expect(await f.manager.ensure(profile().sha256, 'presence')).toEqual(first)
    const altered = profile(); altered.methods.SetPresence!.functionRva += 16
    served = envelope(catalog(2, [altered])); expect((await f.manager.check()).error).toBe('compat.conflict')
    expect(await readFile(first!.profilePath)).toEqual(await readFile((await f.manager.ensure(profile().sha256, 'presence'))!.profilePath))
    expect(f.manager.getState().revision).toBe(2)
  })
  it('blocks automatic cache replacement if the referenced highest catalog is missing after a restart', async () => {
    const f = await fixture((async () => response(envelope(catalog(3)))) as typeof fetch)
    await f.manager.check(); await f.manager.shutdown()
    const name = (await readdir(f.cache)).find(file => file.startsWith('catalog-'))!
    await rm(join(f.cache, name))
    const fetcher = vi.fn(async () => response(envelope(catalog(2))))
    const next = new SteamCompatibilityManager({ cacheDirectory: f.cache, currentVersion: version, preferences: () => ({ ...DEFAULT_UPDATE_PREFERENCES, useMirrors: false }), publicKey, now: () => clock,
      fetchImpl: fetcher as typeof fetch }); managers.push(next)
    expect((await next.check()).error).toBe('compat.cache')
    expect(await next.ensure(profile().sha256, 'presence')).toBeNull()
    expect(fetcher).not.toHaveBeenCalled()
  })
  it.each(['receipt', 'signature', 'deleted-receipt'])('does not silently overwrite an untrustworthy highest cache (%s)', async corruption => {
    const f = await fixture((async () => response(envelope(catalog(4)))) as typeof fetch)
    await f.manager.check(); await f.manager.shutdown()
    const original = await readFile(join(f.cache, 'highest.json'), 'utf8')
    if (corruption === 'receipt') await writeFile(join(f.cache, 'highest.json'), '{broken')
    else if (corruption === 'deleted-receipt') await rm(join(f.cache, 'highest.json'))
    else {
      const receipt = JSON.parse(original)
      await writeFile(join(f.cache, `catalog-4-${receipt.fileSha256}.json`), envelope(catalog(1)))
    }
    const fetcher = vi.fn(async () => response(envelope(catalog(1))))
    const restored = new SteamCompatibilityManager({ cacheDirectory: f.cache, currentVersion: version, preferences: () => ({ ...DEFAULT_UPDATE_PREFERENCES, useMirrors: false }), publicKey, now: () => clock, bundledProfiles: [profile()], fetchImpl: fetcher as typeof fetch }); managers.push(restored)
    expect((await restored.check()).error).toBe('compat.cache')
    expect(fetcher).not.toHaveBeenCalled()
    expect(await restored.ensure(profile().sha256, 'presence')).not.toBeNull()
    if (corruption === 'receipt') expect(await readFile(join(f.cache, 'highest.json'), 'utf8')).toBe('{broken')
  })
  it('single-flights profile materialization under many concurrent requests', async () => {
    const f = await fixture((async () => response(envelope(catalog()))) as typeof fetch, { bundledProfiles: [profile()] })
    const results = await Promise.all(Array.from({ length: 60 }, () => f.manager.ensure(profile().sha256, 'presence')))
    expect(results.every(result => result?.profilePath === results[0]?.profilePath)).toBe(true)
    expect(results[0]).not.toBeNull()
    expect((await readdir(f.cache)).filter(name => name.startsWith('profile-'))).toHaveLength(1)
  })
  it('withdraws a source-bundled profile without falling back to it, including after restart', async () => {
    let served = envelope(catalog())
    const f = await fixture((async () => response(served)) as typeof fetch, { bundledProfiles: [profile()] })
    expect(await f.manager.ensure(profile().sha256, 'presence')).not.toBeNull()
    served = envelope({ ...catalog(2), profiles: [], revokedSha256: [profile().sha256] })
    expect((await f.manager.check()).revokedCount).toBe(1)
    expect(f.manager.isRevoked(profile().sha256)).toBe(true)
    expect(await f.manager.ensure(profile().sha256, 'presence')).toBeNull()
    expect(f.manager.getState().profiles).toEqual([])
    await f.manager.shutdown()
    const restored = new SteamCompatibilityManager({ cacheDirectory: f.cache, currentVersion: version, preferences: () => ({ ...DEFAULT_UPDATE_PREFERENCES, useMirrors: false }), publicKey, now: () => clock, bundledProfiles: [profile()], fetchImpl: (async () => { throw new Error('offline') }) as typeof fetch }); managers.push(restored)
    expect(await restored.ensure(profile().sha256, 'identity')).toBeNull()
    expect(restored.isRevoked(profile().sha256)).toBe(true)
  })
  it('does not discard working data on invalid signatures or raw network errors and never exposes raw errors', async () => {
    let broken = false
    const f = await fixture((async () => { if (broken) throw new Error('SYNTHETIC_PRIVATE_COOKIE_AND_PATH'); return response(envelope(catalog())) }) as typeof fetch)
    const ready = await f.manager.ensure(profile().sha256, 'presence'); broken = true
    expect((await f.manager.check()).error).toBe('compat.network')
    expect(await f.manager.ensure(profile().sha256, 'presence')).toEqual(ready)
    expect(JSON.stringify(f.manager.getState())).not.toContain('SYNTHETIC_PRIVATE')
  })
  it('throttles repeated unavailable hash checks but can check manually', async () => {
    const fetcher = vi.fn(async () => response(envelope(catalog())))
    const f = await fixture(fetcher as typeof fetch)
    for (let index = 0; index < 5; index++) expect(await f.manager.ensure('2'.repeat(64), 'presence')).toBeNull()
    expect(fetcher).toHaveBeenCalledOnce()
    await f.manager.check(); expect(fetcher).toHaveBeenCalledTimes(2)
  })
  it('refuses unrecognized hashes and capabilities without requests or cache output', async () => {
    const fetcher = vi.fn(async () => response(envelope(catalog())))
    const f = await fixture(fetcher as typeof fetch)
    expect(await f.manager.ensure('not a hash', 'presence')).toBeNull()
    expect(await f.manager.ensure('2'.repeat(64), 'arbitrary' as never)).toBeNull()
    expect(fetcher).not.toHaveBeenCalled()
  })
  it('compares verified mirror revisions instead of accepting the first/fastest response', async () => {
    const fetcher = vi.fn(async (input: string | URL | Request) => response(envelope(catalog(String(input).startsWith('https://github.com/') ? 1 : 2))))
    const f = await fixture(fetcher as typeof fetch, { preferences: () => DEFAULT_UPDATE_PREFERENCES })
    expect((await f.manager.check()).revision).toBe(2)
    expect(fetcher).toHaveBeenCalledTimes(11)
  })
  it('rejects conflicting highest-revision manifests across mirrors', async () => {
    const altered = profile(); altered.methods.SetPresence!.functionRva += 16
    const fetcher = vi.fn(async (input: string | URL | Request) => response(envelope(catalog(1, [String(input).startsWith('https://github.com/') ? profile() : altered]))))
    const f = await fixture(fetcher as typeof fetch, { preferences: () => DEFAULT_UPDATE_PREFERENCES })
    expect((await f.manager.check()).error).toBe('compat.conflict')
    expect(await f.manager.ensure(profile().sha256, 'presence')).toBeNull()
  })
  it('excludes credentials, insecure and query-bearing custom route prefixes', async () => {
    const fetcher = vi.fn(async (_input: string | URL | Request) => response(envelope(catalog())))
    const f = await fixture(fetcher as typeof fetch, { preferences: () => ({ ...DEFAULT_UPDATE_PREFERENCES, customMirrors: ['http://bad.example/', 'https://user:secret@bad.example/', 'https://bad.example/?secret=x', 'https://bad.example/#x', 'https://good.example/proxy'] }) })
    await f.manager.check()
    const urls = fetcher.mock.calls.map(call => String(call[0]))
    expect(urls).toHaveLength(12)
    expect(urls.some(url => url.includes('bad.example') || url.includes('secret'))).toBe(false)
    expect(urls).toContain('https://good.example/proxy/' + STEAM_COMPATIBILITY_URL)
  })
  it('bounds a fetcher that ignores cancellation and shuts down without waiting indefinitely', async () => {
    vi.useFakeTimers()
    let started!: () => void
    const fetching = new Promise<void>(resolve => { started = resolve })
    const f = await fixture((async () => { started(); return await new Promise<Response>(() => {}) }) as typeof fetch)
    const pending = f.manager.check(); await fetching
    await vi.advanceTimersByTimeAsync(STEAM_COMPATIBILITY_TIMEOUT_MS + 1)
    expect((await pending).error).toBe('compat.network')
    const second = f.manager.check(); await Promise.resolve(); await f.manager.shutdown(); await second
  })
  it('does not wait for a never-resolving body cancellation when rejecting or following a response', async () => {
    let requests = 0
    const redirectBody = new ReadableStream<Uint8Array>({ cancel: () => new Promise(() => {}) })
    const f = await fixture((async () => ++requests === 1 ? new Response(redirectBody, { status: 302, headers: { location: 'https://cdn.example/signed.json' } }) : response(envelope(catalog()))) as typeof fetch)
    expect((await f.manager.check()).phase).toBe('ready')
    const rejecting = await fixture((async () => new Response(new ReadableStream<Uint8Array>({ cancel: () => new Promise(() => {}) }), { status: 503 })) as typeof fetch)
    expect((await rejecting.manager.check()).error).toBe('compat.network')
  })
  it('keeps the deadline when pending reader cleanup never resolves', async () => {
    vi.useFakeTimers()
    let started!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    const f = await fixture((async () => { started(); return new Response(new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}), cancel: () => new Promise(() => {}) })) }) as typeof fetch)
    const pending = f.manager.check(); await ready
    await vi.advanceTimersByTimeAsync(STEAM_COMPATIBILITY_TIMEOUT_MS + 1)
    expect((await pending).error).toBe('compat.network')
    await f.manager.shutdown()
  })
  it.each([
    () => new Response('<html>bad</html>', { headers: { 'content-type': 'text/html' } }),
    () => new Response('x', { status: 503 }),
    () => new Response('x', { headers: { 'content-length': '9999999' } }),
    () => new Response('x'.repeat(384 * 1024 + 1)),
    () => new Response(null, { status: 302, headers: { location: 'http://bad.example/profile' } }),
    () => new Response(null, { status: 302, headers: { location: 'https://user:secret@bad.example/profile' } })
  ])('rejects invalid transport/content instead of creating a helper profile %#', async makeResponse => {
    const f = await fixture((async () => makeResponse()) as typeof fetch)
    expect(await f.manager.ensure(profile().sha256, 'presence')).toBeNull()
    expect((await readdir(f.cache)).some(name => name.startsWith('profile-'))).toBe(false)
  })
  it('refuses a hard-linked cached profile without reading or overwriting its outside content', async () => {
    const f = await fixture((async () => response(envelope(catalog()))) as typeof fetch, { bundledProfiles: [profile()] })
    const data = JSON.stringify(profile()) + '\n'
    await mkdir(f.cache, { recursive: true })
    const outside = join(f.directory, 'synthetic-private.txt'); await writeFile(outside, 'KEEP_SYNTHETIC_PRIVATE')
    await link(outside, join(f.cache, `profile-${profile().sha256}-${digest(data)}.json`))
    expect(await f.manager.ensure(profile().sha256, 'presence')).toBeNull()
    expect(await readFile(outside, 'utf8')).toBe('KEEP_SYNTHETIC_PRIVATE')
    expect(f.manager.getState().error).toBe('compat.cache')
  })
  it('does not follow a junction/symlink used as the cache directory', async () => {
    const directory = await realpath(await mkdtemp(join(await realpath(tmpdir()), 'steam-compat-test-'))); directories.push(directory)
    const outside = join(directory, 'outside'); await mkdir(outside)
    const cache = join(directory, 'linked'); await symlink(outside, cache, process.platform === 'win32' ? 'junction' : 'dir')
    const f = new SteamCompatibilityManager({ cacheDirectory: cache, currentVersion: version, preferences: () => ({ ...DEFAULT_UPDATE_PREFERENCES, useMirrors: false }), bundledProfiles: [profile()], publicKey, now: () => clock,
      fetchImpl: (async () => response(envelope(catalog()))) as typeof fetch }); managers.push(f)
    expect(await f.ensure(profile().sha256, 'presence')).toBeNull()
    expect(await readdir(outside)).toEqual([])
  })
})
