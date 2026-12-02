import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath, rename, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { TextDecoder } from 'node:util'
import { UPDATE_KEY_ID, UPDATE_PUBLIC_KEY } from '../shared/update-public-key'
import { BUILTIN_UPDATE_ROUTES, UPDATE_REPOSITORY, type UpdatePreferences } from '../shared/update-types'
import {
  STEAM_COMPATIBILITY_EXPORTS, STEAM_COMPATIBILITY_METHOD_SLOTS,
  type SignedSteamCompatibilityCatalog, type SteamCompatibilityCapability, type SteamCompatibilityCatalog,
  type SteamCompatibilityError, type SteamCompatibilityLaunchProfile, type SteamCompatibilityMethod,
  type SteamCompatibilityProfile, type SteamCompatibilityState
} from '../shared/steam-compatibility'
import { compareVersions, validateVersion } from './update-security'

export const STEAM_COMPATIBILITY_URL = `https://github.com/${UPDATE_REPOSITORY}/releases/download/steam-compatibility/steam-compatibility.json`
export const STEAM_COMPATIBILITY_PAYLOAD_LIMIT = 256 * 1024
export const STEAM_COMPATIBILITY_ENVELOPE_LIMIT = 384 * 1024
export const STEAM_COMPATIBILITY_TIMEOUT_MS = 8_000
export const STEAM_COMPATIBILITY_REFRESH_MS = 30 * 60 * 1000
const RETRY_MS = 60_000
const PROFILE_LIMIT = 16 * 1024
const hashPattern = /^[a-f0-9]{64}$/
const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const capabilities: SteamCompatibilityCapability[] = ['presence', 'identity', 'screenshots']
const presenceMethods = Object.keys(STEAM_COMPATIBILITY_METHOD_SLOTS).filter(key => !['GetScreenshots', 'AddScreenshot'].includes(key)) as SteamCompatibilityMethod[]
const identityMethods: SteamCompatibilityMethod[] = ['CreatePipe', 'ReleasePipe', 'ConnectUser', 'ReleaseUser', 'GetUser', 'LoggedOn', 'SteamId']
const screenshotMethods: SteamCompatibilityMethod[] = [...identityMethods, 'GetUtils', 'GetGeneric', 'GetApps', 'GetAppId', 'SubscribedApp', 'GetScreenshots', 'AddScreenshot']
const groups: SteamCompatibilityMethod[][] = [
  ['CreatePipe', 'ReleasePipe', 'ConnectUser', 'ReleaseUser', 'GetUser', 'GetFriends', 'GetUtils', 'GetGeneric', 'GetApps', 'GetScreenshots'],
  ['LoggedOn', 'SteamId'], ['GetAppId'], ['SubscribedApp'],
  ['SetPresence', 'GetPresence', 'CountPresence', 'IndexPresence'],
  ['SendMethod', 'ResponseInfo', 'ResponseData', 'ReleaseMethod', 'SendNotification'], ['AddScreenshot']
]
class CompatibilityError extends Error { constructor(readonly code: SteamCompatibilityError) { super(code) } }
const failure = (code: SteamCompatibilityError): never => { throw new CompatibilityError(code) }
const code = (error: unknown, fallback: SteamCompatibilityError): SteamCompatibilityError => error instanceof CompatibilityError ? error.code : fallback
const rva = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0 && Number(value) < 0x10000000
const samePath = (a: string, b: string) => process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b)

function fields(value: unknown, required: string[], optional: string[] = []): Record<string, unknown> {
  if (!object(value) || required.some(key => !Object.hasOwn(value, key)) || Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) return failure('compat.invalid')
  return value
}

