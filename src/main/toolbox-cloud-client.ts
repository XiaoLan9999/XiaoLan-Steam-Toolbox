import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isListSteamId, parseCloudSettings, parseListSnapshot, parseSteamLinks, type CloudSettingsDocument, type ListSnapshot } from '../../services/list-sync/schema'
import { DomainError } from '../shared/domain'
import type { CloudSteamLinks } from '../shared/toolbox-cloud'
import { readSyncDocument, readSyncJson, syncOrigin, writeSyncDocument } from './services/list-sync-client'
import { requestToolboxCloud } from './toolbox-cloud-request'

export interface ToolboxCloudState {
  origin: string | null
  username: string | null
  expiresAt: string | null
  remembered: boolean
  /** This local generation is safe for the UI and cannot authenticate a server request. */
  sessionId: string | null
}

export interface ToolboxCloudAuth {
  origin: string
  username: string
  password: string
  remember?: boolean
  useCloudSettings?: boolean
}

interface CloudClientOptions {
  userData: string
  requireLink?: boolean
  cipher: { isAvailable(): boolean; encrypt(value: string): Buffer; decrypt(value: Buffer): string }
}

interface Credential {
  origin: string
  username: string
  token: string
  expiresAt: string
}
interface Session extends Credential {
  id: string
  remembered: boolean
  useCloudSettings: boolean
  cancel: AbortController
}

const errors = {
  invalidInput: '请检查工具箱用户名和密码格式',
  credentials: '工具箱用户名或密码有误',
  usernameTaken: '这个工具箱用户名已注册',
  registrationClosed: '这个服务暂未开放注册',
  rateLimited: '请求频繁或注册名额已满，请稍后重试或联系管理员',
  session: '工具箱登录已过期，请重新登录',
  sessionChanged: '工具箱账号已变更，请重新查看云端资料',
  busy: '请先完成当前登录或退出已登录的工具箱账号',
  persistence: '无法安全更新本机记住的工具箱会话',
  logoutUnconfirmed: '本机已退出，服务器暂未确认注销该会话',
  server: '工具箱账号服务返回异常，请核对服务器地址',
  connection: '连接工具箱账号服务失败，请检查网络和服务器地址',
  registerUnconfirmed: '无法确认注册是否完成，可先尝试用该用户名登录',
  linkUnconfirmed: '暂时无法确认绑定结果，请刷新绑定列表',
  linkLimit: '已达到 Steam 账号绑定上限',
  linksUnsupported: '此服务器尚未支持 Steam 账号绑定'
}

function cloudError(reason: keyof typeof errors): DomainError {
  return new DomainError('cloud.error.' + reason, errors[reason])
}

function normalizeUsername(name: unknown): string {
  if (typeof name !== 'string' || name.length > 256) throw cloudError('invalidInput')
  const normalized = name.normalize('NFKC').trim().toLowerCase()
  if (!/^[\p{L}\p{N}][\p{L}\p{N}._-]{2,31}$/u.test(normalized)) throw cloudError('invalidInput')
  return normalized
}

function credential(origin: string, data: unknown, expectedName?: string): Credential {
  if (!data || typeof data !== 'object') throw cloudError('server')
  const { token, expiresAt, username } = data as Partial<Credential>
  if (typeof username !== 'string' || normalizeUsername(username) !== username || (expectedName !== undefined && username !== expectedName)
    || typeof token !== 'string' || token.length !== 43 || !/^[a-zA-Z0-9_-]+$/.test(token)
    || typeof expiresAt !== 'string' || !Number.isFinite(Date.parse(expiresAt)) || new Date(expiresAt).toISOString() !== expiresAt) throw cloudError('server')
  if (Date.parse(expiresAt) <= Date.now()) throw cloudError('session')
  return { origin: syncOrigin(origin), username, token, expiresAt }
}

function startSession(value: Credential, remembered: boolean, useCloudSettings: boolean): Session {
  return { ...value, remembered, useCloudSettings, id: randomUUID(), cancel: new AbortController() }
}

/** Dedicated local encrypted session file. SQLite exports and cloud settings never include it. */
export class ToolboxCloudClient {
  private readonly file: string
  private active: Session | null = null
  private authenticating = false