// Parsing before JSON.parse prevents duplicate keys from being silently discarded, including escaped aliases.
export function parseSteamCompatibilityJson(text: string, maximum = STEAM_COMPATIBILITY_ENVELOPE_LIMIT): unknown {
  if (typeof text !== 'string' || Buffer.byteLength(text) > maximum) return failure('compat.invalid')
  let position = 0
  const whitespace = () => { while (/[\x20\t\r\n]/.test(text[position] ?? '\0')) position++ }
  const string = (): string => {
    const start = position++
    while (position < text.length) {
      const character = text[position++]
      if (character === '\\') { position++; continue }
      if (character === '"') { try { return JSON.parse(text.slice(start, position)) as string } catch { return failure('compat.invalid') } }
    }
    return failure('compat.invalid')
  }
  const value = (depth: number): void => {
    if (depth > 16) return failure('compat.invalid')
    whitespace()
    const character = text[position]
    if (character === '{') {
      position++; whitespace(); const keys = new Set<string>()
      if (text[position] === '}') { position++; return }
      while (true) {
        whitespace(); if (text[position] !== '"') return failure('compat.invalid')
        const key = string(); if (keys.has(key)) return failure('compat.invalid'); keys.add(key)
        whitespace(); if (text[position++] !== ':') return failure('compat.invalid')
        value(depth + 1); whitespace(); const delimiter = text[position++]
        if (delimiter === '}') return
        if (delimiter !== ',') return failure('compat.invalid')
      }
    }
    if (character === '[') {
      position++; whitespace(); if (text[position] === ']') { position++; return }
      while (true) { value(depth + 1); whitespace(); const delimiter = text[position++]; if (delimiter === ']') return; if (delimiter !== ',') return failure('compat.invalid') }
    }
    if (character === '"') { string(); return }
    const token = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(position))?.[0]
    if (!token) return failure('compat.invalid')
    position += token.length
  }
  value(0); whitespace()
  if (position !== text.length) return failure('compat.invalid')
  try { return JSON.parse(text) as unknown } catch { return failure('compat.invalid') }
}

export function validateSteamCompatibilityProfile(value: unknown): SteamCompatibilityProfile {
  const source = fields(value, ['sha256', 'fileVersion', 'architecture', 'abi', 'capabilities', 'methods'], ['exports'])
  if (typeof source.sha256 !== 'string' || !hashPattern.test(source.sha256) || typeof source.fileVersion !== 'string' ||
    source.fileVersion.length > 64 || !/^\d{1,5}(?:\.\d{1,5}){3}$/.test(source.fileVersion) || source.architecture !== 'x64' || source.abi !== 'steam-public-v1' ||
    !Array.isArray(source.capabilities) || !source.capabilities.length || source.capabilities.length > capabilities.length ||
    source.capabilities.some(capability => !capabilities.includes(capability)) || new Set(source.capabilities).size !== source.capabilities.length || !object(source.methods)) return failure('compat.invalid')
  const methods: SteamCompatibilityProfile['methods'] = {}
  for (const [name, entry] of Object.entries(source.methods)) {
    if (!Object.hasOwn(STEAM_COMPATIBILITY_METHOD_SLOTS, name)) return failure('compat.invalid')
    const call = fields(entry, ['vtableRva', 'slot', 'functionRva'])
    if (!rva(call.vtableRva) || call.vtableRva % 8 !== 0 || !rva(call.functionRva) || call.slot !== STEAM_COMPATIBILITY_METHOD_SLOTS[name as SteamCompatibilityMethod]) return failure('compat.invalid')
    methods[name as SteamCompatibilityMethod] = { vtableRva: call.vtableRva, slot: call.slot as number, functionRva: call.functionRva }
  }
  for (const group of groups) {
    const tables = new Set(group.flatMap(name => methods[name] ? [methods[name]!.vtableRva] : []))
    if (tables.size > 1) return failure('compat.invalid')
  }
  const exports: NonNullable<SteamCompatibilityProfile['exports']> = {}
  if (source.exports !== undefined) {
    if (!object(source.exports)) return failure('compat.invalid')
    for (const [name, address] of Object.entries(source.exports)) {
      if (!STEAM_COMPATIBILITY_EXPORTS.includes(name as typeof STEAM_COMPATIBILITY_EXPORTS[number]) || !rva(address)) return failure('compat.invalid')
      exports[name as typeof STEAM_COMPATIBILITY_EXPORTS[number]] = address
    }
  }
  const selected = capabilities.filter(capability => (source.capabilities as unknown[]).includes(capability))
  for (const capability of selected) {
    const required = capability === 'presence' ? presenceMethods : capability === 'identity' ? identityMethods : screenshotMethods
    if (required.some(name => !methods[name])) return failure('compat.invalid')
    if (capability === 'identity' && !exports.Steam_ReleaseThreadLocalMemory || capability === 'screenshots' && STEAM_COMPATIBILITY_EXPORTS.some(name => !exports[name])) return failure('compat.invalid')
  }
  const sortedMethods: SteamCompatibilityProfile['methods'] = {}
  for (const name of Object.keys(STEAM_COMPATIBILITY_METHOD_SLOTS) as SteamCompatibilityMethod[]) if (methods[name]) sortedMethods[name] = methods[name]
  return { sha256: source.sha256, fileVersion: source.fileVersion, architecture: 'x64', abi: 'steam-public-v1', capabilities: selected,
    methods: sortedMethods, ...(source.exports !== undefined ? { exports: Object.fromEntries(STEAM_COMPATIBILITY_EXPORTS.filter(name => exports[name]).map(name => [name, exports[name]])) } : {}) }
}

export function validateSteamCompatibilityCatalog(value: unknown, currentVersion?: string, now = Date.now()): SteamCompatibilityCatalog {
  const source = fields(value, ['schema', 'revision', 'publishedAt', 'minToolboxVersion', 'profiles'], ['revokedSha256'])
  if (source.schema !== 1 || !Number.isInteger(source.revision) || Number(source.revision) < 1 || Number(source.revision) > 0x7fffffff || !validateVersion(source.minToolboxVersion) ||
    typeof source.publishedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(source.publishedAt) || !Array.isArray(source.profiles) || source.profiles.length > 64) return failure('compat.invalid')
  if (source.revokedSha256 !== undefined && (!Array.isArray(source.revokedSha256) || source.revokedSha256.length > 64 || source.revokedSha256.some(value => typeof value !== 'string' || !hashPattern.test(value)) || new Set(source.revokedSha256).size !== source.revokedSha256.length)) return failure('compat.invalid')
  const revokedSha256 = source.revokedSha256 as string[] | undefined
  if (!source.profiles.length && !revokedSha256?.length) return failure('compat.invalid')
  const timestamp = Date.parse(source.publishedAt)
  if (!Number.isFinite(timestamp) || timestamp > now + 24 * 60 * 60 * 1000 || new Date(timestamp).toISOString() !== (source.publishedAt.includes('.') ? source.publishedAt : source.publishedAt.replace('Z', '.000Z'))) return failure('compat.invalid')
  if (currentVersion !== undefined && (!validateVersion(currentVersion) || compareVersions(currentVersion, source.minToolboxVersion) < 0)) return failure('compat.tooNew')
  const profiles = source.profiles.map(validateSteamCompatibilityProfile).sort((a, b) => a.sha256.localeCompare(b.sha256))
  if (new Set(profiles.map(profile => profile.sha256)).size !== profiles.length || profiles.some(profile => revokedSha256?.includes(profile.sha256))) return failure('compat.invalid')
  return { schema: 1, revision: source.revision as number, publishedAt: source.publishedAt, minToolboxVersion: source.minToolboxVersion, profiles,
    ...(revokedSha256 ? { revokedSha256: [...revokedSha256].sort() } : {}) }
}