  constructor(private readonly options: CloudClientOptions) {
    this.file = join(options.userData, 'toolbox-cloud-session.bin')
    try {
      const stat = lstatSync(this.file, { throwIfNoEntry: false })
      if (!stat?.isFile() || stat.nlink !== 1 || stat.size > 32_768 || !options.cipher.isAvailable()) return
      const data = JSON.parse(options.cipher.decrypt(readFileSync(this.file)))
      const restored = credential(data.origin, data)
      this.active = startSession(restored, true, data.useCloudSettings === true)
    } catch (error) {
      // An expired encrypted session can be discarded. Leave an unreadable file alone until sign-in.
      if (error instanceof DomainError && error.code === 'cloud.error.session') {
        try { this.forgetFile() } catch { /* The expired session stays unusable. */ }
      }
    }
  }

  private forgetFile(): void {
    try { rmSync(this.file, { force: true }) } catch { throw cloudError('persistence') }
  }

  private remember(value: Credential, useCloudSettings: boolean): boolean {
    let encrypted: Buffer
    try {
      if (!this.options.cipher.isAvailable()) return false
      const { origin, username, token, expiresAt } = value
      encrypted = this.options.cipher.encrypt(JSON.stringify({ origin, username, token, expiresAt, useCloudSettings }))
    } catch { return false }
    const temporary = this.file + '.' + randomUUID() + '.tmp'
    try {
      const fd = openSync(temporary, 'wx', 0o600)
      try { writeFileSync(fd, encrypted); fsyncSync(fd) } finally { closeSync(fd) }
      renameSync(temporary, this.file)
      return true
    } catch { throw cloudError('persistence') }
    finally { try { rmSync(temporary, { force: true }) } catch { /* Encrypted, private staging file. */ } }
  }

  private clear(): void {
    this.active?.cancel.abort()
    this.active = null
  }

  private expire(): void {
    this.clear()
    try { this.forgetFile() } catch { /* A rejected or expired credential cannot authenticate. */ }
  }

  state(): ToolboxCloudState {
    if (this.active && Date.parse(this.active.expiresAt) <= Date.now()) this.expire()
    const current = this.active
    return { origin: current?.origin ?? null, username: current?.username ?? null, expiresAt: current?.expiresAt ?? null,
      remembered: current?.remembered ?? false, sessionId: current?.id ?? null }
  }

  assertSession(id: string): void {
    if (!this.state().sessionId) throw cloudError('session')
    if (id !== this.active?.id) throw cloudError('sessionChanged')
  }

  wantsCloudSettings(id: string): boolean {
    this.assertSession(id)
    return this.active!.useCloudSettings
  }

  setCloudSettingsPreference(id: string, enabled: boolean): void {
    this.assertSession(id)
    if (typeof enabled !== 'boolean') throw cloudError('invalidInput')
    const session = this.active!
    if (session.useCloudSettings === enabled) return
    if (session.remembered && !this.remember(session, enabled)) throw cloudError('persistence')
    session.useCloudSettings = enabled
  }

  async authenticate(mode: 'register' | 'login', input: ToolboxCloudAuth): Promise<ToolboxCloudState> {
    if (this.state().sessionId || this.authenticating) throw cloudError('busy')
    if (!input || (mode !== 'register' && mode !== 'login')) throw cloudError('invalidInput')
    const origin = syncOrigin(input.origin)
    const username = normalizeUsername(input.username)
    const password = input.password
    if (typeof password !== 'string' || password.length > 512 || [...password].length < 12 || [...password].length > 128
      || Buffer.byteLength(password) > 512) throw cloudError('invalidInput')
    this.authenticating = true
    try {
      let response: Response
      try {
        response = await requestToolboxCloud(new URL('/v2/auth/' + mode, origin), { method: 'POST', redirect: 'error', cache: 'no-store',
          credentials: 'omit', signal: AbortSignal.timeout(15_000), headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ username, password }) })
      } catch { throw cloudError(mode === 'register' ? 'registerUnconfirmed' : 'connection') }
      try {
        switch (response.status) {
          case 400: throw cloudError('invalidInput')
          case 401: throw cloudError('credentials')
          case 403: throw cloudError(mode === 'register' ? 'registrationClosed' : 'credentials')
          case 409: throw cloudError('usernameTaken')
          case 429: throw cloudError('rateLimited')
        }
        if (response.status !== (mode === 'register' ? 201 : 200)) throw cloudError('server')
        const value = credential(origin, await readSyncJson(response, 4096), username)
        const useCloudSettings = input.useCloudSettings === true
        let remembered = false
        try {
          if (input.remember === true) remembered = this.remember(value, useCloudSettings)
          if (!remembered) this.forgetFile()
        } catch (error) {
          await this.revoke(value).catch(() => undefined)
          throw error
        }
        this.active = startSession(value, remembered, useCloudSettings)
        return this.state()
      } finally { void response.body?.cancel().catch(() => undefined) }
    } finally { this.authenticating = false }
  }

  private async revoke(value: Credential): Promise<void> {
    try {
      const response = await requestToolboxCloud(new URL('/v2/auth/logout', value.origin), { method: 'POST', redirect: 'error', credentials: 'omit',
        cache: 'no-store', signal: AbortSignal.timeout(15_000), headers: { Authorization: 'Bearer ' + value.token } })
      void response.body?.cancel().catch(() => undefined)
      if (response.status !== 204 && response.status !== 401) throw cloudError('logoutUnconfirmed')
    } catch { throw cloudError('logoutUnconfirmed') }
  }

  async logout(id: string): Promise<ToolboxCloudState> {
    this.assertSession(id)
    const previous = this.active!
    this.forgetFile()
    this.clear()
    await this.revoke(previous)
    return this.state()
  }

  private async authorized<T>(id: string, operation: (session: Session, signal: AbortSignal) => Promise<T>): Promise<T> {
    this.assertSession(id)
    const session = this.active!
    try {
      const result = await operation(session, session.cancel.signal)
      this.assertSession(id)
      return result
    } catch (error) {
      if (this.active !== session) throw cloudError('sessionChanged')
      if (error instanceof DomainError && error.code === 'listSync.error.auth') {
        this.expire()
        throw cloudError('session')
      }
      throw error
    }
  }

  readSettings(id: string) {
    return this.authorized(id, (session, signal) => readSyncDocument(session, '/v2/settings', parseCloudSettings, signal, requestToolboxCloud))
  }

  async steamLinks(id: string, change?: { method: 'PUT' | 'DELETE'; steamId: string }): Promise<CloudSteamLinks> {
    if (change && (!isListSteamId(change.steamId) || !['PUT', 'DELETE'].includes(change.method))) throw cloudError('invalidInput')
    return this.authorized(id, async (session, signal) => {
      const path = change ? '/v2/steam-links/' + change.steamId : '/v2/steam-links'
      let response: Response
      try {
        response = await requestToolboxCloud(new URL(path, session.origin), {
          method: change?.method ?? 'GET', redirect: 'error', cache: 'no-store', credentials: 'omit',
          signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
          headers: { Accept: 'application/json', Authorization: 'Bearer ' + session.token }
        })
      } catch { throw cloudError(change ? 'linkUnconfirmed' : 'connection') }
      try {
        if (response.status === 401 || response.status === 403) throw new DomainError('listSync.error.auth', errors.session)
        if (response.status === 404 || response.status === 405) throw cloudError('linksUnsupported')
        if (response.status === 429) throw cloudError(change?.method === 'PUT' ? 'linkLimit' : 'rateLimited')
        if (response.status !== 200) throw cloudError(change ? 'linkUnconfirmed' : 'server')
        let result: CloudSteamLinks
        try { result = parseSteamLinks(await readSyncJson(response, 16_384)) }
        catch { throw cloudError(change ? 'linkUnconfirmed' : 'server') }
        if (change && result.links.some(link => link.steamId === change.steamId) !== (change.method === 'PUT')) {
          throw cloudError('linkUnconfirmed')
        }
        return result
      } finally { void response.body?.cancel().catch(() => undefined) }
    })
  }

  writeSettings(id: string, document: CloudSettingsDocument, etag: string | null) {
    return this.authorized(id, (session, signal) => writeSyncDocument(session, '/v2/settings', document, parseCloudSettings, etag, signal, requestToolboxCloud))
  }

  async readLists(id: string, owner: string) {
    if (!isListSteamId(owner)) throw new DomainError('listSync.error.owner', '请选择有效的 Steam 账号')
    return this.authorized(id, (session, signal) => readSyncDocument(session, `/v2/lists/${owner}`,
      raw => parseListSnapshot(raw, owner), signal, requestToolboxCloud, this.options.requireLink))
  }

  async writeLists(id: string, document: ListSnapshot, etag: string | null) {
    const owner = document?.ownerSteamId
    if (!isListSteamId(owner)) throw new DomainError('listSync.error.owner', '请选择有效的 Steam 账号')
    return this.authorized(id, (session, signal) => writeSyncDocument(session, `/v2/lists/${owner}`, document,
      raw => parseListSnapshot(raw, owner), etag, signal, requestToolboxCloud, this.options.requireLink))
  }
}