function base64(value: unknown, maximum: number): Buffer {
  if (typeof value !== 'string' || !value.length || value.length > Math.ceil(maximum / 3) * 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) return failure('compat.invalid')
  const decoded = Buffer.from(value, 'base64')
  if (decoded.length > maximum || decoded.toString('base64') !== value) return failure('compat.invalid')
  return decoded
}
export function verifySignedSteamCompatibilityCatalog(input: unknown, currentVersion?: string, publicKey = UPDATE_PUBLIC_KEY, now = Date.now()): SteamCompatibilityCatalog {
  const source = typeof input === 'string' ? parseSteamCompatibilityJson(input) : input
  const signed = fields(source, ['schema', 'keyId', 'payload', 'signature'])
  if (signed.schema !== 1 || signed.keyId !== UPDATE_KEY_ID) return failure('compat.signature')
  if (Buffer.byteLength(JSON.stringify(signed)) > STEAM_COMPATIBILITY_ENVELOPE_LIMIT) return failure('compat.invalid')
  const payload = base64(signed.payload, STEAM_COMPATIBILITY_PAYLOAD_LIMIT), signature = base64(signed.signature, 64)
  if (signature.length !== 64) return failure('compat.signature')
  try {
    const key = createPublicKey({ key: base64(publicKey, 128), format: 'der', type: 'spki' })
    if (key.asymmetricKeyType !== 'ed25519' || !verify(null, payload, key, signature)) return failure('compat.signature')
  } catch { return failure('compat.signature') }
  let decoded: unknown
  try { decoded = parseSteamCompatibilityJson(new TextDecoder('utf-8', { fatal: true }).decode(payload), STEAM_COMPATIBILITY_PAYLOAD_LIMIT) } catch { return failure('compat.invalid') }
  return validateSteamCompatibilityCatalog(decoded, currentVersion, now)
}

export interface SteamCompatibilityManagerOptions {
  cacheDirectory: string
  currentVersion: string
  preferences(): UpdatePreferences
  fetchImpl?: typeof fetch
  publicKey?: string
  now?(): number
  bundledEnvelope?: SignedSteamCompatibilityCatalog | string
  /** Only trusted, application-bundled source data belongs here, never a downloaded object. */
  bundledProfiles?: SteamCompatibilityProfile[]
  onStateChange?(state: SteamCompatibilityState): void
}
interface Receipt { schema: 1; revision: number; fileSha256: string; catalogSha256: string }
interface Verified { envelope: string; catalog: SteamCompatibilityCatalog; digest: string }

async function safeDirectory(path: string): Promise<void> {
  if (!isAbsolute(path) || path.startsWith('\\\\') || path.includes('\0')) return failure('compat.cache')
  try {
    const stat = await lstat(path)
    if (!stat.isDirectory() || stat.isSymbolicLink() || !samePath(await realpath(path), path)) return failure('compat.cache')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const parent = dirname(path)
    if (parent === path) return failure('compat.cache')
    await safeDirectory(parent)
    try { await mkdir(path, { mode: 0o700 }) } catch (failure) { if ((failure as NodeJS.ErrnoException).code !== 'EEXIST') throw failure }
    const stat = await lstat(path)
    if (!stat.isDirectory() || stat.isSymbolicLink() || !samePath(await realpath(path), path)) return failure('compat.cache')
  }
}
async function regular(path: string, maximum: number): Promise<Buffer> {
  const before = await lstat(path)
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size <= 0 || before.size > maximum || !samePath(await realpath(path), path)) return failure('compat.cache')
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const initial = await file.stat(), data = Buffer.alloc(before.size + 1)
    let length = 0
    while (length < data.length) { const read = await file.read(data, length, data.length - length, length); if (!read.bytesRead) break; length += read.bytesRead }
    const after = await file.stat()
    if (initial.ino !== before.ino || initial.dev !== before.dev || length !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) return failure('compat.cache')
    return data.subarray(0, length)
  } finally { await file.close() }
}
async function atomic(directory: string, name: string, data: string): Promise<void> {
  await safeDirectory(directory)
  const target = join(directory, name), temporary = join(directory, `.compat-${randomUUID()}.tmp`)
  try {
    const file = await open(temporary, 'wx', 0o600)
    try { await file.writeFile(data, 'utf8'); await file.sync() } finally { await file.close() }
    try { await regular(target, STEAM_COMPATIBILITY_ENVELOPE_LIMIT) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    await rename(temporary, target)
  } finally { await unlink(temporary).catch(() => undefined) }
}

export class SteamCompatibilityManager {
  private value: SteamCompatibilityState = { phase: 'idle', revision: null, checkedAt: null, sourceRouteId: null, profiles: [], error: null, revokedCount: 0 }
  private catalog: Verified | null = null
  private floor: Receipt | null = null
  private readonly bundled: SteamCompatibilityProfile[]
  private readonly initialized: Promise<void>
  private flight: Promise<SteamCompatibilityState> | null = null
  private controller: AbortController | null = null
  private closed = false
  private seenRequest = false
  private lastAttempt = -Infinity
  private lastEnsureHash = ''
  private cacheBlocked = false
  private readonly profileFlights = new Map<string, Promise<SteamCompatibilityLaunchProfile | null>>()
  private profileTail: Promise<unknown> = Promise.resolve()
  private timer: ReturnType<typeof setInterval>
  constructor(private readonly options: SteamCompatibilityManagerOptions) {
    if (!validateVersion(options.currentVersion) || !isAbsolute(options.cacheDirectory)) throw new Error('Invalid compatibility manager configuration')
    this.bundled = (options.bundledProfiles ?? []).map(validateSteamCompatibilityProfile)
    this.initialized = this.restore()
    this.timer = setInterval(() => { if (this.seenRequest && !this.closed) void this.check(false) }, STEAM_COMPATIBILITY_REFRESH_MS)
    this.timer.unref?.()
  }
  private now(): number {
    try { const value = this.options.now?.() ?? Date.now(); if (Number.isFinite(value) && value >= 0 && value <= 8_640_000_000_000_000) return value } catch { /* Clock injection cannot crash background checks. */ }
    return Date.now()
  }
  getState(): SteamCompatibilityState { return structuredClone(this.value) }
  isRevoked(sha256: string): boolean { return this.catalog?.catalog.revokedSha256?.includes(sha256) === true }
  private emit(patch: Partial<SteamCompatibilityState>): void {
    if (this.closed) return
    this.value = { ...this.value, ...patch }
    try { this.options.onStateChange?.(this.getState()) } catch { /* Observers do not own trusted cache state. */ }
  }
  private profiles(): SteamCompatibilityProfile[] {
    const values = new Map(this.bundled.map(profile => [profile.sha256, profile]))
    for (const profile of this.catalog?.catalog.profiles ?? []) values.set(profile.sha256, profile)
    const revoked = new Set(this.catalog?.catalog.revokedSha256 ?? [])
    return [...values.values()].filter(profile => !revoked.has(profile.sha256))
  }
  private profileState(): Pick<SteamCompatibilityState, 'revision' | 'profiles' | 'revokedCount'> {
    return { revision: this.catalog?.catalog.revision ?? null, profiles: this.profiles().map(({ sha256, fileVersion, capabilities }) => ({ sha256, fileVersion, capabilities: [...capabilities] })), revokedCount: this.catalog?.catalog.revokedSha256?.length ?? 0 }
  }
  private verified(envelope: string): Verified {
    const catalog = verifySignedSteamCompatibilityCatalog(envelope, this.options.currentVersion, this.options.publicKey, this.now())
    return { envelope, catalog, digest: hash(JSON.stringify(catalog)) }
  }
  private async restore(): Promise<void> {
    try {
      if (this.options.bundledEnvelope) {
        const envelope = typeof this.options.bundledEnvelope === 'string' ? this.options.bundledEnvelope : JSON.stringify(this.options.bundledEnvelope)
        this.catalog = this.verified(envelope)
      }
      await safeDirectory(this.options.cacheDirectory)
      let receipt: Record<string, unknown>
      try { receipt = fields(parseSteamCompatibilityJson((await regular(join(this.options.cacheDirectory, 'highest.json'), 4096)).toString('utf8'), 4096), ['schema', 'revision', 'fileSha256', 'catalogSha256']) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !(await readdir(this.options.cacheDirectory)).some(name => /^catalog-\d+-[a-f0-9]{64}\.json$/.test(name))) { this.emit(this.profileState()); return }
        throw error
      }
      if (receipt.schema !== 1 || !Number.isInteger(receipt.revision) || Number(receipt.revision) < 1 || Number(receipt.revision) > 0x7fffffff || typeof receipt.fileSha256 !== 'string' || !hashPattern.test(receipt.fileSha256) || typeof receipt.catalogSha256 !== 'string' || !hashPattern.test(receipt.catalogSha256)) return failure('compat.cache')
      this.floor = receipt as unknown as Receipt
      const bytes = await regular(join(this.options.cacheDirectory, `catalog-${receipt.revision}-${receipt.fileSha256}.json`), STEAM_COMPATIBILITY_ENVELOPE_LIMIT)
      if (hash(bytes) !== receipt.fileSha256) return failure('compat.cache')
      const cached = this.verified(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      if (cached.catalog.revision !== receipt.revision || cached.digest !== receipt.catalogSha256) return failure('compat.cache')
      if (!this.catalog || cached.catalog.revision > this.catalog.catalog.revision) this.catalog = cached
      else if (cached.catalog.revision === this.catalog.catalog.revision && cached.digest !== this.catalog.digest) return failure('compat.conflict')
      this.emit({ ...this.profileState(), phase: this.profiles().length ? 'ready' : 'idle' })
    } catch (error) { this.cacheBlocked = true; this.emit({ ...this.profileState(), phase: 'error', error: code(error, 'compat.cache') }) }
  }
  async ensure(sha256: string, capability: SteamCompatibilityCapability): Promise<SteamCompatibilityLaunchProfile | null> {
    if (!hashPattern.test(sha256) || !capabilities.includes(capability) || this.closed) return null
    this.seenRequest = true
    await this.initialized
    const found = () => this.profiles().find(profile => profile.sha256 === sha256 && profile.capabilities.includes(capability))
    if (!found()) {
      const changed = this.lastEnsureHash !== sha256; this.lastEnsureHash = sha256
      if (changed || this.now() - this.lastAttempt >= RETRY_MS) await this.check(changed)
    }
    if (this.closed) return null
    const selected = found()
    if (!selected) { if (!this.value.error) this.emit({ phase: 'unavailable', error: 'compat.unavailable' }); return null }
    return this.materialize(selected)
  }
  private materialize(selected: SteamCompatibilityProfile): Promise<SteamCompatibilityLaunchProfile | null> {
    const data = JSON.stringify(selected) + '\n', digest = hash(data), name = `profile-${selected.sha256}-${digest}.json`
    const existing = this.profileFlights.get(name)
    if (existing) return existing
    const operation = this.profileTail.then(async (): Promise<SteamCompatibilityLaunchProfile | null> => {
      const stillTrusted = () => !this.closed && !this.isRevoked(selected.sha256) && this.profiles().some(profile => profile.sha256 === selected.sha256 && JSON.stringify(profile) === JSON.stringify(selected))
      if (!stillTrusted()) return null
      try {
        const path = join(this.options.cacheDirectory, name)
        try { const bytes = await regular(path, PROFILE_LIMIT); if (hash(bytes) !== digest) return failure('compat.cache') }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          const files = (await readdir(this.options.cacheDirectory)).filter(name => /^profile-[a-f0-9]{64}-[a-f0-9]{64}\.json$/.test(name))
          if (files.length >= 128) return failure('compat.cacheFull')
          await atomic(this.options.cacheDirectory, name, data)
        }
        if (!stillTrusted()) return null
        if (this.value.phase === 'idle' || this.value.error === 'compat.unavailable') this.emit({ ...this.profileState(), phase: 'ready', error: null })
        return { profilePath: path, profileSha256: digest }
      } catch (error) { this.emit({ phase: 'error', error: code(error, 'compat.cache') }); return null }
    }).finally(() => { if (this.profileFlights.get(name) === operation) this.profileFlights.delete(name) })
    this.profileFlights.set(name, operation)
    this.profileTail = operation.then(() => undefined, () => undefined)
    return operation
  }
  check(force = true): Promise<SteamCompatibilityState> {
    if (this.flight) return this.flight
    if (this.closed) return Promise.resolve(this.getState())
    if (!force && this.now() - this.lastAttempt < RETRY_MS) return Promise.resolve(this.getState())
    const controller = new AbortController(); this.controller = controller
    const operation = this.refresh(controller.signal).finally(() => { if (this.flight === operation) this.flight = null; if (this.controller === controller) this.controller = null })
    this.flight = operation; return operation
  }
  private async refresh(signal: AbortSignal): Promise<SteamCompatibilityState> {
    await this.initialized
    if (this.closed || signal.aborted) return this.getState()
    this.lastAttempt = this.now()
    if (this.cacheBlocked) { this.emit({ phase: 'error', error: 'compat.cache' }); return this.getState() }
    this.emit({ phase: 'checking', error: null })
    try {
      const preferences = this.options.preferences()
      const routes: Array<{ id: string; prefix: string | null }> = BUILTIN_UPDATE_ROUTES.filter(route => preferences.useMirrors || route.id === 'github').map(route => ({ id: route.id, prefix: route.prefix }))
      if (preferences.useMirrors) for (const [index, raw] of preferences.customMirrors.slice(0, 5).entries()) {
        try {
          if (raw.length > 2048) continue
          const url = new URL(raw)
          if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) continue
          const prefix = url.href.replace(/\/+$/, '') + '/'
          if (!routes.some(route => route.prefix === prefix)) routes.push({ id: `custom-${index}`, prefix })
        } catch { /* Malformed user route prefixes never become requests. */ }
      }
      const results = await Promise.all(routes.map(async route => {
        try { return { id: route.id, verified: this.verified(await this.download(route.prefix ? route.prefix + STEAM_COMPATIBILITY_URL : STEAM_COMPATIBILITY_URL, signal)) } }
        catch (error) { return { id: route.id, error: code(error, 'compat.network') } }
      }))
      if (signal.aborted || this.closed) return this.getState()
      const candidates = results.filter((result): result is { id: string; verified: Verified } => 'verified' in result)
      const highest = candidates.sort((a, b) => b.verified.catalog.revision - a.verified.catalog.revision)[0]
      if (!highest) return failure(results.some(result => 'error' in result && result.error === 'compat.signature') ? 'compat.signature'
        : results.some(result => 'error' in result && result.error === 'compat.tooNew') ? 'compat.tooNew'
          : results.some(result => 'error' in result && result.error === 'compat.invalid') ? 'compat.invalid' : 'compat.network')
      if (candidates.some(candidate => candidate.verified.catalog.revision === highest.verified.catalog.revision && candidate.verified.digest !== highest.verified.digest)) return failure('compat.conflict')
      const floor = Math.max(this.floor?.revision ?? 0, this.catalog?.catalog.revision ?? 0)
      if (highest.verified.catalog.revision < floor) return failure('compat.stale')
      if (highest.verified.catalog.revision === this.floor?.revision && highest.verified.digest !== this.floor.catalogSha256 || highest.verified.catalog.revision === this.catalog?.catalog.revision && highest.verified.digest !== this.catalog.digest) return failure('compat.conflict')
      if (highest.verified.catalog.revision !== this.catalog?.catalog.revision || highest.verified.digest !== this.catalog.digest || this.value.error) {
        try { await this.persist(highest.verified, signal) } catch (error) { throw new CompatibilityError(code(error, 'compat.cache')) }
      }
      if (signal.aborted || this.closed) return this.getState()
      this.catalog = highest.verified
      this.emit({ ...this.profileState(), phase: 'ready', checkedAt: new Date(this.now()).toISOString(), sourceRouteId: highest.id, error: null })
    } catch (error) {
      if (!this.closed) this.emit({ ...this.profileState(), phase: 'error', checkedAt: new Date(this.now()).toISOString(), error: signal.aborted ? 'compat.cancelled' : code(error, 'compat.network') })
    }
    return this.getState()
  }
  private async download(url: string, signal: AbortSignal): Promise<string> {
    const controller = new AbortController(), abort = () => controller.abort()
    signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) controller.abort()
    const timer = setTimeout(abort, STEAM_COMPATIBILITY_TIMEOUT_MS); timer.unref?.()
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    try {
      let target = url
      for (let redirects = 0; redirects <= 5; redirects++) {
        if (controller.signal.aborted) return failure('compat.cancelled')
        const response = await abortable((this.options.fetchImpl ?? fetch)(target, { method: 'GET', credentials: 'omit', redirect: 'manual', signal: controller.signal, headers: { Accept: 'application/json' } }), controller.signal)
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          const location = response.headers.get('location'); cancelBody(response.body)
          if (!location || redirects === 5) return failure('compat.network')
          const next = new URL(location, target)
          if (next.protocol !== 'https:' || next.username || next.password) return failure('compat.network')
          target = next.href; continue
        }
        if (response.status !== 200 || /text\/html/i.test(response.headers.get('content-type') ?? '') || !response.body) { cancelBody(response.body); return failure('compat.network') }
        const declared = response.headers.get('content-length')
        if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > STEAM_COMPATIBILITY_ENVELOPE_LIMIT)) { cancelBody(response.body); return failure('compat.invalid') }
        reader = response.body.getReader(); const chunks: Uint8Array[] = []; let total = 0
        while (true) { const chunk = await abortable(reader.read(), controller.signal); if (chunk.done) break; total += chunk.value.byteLength; if (total > STEAM_COMPATIBILITY_ENVELOPE_LIMIT) return failure('compat.invalid'); chunks.push(chunk.value) }
        return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
      }
      return failure('compat.network')
    } finally {
      clearTimeout(timer); signal.removeEventListener('abort', abort); controller.abort()
      try { void reader?.cancel().catch(() => undefined) } catch { /* Cleanup cannot extend the request deadline. */ }
    }
  }
  private async persist(candidate: Verified, signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.closed) return failure('compat.cancelled')
    const fileSha256 = hash(candidate.envelope), name = `catalog-${candidate.catalog.revision}-${fileSha256}.json`
    await atomic(this.options.cacheDirectory, name, candidate.envelope)
    if (signal.aborted || this.closed) return failure('compat.cancelled')
    const receipt: Receipt = { schema: 1, revision: candidate.catalog.revision, fileSha256, catalogSha256: candidate.digest }
    await atomic(this.options.cacheDirectory, 'highest.json', JSON.stringify(receipt) + '\n')
    this.floor = receipt
    const obsolete = (await readdir(this.options.cacheDirectory)).filter(file => /^catalog-\d+-[a-f0-9]{64}\.json$/.test(file) && file !== name)
    for (const file of obsolete) {
      try { await regular(join(this.options.cacheDirectory, file), STEAM_COMPATIBILITY_ENVELOPE_LIMIT); await unlink(join(this.options.cacheDirectory, file)) } catch { /* Cleanup failure cannot invalidate a committed signed catalog. */ }
    }
  }
  async shutdown(): Promise<void> { this.closed = true; clearInterval(this.timer); this.controller?.abort(); await this.flight?.then(() => undefined); await this.profileTail }
}

function cancelBody(body: ReadableStream<Uint8Array> | null): void {
  try { void body?.cancel().catch(() => undefined) } catch { /* Abort owns network lifetime; cancellation is best-effort. */ }
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new CompatibilityError('compat.cancelled'))
  return new Promise((accept, reject) => {
    const abort = () => reject(new CompatibilityError('compat.cancelled'))
    signal.addEventListener('abort', abort, { once: true })
    promise.then(accept, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}
