import { randomUUID } from 'node:crypto'
import { Agent } from 'node:https'
import type { ClientRequest, RequestOptions } from 'node:http'
import {
  EAuthSessionGuardType,
  EAuthTokenPlatformType,
  ESessionPersistence,
  LoginSession
} from 'steam-session'
import { DomainError } from '../shared/domain'
import { batchInterruption } from '../shared/batch-retry-policy'
import { CommentPreflightError } from '../shared/comment-preflight'
import {
  AccountRecord,
  AccountView,
  AppEvent,
  AuthStartResult,
  CommentCheckResult,
  FriendRecord,
  GuardType,
  SessionState
} from '../shared/types'
import { SqliteStore } from './store'
import { SteamCommunityClient } from './community-client'
import type { CommunityDiagnosticEvent } from './community-client'
import type { CommentAttemptEvidence, CommentVerificationResult } from './comment-reconciliation'
import type { ProfileBackgroundCatalog } from '../shared/profile-backgrounds'
import { STEAM_WEB_USER_AGENT } from './steam-user-agent'
import type { LoginDiagnosticEvent } from '../shared/diagnostics'
import { loginDiagnosticElapsed, loginDiagnosticEndpoint, loginDiagnosticFailure } from './login-diagnostic'
import { getCommunityWebCookies, isCommunityTransferError } from './community-web-session'
import { LoginApiTransport } from './login-api-transport'

interface RuntimeSession {
  accountId: string
  loginSession: LoginSession
  community: SteamCommunityClient
  cookies: string[]
  refreshAt: number
  refreshFailures: number
  refresh: Promise<string[]> | null
  recovering: boolean
}

export interface SteamNetwork {
  fetch: typeof fetch
  dispose(): void
  transport: 'node' | 'chromium' | 'adaptive'
}

export interface SteamServiceOptions {
  createNetwork?: () => SteamNetwork
  keepAliveMs?: number
  retryDelaysMs?: readonly number[]
  loginAttemptTimeoutMs?: number
  now?: () => number
  onLoginDiagnostic?: (event: LoginDiagnosticEvent) => void
  onDiagnostic?: (event: CommunityDiagnosticEvent | {
    phase: 'restore' | 'refresh' | 'recover'
    outcome: 'success' | 'transient' | 'expired'
    reason: string
  }) => void
}

const KEEP_ALIVE_MS = 10 * 60 * 1000
const RETRY_DELAYS_MS = [60_000, 120_000, 300_000]
const NETWORK_RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000]
const LOGIN_REQUEST_TIMEOUT_MS = 30_000
const LOGIN_ATTEMPT_TIMEOUT_MS = 60_000
const SESSION_VERIFY_RETRY_DELAYS_MS = [300, 900]
const MAX_RETRY_AFTER_MS = 7 * 24 * 60 * 60 * 1000
const LONG_LOGIN_WAIT_MESSAGE = 'Steam 登录服务要求的等待时间超出可自动处理范围，已停止本次重连；登录信息仍保留'

interface SessionStatus {
  state: SessionState
  message: string | null
  retryAt?: string | null
  retryAttempt?: number
}

interface ProfileSummary {
  steamId: string
  displayName: string
  avatarUrl: string
  onlineState: FriendRecord['onlineState']
}

type Emit = (event: AppEvent) => void

export class SteamService {
  private runtime: RuntimeSession | null = null
  private readonly pendingLogins = new Map<string, LoginSession>()
  private readonly completingLogins = new Set<string>()
  private readonly guardSubmissions = new Map<string, Promise<void>>()
  private readonly statuses = new Map<string, SessionStatus>()
  private readonly statusChecks = new Map<string, {
    generation: number; state: 'checking' | 'verified' | 'unverified'; checkedAt: string | null;
    message: string | null; promise?: Promise<AccountView>
  }>()
  private generation = 0
  private disposed = false
  private keepAliveTimer: ReturnType<typeof setTimeout> | null = null
  private readonly loginAgents = new Map<LoginSession, Agent>()
  private readonly loginRequests = new Map<LoginSession, AbortController>()
  private readonly loginTransports = new Map<LoginSession, LoginApiTransport>()
  private readonly loginNetworks = new Map<LoginSession, SteamNetwork>()
  private loginAttemptSequence = 0
  private readonly loginDiagnostics = new WeakMap<LoginSession, {
    attempt: number; mode: LoginDiagnosticEvent['mode']; startedAt: number; terminal: boolean; transport?: SteamNetwork['transport']
  }>()
  private readonly restorationFailures = new Map<string, number>()
  private restoration: { accountId: string; generation: number; promise: Promise<void> } | null = null
  private readonly restorationCooldowns = new Map<string, number>()
  private readonly restorationBlocks = new Set<string>()
  private readonly friendSyncs = new Map<
    string,
    { community: SteamCommunityClient; promise: Promise<number> }
  >()

  constructor(
    private readonly store: SqliteStore,
    private readonly emit: Emit,
    private readonly onSessionExpired: (accountId: string) => void,
    private readonly options: SteamServiceOptions = {}
  ) {}

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.generation += 1
    this.clearKeepAliveTimer()
    this.runtime = null
    for (const loginId of [...this.pendingLogins.keys()]) this.cancelLogin(loginId)
    for (const session of [...this.loginAgents.keys()]) this.releaseLoginSession(session)
    this.loginAgents.clear()
    this.restorationFailures.clear()
    this.restorationCooldowns.clear()
    this.restorationBlocks.clear()
    this.restoration = null
    this.statusChecks.clear()
  }

  getAccountViews(): AccountView[] {
    const activeAccountId = this.store.getActiveAccountId()
    return this.store.getAccounts().map((account) => {
      const status = this.statuses.get(account.id) ?? {
        state: account.id === activeAccountId ? 'offline' : 'offline',
        message: null
      }
      const check = this.statusChecks.get(account.id)
      return { ...account, sessionState: status.state, sessionMessage: status.message,
        ...(status.retryAt ? { sessionRetryAt: status.retryAt, sessionRetryAttempt: status.retryAttempt ?? 0 } : {}),
        ...(this.restorationBlocks.has(account.id) || (this.restorationCooldowns.get(account.id) ?? 0) > this.now()
          ? { sessionRetryBlocked: true } : {}),
        ...(check?.generation === this.generation ? { statusCheckState: check.state,
          statusCheckedAt: check.checkedAt, statusCheckMessage: check.message } : {}) }
    })
  }

  refreshAccountStatus(accountId: string): Promise<AccountView> {
    this.requireOpen()
    if (this.store.getActiveAccountId() !== accountId) {
      throw new DomainError('STATUS_CHECK_ACCOUNT_CHANGED', '请先切换到需要检查的账号')
    }
    const previous = this.statusChecks.get(accountId)
    if (previous?.generation === this.generation && previous.promise) return previous.promise
    const entry = { generation: this.generation, state: 'checking' as 'checking' | 'verified' | 'unverified',
      checkedAt: previous?.checkedAt ?? null, message: null as string | null, promise: undefined as Promise<AccountView> | undefined }
    this.statusChecks.set(accountId, entry)
    this.emit({ type: 'snapshotChanged' })
    entry.promise = (async () => {
      try {
        if (!this.runtime) {
          const status = this.statuses.get(accountId)
          const waitingRetry = Boolean(status?.retryAt && Number.isFinite(Date.parse(status.retryAt)))
          if (this.pendingLogins.size || (status?.state === 'restoring' && !waitingRetry)) {
            throw new DomainError('STATUS_CHECK_BUSY', '账号正在登录或恢复，请稍后检查')
          }
          await this.activateAccount(accountId, false)
          entry.generation = this.generation
        }
        const runtime = this.runtime
        if (!runtime || runtime.accountId !== accountId) {
          throw new DomainError('STATUS_CHECK_UNAVAILABLE', '当前没有可核验的网页会话，请先登录或稍后重试')
        }
        await this.ensureSessionFresh(accountId)
        if (this.runtime !== runtime) throw new DomainError('STATUS_CHECK_ACCOUNT_CHANGED', '账号或会话已改变，本次检查已取消')
        await runtime.community.verifySession()
        if (this.runtime !== runtime || !this.isAuthenticated(accountId)) {
          throw new DomainError('STATUS_CHECK_ACCOUNT_CHANGED', '账号或会话已改变，本次检查已取消')
        }
        entry.state = 'verified'
        entry.message = '已核验当前 Steam 网页登录身份；不代表留言权限或客户端在线状态'
      } catch (error) {
        entry.state = 'unverified'
        entry.message = publicErrorMessage(error)
      }
      if (this.disposed || this.store.getActiveAccountId() !== accountId
        || this.statusChecks.get(accountId) !== entry || entry.generation !== this.generation) {
        throw new DomainError('STATUS_CHECK_ACCOUNT_CHANGED', '账号或会话已改变，本次检查已取消')
      }
      entry.checkedAt = new Date(this.now()).toISOString()
      this.emit({ type: 'snapshotChanged' })
      return this.getAccountViews().find(account => account.id === accountId)!
    })().finally(() => { if (this.statusChecks.get(accountId) === entry) entry.promise = undefined })
    return entry.promise
  }

  async restoreActiveAccount(): Promise<void> {
    const accountId = this.store.getActiveAccountId()
    if (!accountId) return
    await this.activateAccount(accountId, false)
  }

  async activateAccount(accountId: string, persistSelection = true): Promise<void> {
    this.requireOpen()
    const account = this.store.getAccount(accountId)
    if (!account) throw new DomainError('ACCOUNT_NOT_FOUND', '账号不存在')
    if (this.runtime?.accountId === accountId) {
      if (this.runtime.recovering) await this.refreshWebSession(this.runtime)
      return
    }
    if (this.restoration?.accountId === accountId &&
      this.isCurrentTransition(this.restoration.generation, accountId)) return this.restoration.promise
    if (this.store.getActiveAccountId() === accountId && this.statuses.get(accountId)?.retryAt &&
      (this.restorationCooldowns.get(accountId) ?? 0) > this.now() && this.keepAliveTimer) return

    const generation = this.beginSessionTransition()
    for (const knownAccount of this.store.getAccounts()) {
      this.setStatus(knownAccount.id, 'offline', null, false)
    }
    if (persistSelection) this.store.setActiveAccountId(accountId)
    this.setStatus(accountId, 'restoring', '正在恢复 Steam 会话')

    const operation = this.restoreAccount(account, generation)
    this.restoration = { accountId, generation, promise: operation }
    try { await operation }
    finally { if (this.restoration?.promise === operation) this.restoration = null }
  }

  private async restoreAccount(account: AccountRecord, generation: number): Promise<void> {
    const accountId = account.id
    if (this.restorationBlocks.has(accountId)) {
      this.setStatus(accountId, 'error', LONG_LOGIN_WAIT_MESSAGE)
      return
    }
    const cooldown = this.restorationCooldowns.get(accountId) ?? 0
    if (cooldown > this.now()) {
      this.scheduleRestorationRetry(accountId, generation, cooldown - this.now(),
        this.restorationFailures.get(accountId) ?? 1, 'Steam 登录服务暂时拒绝或限流，已保留登录信息；等待后会自动重连')
      return
    }

    let refreshToken: string | null
    try {
      refreshToken = this.store.getRefreshToken(accountId)
    } catch (error) {
      this.setStatus(accountId, 'error', publicErrorMessage(error))
      throw error
    }
    if (!refreshToken) {
      this.setStatus(accountId, 'expired', '没有可用的自动登录令牌，请重新登录')
      return
    }

    let session: LoginSession | undefined
    let recovery: SessionRecoveryScope | undefined
    try {
      session = this.createLoginSession('restore')
      session.refreshToken = refreshToken
      recovery = this.createRecoveryScope(session)
      this.loginDiagnostic(session, 'web-cookies', 'started')
      const cookies = await this.communityWebCookies(session, recovery, account.steamId)
      if (!this.isCurrentTransition(generation, accountId)) return
      this.loginDiagnostic(session, 'web-cookies', 'success')
      const community = this.createCommunity(accountId, cookies, session)
      this.loginDiagnostic(session, 'session-verify', 'started')
      await this.verifyCandidateSession(session, community, recovery)
      if (!this.isCurrentTransition(generation, accountId)) return
      recovery.finish()
      this.loginDiagnostic(session, 'session-verify', 'success')
      this.persistChangedToken(accountId, session)
      this.restorationFailures.delete(accountId)
      this.restorationCooldowns.delete(accountId)
      this.restorationBlocks.delete(accountId)
      const runtime = this.makeRuntime(accountId, session, community, community.getCookies())
      this.runtime = runtime
      const profile = await this.tryGetProfile(community, accountId, false, session)
      if (this.runtime !== runtime || !this.isCurrentTransition(generation, accountId)) return
      this.store.updateAccountProfile(accountId, {
        accountName: account.accountName,
        displayName: profile?.displayName ?? account.displayName,
        avatarUrl: profile?.avatarUrl ?? account.avatarUrl
      })
      if (!runtime.recovering) {
        this.setStatus(accountId, 'authenticated', '已自动登录')
        this.diagnostic('restore', 'success', 'verified')
        this.loginDiagnostic(session, 'completed', 'success')
        this.scheduleKeepAlive(runtime)
      }
      void this.refreshStaleAccountData(accountId)
    } catch (error) {
      if (!this.isCurrentTransition(generation, accountId)) return
      if (session) this.loginFailure(session, error)
      this.runtime = null
      if (isDefinitiveAuthenticationError(error)) {
        this.setStatus(accountId, 'expired', '自动登录令牌已失效，请重新登录')
        this.diagnostic('restore', 'expired', 'credentials_rejected')
        this.emit({ type: 'notice', level: 'warning', message: '自动登录令牌已失效，请重新登录' })
      } else {
        const failures = this.restorationFailures.get(accountId) ?? 0
        this.restorationFailures.set(accountId, failures + 1)
        const reason = loginFailureReason(error)
        let message = reason === 'network' || reason === 'timeout'
          ? 'Steam 登录连接暂时中断，已保留登录信息，正在自动重连；无需重新扫码'
          : isLoginEndpointRestricted(error)
            ? 'Steam 登录服务暂时拒绝或限流，已保留登录信息；等待后会自动重连'
            : 'Steam 自动登录暂时失败，将稍后重试；无需反复扫码'
        const retryAfter = sessionRetryAfterMs(error)
        if (retryAfter !== undefined && (!Number.isFinite(retryAfter) || retryAfter > MAX_RETRY_AFTER_MS)) {
          message = LONG_LOGIN_WAIT_MESSAGE
          this.restorationBlocks.add(accountId)
          this.setStatus(accountId, 'error', message)
        } else {
          const restricted = isLoginEndpointRestricted(error)
          const delay = Math.max(this.retryDelay(failures, reason === 'network' || reason === 'timeout'),
            restricted ? RETRY_DELAYS_MS[Math.min(failures, RETRY_DELAYS_MS.length - 1)]! : 0,
            Math.max(0, retryAfter ?? 0))
          if (isLoginEndpointRestricted(error) || (retryAfter ?? 0) > 0) this.restorationCooldowns.set(accountId, this.now() + delay)
          this.scheduleRestorationRetry(accountId, generation, delay, failures + 1, message)
        }
        this.diagnostic('restore', 'transient', reason)
        if (failures === 0) this.emit({ type: 'notice', level: 'warning', message })
      }
    } finally {
      recovery?.finish()
      if (this.runtime?.loginSession !== session) this.releaseLoginSession(session)
    }
  }

  async startQrLogin(expectedSteamId?: string): Promise<AuthStartResult> {
    this.requireOpen()
    this.validateLoginTarget(expectedSteamId)
    this.prepareManualLogin()
    const loginId = randomUUID()
    const session = this.createLoginSession('qr')
    this.attachPendingLogin(loginId, session, expectedSteamId)
    try {
      const response = await session.startWithQR()
      if (this.pendingLogins.get(loginId) !== session && this.runtime?.loginSession !== session) {
        throw new DomainError('LOGIN_NOT_FOUND', '登录请求已失效，请重新开始')
      }
      if (!response.qrChallengeUrl) {
        throw new DomainError('QR_UNAVAILABLE', 'Steam 未返回二维码登录地址')
      }
      this.loginDiagnostic(session, 'qr-ready', 'success')
      return {
        loginId,
        mode: 'qr',
        qrChallengeUrl: response.qrChallengeUrl,
        actionRequired: true,
        guardTypes: mapGuardTypes(response.validActions?.map((item) => item.type) ?? [])
      }
    } catch (error) {
      this.loginFailure(session, error)
      this.cancelLogin(loginId)
      throw error
    }
  }

  async startCredentialsLogin(accountName: string, password: string, expectedSteamId?: string): Promise<AuthStartResult> {
    this.requireOpen()
    this.validateLoginTarget(expectedSteamId)
    const normalizedName = accountName.trim()
    if (!normalizedName || !password) {
      throw new DomainError('MISSING_CREDENTIALS', '请输入 Steam 登录名和密码')
    }
    this.prepareManualLogin()
    const loginId = randomUUID()
    const session = this.createLoginSession('credentials')
    this.attachPendingLogin(loginId, session, expectedSteamId)
    try {
      const response = await session.startWithCredentials({
        accountName: normalizedName,
        password,
        persistence: ESessionPersistence.Persistent
      })
      const actions = response.validActions ?? []
      return {
        loginId,
        mode: 'credentials',
        actionRequired: response.actionRequired,
        guardTypes: mapGuardTypes(actions.map((item) => item.type)),
        guardDetail: actions.find((item) => item.detail)?.detail
      }
    } catch (error) {
      this.loginFailure(session, error)
      this.cancelLogin(loginId)
      throw error
    }
  }

  async submitSteamGuard(loginId: string, code: string): Promise<void> {
    const session = this.pendingLogins.get(loginId)
    if (!session) throw new DomainError('LOGIN_NOT_FOUND', '登录请求已失效，请重新开始')
    if (this.completingLogins.has(loginId)) return
    const pending = this.guardSubmissions.get(loginId)
    if (pending) return pending
    const normalizedCode = code.trim()
    if (!normalizedCode) throw new DomainError('EMPTY_GUARD_CODE', '请输入 Steam Guard 验证码')
    const operation = (async (): Promise<void> => {
      this.loginDiagnostic(session, 'guard-submit', 'started')
      try {
        await session.submitSteamGuardCode(normalizedCode)
        this.loginDiagnostic(session, 'guard-submit', 'success')
      } catch (error) {
        // The SDK cancels its auth polling after authentication, before web cookies are ready.
        if (this.pendingLogins.get(loginId) === session && this.completingLogins.has(loginId)) return
        this.loginDiagnostic(session, 'guard-submit', 'failed', loginDiagnosticFailure(error))
        throw error
      }
    })()
    this.guardSubmissions.set(loginId, operation)
    try { await operation }
    finally { if (this.guardSubmissions.get(loginId) === operation) this.guardSubmissions.delete(loginId) }
  }

  cancelLogin(loginId: string): void {
    const session = this.pendingLogins.get(loginId)
    if (!session) return
    this.pendingLogins.delete(loginId)
    this.releaseLoginSession(session)
  }

  removeAccount(accountId: string): void {
    if (this.runtime?.accountId === accountId || this.store.getActiveAccountId() === accountId) {
      this.beginSessionTransition()
    } else this.cancelPendingLogins()
    this.statuses.delete(accountId)
    this.restorationFailures.delete(accountId)
    this.restorationCooldowns.delete(accountId)
    this.restorationBlocks.delete(accountId)
    this.store.deleteAccount(accountId)
    this.emit({ type: 'snapshotChanged' })
  }

  async syncFriends(accountId: string): Promise<number> {
    const community = this.requireActiveCommunity(accountId)
    const existing = this.friendSyncs.get(accountId)
    if (existing?.community === community) return existing.promise

    const promise = this.performFriendSync(accountId, community).finally(() => {
      if (this.friendSyncs.get(accountId)?.promise === promise) {
        this.friendSyncs.delete(accountId)
      }
    })
    this.friendSyncs.set(accountId, { community, promise })
    return promise
  }

  private async performFriendSync(
    accountId: string,
    community: SteamCommunityClient
  ): Promise<number> {
    const relationships = await community.getFriendRelationships()
    this.requireCurrentSyncSession(accountId, community)
    const friendIds = Object.entries(relationships)
      .filter(([, relationship]) => relationship === 3)
      .map(([steamId]) => steamId)
    const cached = new Map(this.store.getFriends(accountId).map((friend) => [friend.steamId, friend]))
    const { profiles: resolvedProfiles, error } = await community.getProfileSummaries(friendIds)
    this.requireCurrentSyncSession(accountId, community)
    if (error instanceof DomainError && error.code === 'SESSION_EXPIRED') throw error
    const profileFailures = friendIds.filter((steamId) => !resolvedProfiles.has(steamId)).length
    const summaries = friendIds.map((steamId) => {
      const profile = resolvedProfiles.get(steamId)
      if (profile) return profile
      const previous = cached.get(steamId)
      return {
        steamId,
        displayName: previous?.displayName ?? steamId,
        avatarUrl: previous?.avatarUrl ?? '',
        onlineState: previous?.onlineState ?? 'unknown'
      } satisfies ProfileSummary
    })

    const syncedAt = new Date().toISOString()
    this.store.replaceFriends(
      accountId,
      summaries.map((profile) => ({
        accountId,
        steamId: profile.steamId,
        displayName: profile.displayName,
        avatarUrl: profile.avatarUrl,
        profileUrl: `https://steamcommunity.com/profiles/${profile.steamId}`,
        onlineState: profile.onlineState,
        syncedAt
      })),
      { verifiedNameIds: new Set(friendIds.filter((steamId) => resolvedProfiles.has(steamId))) }
    )
    this.emit({ type: 'snapshotChanged' })
    if (profileFailures > 0) {
      this.emit({
        type: 'notice',
        level: 'warning',
        message:
          `好友列表已更新（${friendIds.length} 位），但 ${profileFailures} 位资料暂未刷新，` +
          `已保留缓存或 SteamID。原因：${error ? publicErrorMessage(error) : 'Steam 未返回完整好友资料'}`
      })
    } else {
      this.emit({
        type: 'notice',
        level: 'success',
        message: `已同步 ${friendIds.length} 位好友及资料`
      })
    }
    return friendIds.length
  }

  private requireCurrentSyncSession(accountId: string, community: SteamCommunityClient): void {
    if (
      this.runtime?.community !== community ||
      this.runtime.accountId !== accountId ||
      this.store.getActiveAccountId() !== accountId ||
      !this.store.getAccount(accountId)
    ) {
      throw new DomainError('SYNC_CANCELLED', '账号或登录会话已变更，本次好友同步已取消')
    }
  }

  async syncEmoticons(accountId: string): Promise<number> {
    const community = this.requireActiveCommunity(accountId)
    const emoticons = await community.getEmoticons()
    this.requireCurrentSyncSession(accountId, community)
    this.store.replaceEmoticons(accountId, emoticons)
    this.emit({ type: 'snapshotChanged' })
    return emoticons.length
  }

  async postProfileComment(
    accountId: string,
    friendSteamId: string,
    message: string,
    canSubmit: () => boolean = () => true,
    onEvidence?: (evidence: CommentAttemptEvidence) => void
  ): Promise<{ commentId: string | null }> {
    let community = this.requireActiveCommunity(accountId)
    if (!this.store.hasActiveFriend(accountId, friendSteamId)) {
      throw new DomainError('FRIEND_NOT_FOUND', '该用户不在当前账号已同步的好友列表中')
    }
    if (this.store.isBlacklisted(accountId, friendSteamId)) {
      throw new DomainError('FRIEND_BLACKLISTED', '该好友在当前账号黑名单中，已阻止留言')
    }
    try {
      await this.ensureSessionFresh(accountId)
      community = this.requireActiveCommunity(accountId)
    } catch (error) {
      const detail = batchInterruption(error)
      if (detail.code === 'NETWORK_ERROR' || detail.code === 'SERVER_ERROR') {
        throw new CommentPreflightError('留言前网络或服务请求失败，尚未提交留言', detail)
      }
      throw new DomainError('SESSION_PREPARATION_FAILED',
        `Steam 会话准备失败，尚未提交留言。原因：${publicErrorMessage(error)}`,
        true, error instanceof DomainError ? error.retryAfterMs : undefined)
    }
    if (!this.store.hasActiveFriend(accountId, friendSteamId)) {
      throw new DomainError('FRIEND_NOT_FOUND', '该用户不在当前账号已同步的好友列表中')
    }
    if (this.store.isBlacklisted(accountId, friendSteamId)) {
      throw new DomainError('FRIEND_BLACKLISTED', '该好友在当前账号黑名单中，已阻止留言')
    }
    const runtime = this.runtime
    return community.postProfileComment(friendSteamId, message, () => {
      if (this.disposed || !runtime || this.runtime !== runtime || runtime.community !== community ||
        this.store.getActiveAccountId() !== accountId || !this.isAuthenticated(accountId) || !canSubmit()) {
        throw new DomainError('SESSION_PREPARATION_FAILED', '账号、会话或任务状态已改变，尚未提交留言；请检查原任务后继续', true)
      }
      if (!this.store.hasActiveFriend(accountId, friendSteamId)) {
        throw new DomainError('FRIEND_NOT_FOUND', '该用户已不在当前账号好友列表中，尚未提交留言')
      }
      if (this.store.isBlacklisted(accountId, friendSteamId)) {
        throw new DomainError('FRIEND_BLACKLISTED', '该好友已加入当前账号黑名单，尚未提交留言')
      }
    }, onEvidence)
  }

  async reconcileProfileComment(
    accountId: string,
    friendSteamId: string,
    message: string,
    evidence: CommentAttemptEvidence | null,
    canCheck: () => boolean = () => true
  ): Promise<CommentVerificationResult> {
    this.requireActiveCommunity(accountId)
    const runtime = this.runtime!
    const assertCurrent = (): void => {
      if (this.disposed || this.runtime !== runtime || this.store.getActiveAccountId() !== accountId ||
        !this.isAuthenticated(accountId) || !canCheck()) {
        throw new DomainError('CHECK_CANCELLED', '账号、会话或任务状态已变更，本次只读留言核对已取消')
      }
    }
    assertCurrent()
    await this.ensureSessionFresh(accountId)
    assertCurrent()
    const community = runtime.community
    const result = await community.reconcileProfileComment(friendSteamId, message, evidence, assertCurrent)
    assertCurrent()
    if (runtime.community !== community) {
      throw new DomainError('CHECK_CANCELLED', 'Steam 登录会话已变更，本次只读留言核对已取消')
    }
    return result
  }

  async checkCommentEligibility(accountId: string, steamId: string): Promise<CommentCheckResult> {
    const community = this.requireActiveCommunity(accountId)
    if (!this.store.getFriend(accountId, steamId)) {
      throw new DomainError('FRIEND_NOT_FOUND', '该用户不在当前账号已同步的好友列表中')
    }
    const result = await community.checkCommentEligibility(steamId)
    if (
      this.runtime?.community !== community ||
      this.runtime.accountId !== accountId ||
      this.store.getActiveAccountId() !== accountId ||
      !this.store.getAccount(accountId) ||
      !this.store.getFriend(accountId, steamId)
    ) {
      throw new DomainError('CHECK_CANCELLED', '账号、会话或好友关系已变更，本次检查结果已取消')
    }
    return result
  }

  async verifyCommentSession(accountId: string): Promise<void> {
    const community = this.requireActiveCommunity(accountId)
    await community.verifySession()
    if (this.runtime?.community !== community || this.store.getActiveAccountId() !== accountId
      || !this.isAuthenticated(accountId)) {
      throw new DomainError('SESSION_CHANGED', '账号或会话已变更，本次留言恢复核验已取消')
    }
  }

  isAuthenticated(accountId: string): boolean {
    return !this.disposed && this.runtime?.accountId === accountId && !this.runtime.recovering
  }

  async ensureSessionFresh(accountId: string): Promise<void> {
    this.requireOpen()
    this.requireActiveCommunity(accountId)
    const runtime = this.runtime!
    if (runtime.refresh) {
      await runtime.refresh
    } else if (runtime.recovering || (Number.isFinite(runtime.refreshAt) && this.now() >= runtime.refreshAt)) {
      await this.refreshWebSession(runtime)
    }
    if (this.runtime !== runtime || !this.isAuthenticated(accountId)) {
      throw new DomainError('SESSION_PREPARATION_FAILED', 'Steam 会话准备失败，尚未发送留言；任务已暂停，请稍后继续')
    }
  }

  async getArtworkWebCookies(accountId: string): Promise<string[]> {
    this.requireActiveCommunity(accountId)
    const runtime = this.runtime!
    let cookies: string[]
    try {
      cookies = await this.refreshWebSession(runtime)
    } catch {
      if (this.runtime !== runtime || this.store.getActiveAccountId() !== accountId) {
        throw new DomainError('ARTWORK_SESSION_CHANGED', '账号或登录会话已变更，请重新打开艺术作品工具')
      }
      throw new DomainError('ARTWORK_AUTH_FAILED', '无法准备 Steam 艺术作品会话，请确认网络后重新登录')
    }
    if (this.runtime !== runtime || this.store.getActiveAccountId() !== accountId) {
      throw new DomainError('ARTWORK_SESSION_CHANGED', '账号或登录会话已变更，请重新打开艺术作品工具')
    }
    return [...cookies]
  }

  async getAuthenticatorConfirmationSession(expectedSteamId: string, signal?: AbortSignal): Promise<{
    steamId: string; contextId: string; assertCurrent(): void
    list(params: URLSearchParams): Promise<unknown>; respond(params: URLSearchParams): Promise<unknown>
  }> {
    const accountId = this.store.getActiveAccountId(), account = accountId ? this.store.getAccount(accountId) : null
    if (!accountId || !account || account.steamId !== expectedSteamId) throw new DomainError('AUTH_CONFIRMATION_IDENTITY', 'AUTH_CONFIRMATION_IDENTITY')
    this.requireActiveCommunity(accountId)
    await this.ensureSessionFresh(accountId)
    const runtime = this.runtime!, community = runtime.community
    const assertCurrent = (): void => {
      if (signal?.aborted) throw new DomainError('AUTH_CONFIRMATION_CHANGED', 'AUTH_CONFIRMATION_CHANGED')
      if (this.disposed || this.runtime !== runtime || runtime.community !== community || this.store.getActiveAccountId() !== accountId || !this.isAuthenticated(accountId)) {
        throw new DomainError('AUTH_CONFIRMATION_CHANGED', 'AUTH_CONFIRMATION_CHANGED')
      }
    }
    assertCurrent()
    return { steamId: expectedSteamId, contextId: randomUUID(), assertCurrent,
      list: params => community.requestAuthenticatorConfirmation('list', expectedSteamId, params, assertCurrent, signal),
      respond: params => community.requestAuthenticatorConfirmation('respond', expectedSteamId, params, assertCurrent, signal) }
  }

  async getGameStatusLogin(accountId: string): Promise<{ steamId: string; accountName: string; webLogonToken: string }> {
    this.requireActiveCommunity(accountId)
    const runtime = this.runtime!
    await this.ensureSessionFresh(accountId)
    const requireCurrent = (): void => {
      if (this.runtime !== runtime || this.store.getActiveAccountId() !== accountId || !this.isAuthenticated(accountId)) {
        throw new DomainError('GAME_STATUS_SESSION_CHANGED', '工具箱账号或登录已变化，请重新连接游戏状态')
      }
    }
    requireCurrent()
    let login: { steamId: string; accountName: string; webLogonToken: string }
    try {
      login = await runtime.community.getGameStatusLogin()
    } catch (error) {
      if (!(error instanceof DomainError) || error.code !== 'SESSION_EXPIRED') throw error
      if (this.runtime !== runtime || this.store.getActiveAccountId() !== accountId) throw error
      // Coalesce with automatic cookie recovery, then obtain a fresh nonce once.
      await this.refreshWebSession(runtime)
      requireCurrent()
      login = await runtime.community.getGameStatusLogin()
    }
    requireCurrent()
    const account = this.store.getAccount(accountId)
    if (!account || login.steamId !== account.steamId) {
      throw new DomainError('GAME_STATUS_IDENTITY_MISMATCH', '工具箱登录身份不匹配，请在账号页重新登录')
    }
    return login
  }

  async getProfileBackgrounds(accountId: string, permitted: () => boolean = () => true): Promise<ProfileBackgroundCatalog> {
    const community = this.requireActiveCommunity(accountId)
    const runtime = this.runtime!
    const current = (): boolean => permitted() && this.runtime === runtime && this.store.getActiveAccountId() === accountId
    if (!current()) throw new DomainError('ARTWORK_SESSION_CHANGED', '账号或登录会话已变更，请重新打开艺术作品工具')
    const catalog = await community.getProfileBackgrounds(current)
    if (!current()) throw new DomainError('ARTWORK_SESSION_CHANGED', '账号或登录会话已变更，请重新打开艺术作品工具')
    return catalog
  }

  private createLoginSession(mode: LoginDiagnosticEvent['mode']): LoginSession {
    let session: LoginSession | undefined
    const network = this.options.createNetwork?.()
    const controller = new AbortController()
    const transport = new LoginApiTransport({ signal: controller.signal, fetchImpl: network?.fetch, onDiagnostic: event => {
      if (session) this.loginDiagnostic(session, 'request', event.outcome, event)
    } })
    const agent = new BoundedLoginAgent(LOGIN_REQUEST_TIMEOUT_MS, event => {
      if (session) this.loginDiagnostic(session, 'request', event.outcome, { ...event, transport: 'node' })
    }, () => this.now())
    try { session = new LoginSession(EAuthTokenPlatformType.WebBrowser, { agent, transport, userAgent: STEAM_WEB_USER_AGENT }) }
    catch (error) {
      transport.close()
      agent.destroy()
      try { network?.dispose() } catch { /* A failed initialization must still release its private network. */ }
      throw error
    }
    session.loginTimeout = 5 * 60 * 1000
    this.loginAgents.set(session, agent)
    this.loginRequests.set(session, controller)
    this.loginTransports.set(session, transport)
    if (network) this.loginNetworks.set(session, network)
    this.loginAttemptSequence = this.loginAttemptSequence % 0xffff_ffff + 1
    this.loginDiagnostics.set(session, { attempt: this.loginAttemptSequence, mode, startedAt: this.now(), terminal: false,
      ...(network ? { transport: network.transport } : {}) })
    this.loginDiagnostic(session, 'requested', 'started')
    return session
  }

  private createRecoveryScope(session: LoginSession): SessionRecoveryScope {
    const owner = this.loginRequests.get(session)
    if (!owner || owner.signal.aborted) throw new DomainError('SESSION_CHANGED', 'Steam 账号或会话已变更')
    const configured = this.options.loginAttemptTimeoutMs ?? LOGIN_ATTEMPT_TIMEOUT_MS
    const timeoutMs = Number.isFinite(configured) && configured > 0 && configured <= 2_147_483_647 ? configured : LOGIN_ATTEMPT_TIMEOUT_MS
    return new SessionRecoveryScope(owner.signal, timeoutMs, () => this.now())
  }

  private communityWebCookies(session: LoginSession, recovery: SessionRecoveryScope, expectedSteamId: string): Promise<string[]> {
    return recovery.run(() => getCommunityWebCookies(expectedSteamId, session.refreshToken, {
      fetchImpl: this.sessionFetch(session),
      signal: recovery.signal,
      onDiagnostic: event => this.loginDiagnostic(session, 'request', event.outcome, event)
    }))
  }

  private async verifyCandidateSession(session: LoginSession, community: SteamCommunityClient, recovery: SessionRecoveryScope): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await recovery.run(() => community.verifySession(recovery.signal))
        return
      } catch (error) {
        const retryDelay = SESSION_VERIFY_RETRY_DELAYS_MS[attempt]
        if (retryDelay === undefined || recovery.signal.aborted || !canRetrySessionVerification(error)) throw error
        const delay = Math.max(retryDelay, sessionRetryAfterMs(error) ?? 0)
        // Preserve server cooldowns for the outer recovery scheduler instead of starting a new exchange early.
        if (!Number.isFinite(delay) || delay >= recovery.remainingMs()) throw error
        this.loginDiagnostic(session, 'session-verify', 'failed', loginDiagnosticFailure(error))
        await recovery.wait(delay)
      }
    }
  }

  private scheduleRestorationRetry(accountId: string, generation: number, delayMs: number, attempt: number, message: string): void {
    const retryAt = new Date(this.now() + delayMs).toISOString()
    this.setStatus(accountId, 'restoring', message, true, { at: retryAt, attempt })
    this.keepAliveTimer = setTimeout(() => {
      this.keepAliveTimer = null
      if (this.isCurrentTransition(generation, accountId)) void this.activateAccount(accountId, false).catch(() => undefined)
    }, delayMs)
    this.keepAliveTimer.unref?.()
  }

  private validateLoginTarget(expectedSteamId?: string): void {
    if (expectedSteamId !== undefined && (typeof expectedSteamId !== 'string' || !/^\d{17}$/.test(expectedSteamId))) {
      throw new DomainError('INVALID_LOGIN_TARGET', '请选择有效的 Steam 账号')
    }
  }

  private attachPendingLogin(loginId: string, session: LoginSession, expectedSteamId?: string): void {
    this.pendingLogins.set(loginId, session)
    session.on('authenticated', () => {
      void this.finishPendingLogin(loginId, session, expectedSteamId)
    })
    session.on('remoteInteraction', () => {
      if (this.pendingLogins.get(loginId) !== session) return
      this.loginDiagnostic(session, 'remote-interaction', 'success')
      this.emit({ type: 'authRemoteInteraction', loginId })
    })
    session.on('timeout', () => {
      this.failPendingLogin(loginId, 'Steam 登录确认超时，请重新生成二维码', new DomainError('LOGIN_ATTEMPT_TIMEOUT', 'Login timeout'))
    })
    session.on('error', (error: Error) => {
      this.failPendingLogin(loginId, publicErrorMessage(error), error)
    })
  }

  private async finishPendingLogin(loginId: string, session: LoginSession, expectedSteamId?: string): Promise<void> {
    if (!this.pendingLogins.has(loginId) || this.completingLogins.has(loginId)) return
    this.completingLogins.add(loginId)
    const generation = this.generation
    const current = (): boolean => !this.disposed && this.generation === generation && this.pendingLogins.get(loginId) === session
    let recovery: SessionRecoveryScope | undefined
    try {
      this.loginDiagnostic(session, 'authenticated', 'success')
      const accountId = session.steamID.getSteamID64()
      if (expectedSteamId !== undefined && expectedSteamId !== accountId) {
        throw new DomainError('LOGIN_ACCOUNT_MISMATCH', 'Steam 确认的是另一个账号，请核对所选 SteamID 后重新授权')
      }
      this.emit({ type: 'authCompleting', loginId })
      recovery = this.createRecoveryScope(session)
      this.loginDiagnostic(session, 'web-cookies', 'started')
      const cookies = await this.communityWebCookies(session, recovery, accountId)
      if (!current()) return
      this.loginDiagnostic(session, 'web-cookies', 'success')
      const community = this.createCommunity(accountId, cookies, session)
      this.loginDiagnostic(session, 'session-verify', 'started')
      await this.verifyCandidateSession(session, community, recovery)
      if (!current()) return
      recovery.finish()
      this.loginDiagnostic(session, 'session-verify', 'success')
      const existing = this.store.getAccount(accountId)
      const profile = await this.tryGetProfile(community, accountId, true, session)
      if (!current()) return
      const timestamp = new Date().toISOString()
      const account: AccountRecord = {
        id: accountId,
        steamId: accountId,
        accountName: session.accountName || existing?.accountName || accountId,
        displayName: profile?.displayName || existing?.displayName || session.accountName || accountId,
        avatarUrl: profile?.avatarUrl || existing?.avatarUrl || '',
        createdAt: existing?.createdAt ?? timestamp,
        lastLoginAt: timestamp,
        lastFriendSyncAt: existing?.lastFriendSyncAt ?? null,
        lastEmoticonSyncAt: existing?.lastEmoticonSyncAt ?? null
      }
      const canPersist = this.store.getSecretStorageInfo().available
      this.store.upsertAccount(account, canPersist ? session.refreshToken : undefined)
      this.restorationFailures.delete(accountId)
      this.restorationCooldowns.delete(accountId)
      this.restorationBlocks.delete(accountId)
      this.clearKeepAliveTimer()
      if (this.runtime?.loginSession !== session && this.runtime) this.releaseLoginSession(this.runtime.loginSession)
      this.generation += 1
      this.runtime = this.makeRuntime(accountId, session, community, community.getCookies())
      for (const knownAccount of this.store.getAccounts()) {
        this.setStatus(knownAccount.id, knownAccount.id === accountId ? 'authenticated' : 'offline', null, false)
      }
      this.pendingLogins.delete(loginId)
      this.loginDiagnostic(session, 'completed', 'success')
      this.emit({ type: 'authFinished', loginId, accountId })
      this.emit({ type: 'snapshotChanged' })
      this.scheduleKeepAlive(this.runtime)
      if (!canPersist) {
        this.emit({
          type: 'notice',
          level: 'warning',
          message: 'Windows 安全存储不可用，本次会话不会自动登录'
        })
      }
      void this.refreshStaleAccountData(accountId, true)
    } catch (error) {
      const failure = loginDiagnosticFailure(error)
      const message = ['network', 'timeout', 'dns', 'tls'].includes(failure.reason ?? '')
        ? 'Steam 授权已完成，但 Community 网络连接失败；请检查浏览器能否访问 Steam 社区及当前代理或加速器设置'
        : publicErrorMessage(error)
      this.failPendingLogin(loginId, message, error)
    } finally {
      recovery?.finish()
      this.completingLogins.delete(loginId)
      if (this.runtime?.loginSession !== session) this.releaseLoginSession(session)
    }
  }

  private failPendingLogin(loginId: string, message: string, error?: unknown): void {
    const session = this.pendingLogins.get(loginId)
    if (!session) return
    this.loginFailure(session, error)
    this.pendingLogins.delete(loginId)
    this.completingLogins.delete(loginId)
    this.releaseLoginSession(session)
    this.emit({ type: 'authFailed', loginId, message })
  }

  private sessionFetch(session: LoginSession): typeof fetch | undefined {
    const network = this.loginNetworks.get(session)
    if (this.options.createNetwork && !network) throw new DomainError('SESSION_CHANGED', 'Steam 账号或会话已变更')
    return network?.fetch
  }

  private createCommunity(accountId: string, cookies: string[], session: LoginSession): SteamCommunityClient {
    const community = new SteamCommunityClient(accountId, cookies, () => {
      if (this.runtime?.community !== community) return
      const runtime = this.runtime
      if (!runtime.recovering) {
        runtime.recovering = true
        this.setStatus(accountId, 'restoring', 'Steam 网页会话已失效，正在自动恢复；任务保持暂停')
        this.onSessionExpired(accountId)
      }
      void this.refreshWebSession(runtime).catch(() => undefined)
    }, event => this.options.onDiagnostic?.(event), this.sessionFetch(session))
    return community
  }

  private makeRuntime(accountId: string, loginSession: LoginSession, community: SteamCommunityClient, cookies: string[]): RuntimeSession {
    return { accountId, loginSession, community, cookies: [...cookies], refreshAt: this.now() + this.keepAliveMs(),
      refreshFailures: 0, refresh: null, recovering: false }
  }

  private refreshWebSession(runtime: RuntimeSession): Promise<string[]> {
    if (runtime.refresh) return runtime.refresh
    if (!this.isCurrentRuntime(runtime)) {
      return Promise.reject(new DomainError('SESSION_CHANGED', 'Steam 账号或会话已变更'))
    }
    if (this.restorationBlocks.has(runtime.accountId)) {
      return Promise.reject(new DomainError('SESSION_RETRY_BLOCKED', LONG_LOGIN_WAIT_MESSAGE))
    }
    const cooldown = this.restorationCooldowns.get(runtime.accountId) ?? 0
    if (cooldown > this.now()) {
      return Promise.reject(new DomainError('SESSION_RETRY_COOLDOWN', 'Steam 登录服务仍在冷却，已保留现有会话，请稍后重试', true, cooldown - this.now()))
    }
    this.clearKeepAliveTimer()
    const phase = runtime.recovering ? 'recover' : 'refresh'
    let operation!: Promise<string[]>
    operation = (async (): Promise<string[]> => {
      let recovery: SessionRecoveryScope | undefined
      try {
        recovery = this.createRecoveryScope(runtime.loginSession)
        // WebBrowser tokens must use finalizelogin; refreshAccessToken is not supported for this platform.
        const cookies = await this.communityWebCookies(runtime.loginSession, recovery, runtime.accountId)
        if (!this.isCurrentRuntime(runtime)) throw new DomainError('SESSION_CHANGED', 'Steam 账号或会话已变更')
        const candidate = this.createCommunity(runtime.accountId, cookies, runtime.loginSession)
        await this.verifyCandidateSession(runtime.loginSession, candidate, recovery)
        if (!this.isCurrentRuntime(runtime)) throw new DomainError('SESSION_CHANGED', 'Steam 账号或会话已变更')
        recovery.finish()
        this.persistChangedToken(runtime.accountId, runtime.loginSession)
        const verifiedCookies = candidate.getCookies()
        runtime.community.replaceCookies(verifiedCookies)
        runtime.cookies = [...verifiedCookies]
        runtime.refreshFailures = 0
        this.restorationCooldowns.delete(runtime.accountId)
        runtime.refreshAt = this.now() + this.keepAliveMs()
        const recovered = runtime.recovering
        runtime.recovering = false
        if (recovered) {
          this.setStatus(runtime.accountId, 'authenticated', 'Steam 会话已自动恢复，请查看任务的恢复状态')
          this.emit({ type: 'notice', level: 'success', message: 'Steam 会话已自动恢复，请在任务列表查看继续安排' })
        }
        this.diagnostic(phase, 'success', 'verified')
        return [...verifiedCookies]
      } catch (error) {
        if (!this.isCurrentRuntime(runtime)) throw error
        if (isDefinitiveAuthenticationError(error)) {
          const alreadyPaused = runtime.recovering
          this.runtime = null
          this.releaseLoginSession(runtime.loginSession)
          this.setStatus(runtime.accountId, 'expired', 'Steam 自动登录令牌已失效，请重新登录；原任务保持暂停')
          if (!alreadyPaused) this.onSessionExpired(runtime.accountId)
          this.diagnostic(phase, 'expired', 'credentials_rejected')
        } else {
          if (error instanceof DomainError && error.code === 'SESSION_EXPIRED' && !runtime.recovering) {
            runtime.recovering = true
            this.onSessionExpired(runtime.accountId)
          }
          const failures = runtime.refreshFailures++
          const retryAfter = sessionRetryAfterMs(error) ?? 0
          if (!Number.isFinite(retryAfter) || retryAfter > MAX_RETRY_AFTER_MS) {
            runtime.refreshAt = Infinity
            this.restorationBlocks.add(runtime.accountId)
            this.setStatus(runtime.accountId, runtime.recovering ? 'error' : 'authenticated', LONG_LOGIN_WAIT_MESSAGE)
          } else {
            const restricted = isLoginEndpointRestricted(error)
            const delay = Math.max(this.retryDelay(failures), retryAfter)
            runtime.refreshAt = this.now() + delay
            if (restricted || retryAfter > 0) this.restorationCooldowns.set(runtime.accountId, runtime.refreshAt)
          }
          if (runtime.recovering && Number.isFinite(runtime.refreshAt)) {
            this.setStatus(runtime.accountId, 'restoring', 'Steam 会话恢复暂时失败，将稍后重试；原任务保持暂停')
          }
          this.diagnostic(phase, 'transient', error instanceof DomainError ? safeDiagnosticReason(error.code) : 'network_or_service')
        }
        throw error
      } finally {
        recovery?.finish()
        if (runtime.refresh === operation) runtime.refresh = null
        if (this.isCurrentRuntime(runtime)) this.scheduleKeepAlive(runtime)
      }
    })()
    runtime.refresh = operation
    return operation
  }

  private persistChangedToken(accountId: string, session: LoginSession): void {
    if (!session.refreshToken || !this.store.getSecretStorageInfo().available) return
    if (this.store.getRefreshToken(accountId) !== session.refreshToken) {
      this.store.saveRefreshToken(accountId, session.refreshToken)
    }
  }

  private scheduleKeepAlive(runtime: RuntimeSession): void {
    this.clearKeepAliveTimer()
    if (!this.isCurrentRuntime(runtime) || !Number.isFinite(runtime.refreshAt)) return
    this.keepAliveTimer = setTimeout(() => {
      this.keepAliveTimer = null
      if (this.isCurrentRuntime(runtime)) void this.refreshWebSession(runtime).catch(() => undefined)
    }, Math.max(1, runtime.refreshAt - this.now()))
    this.keepAliveTimer.unref?.()
  }

  private clearKeepAliveTimer(): void {
    if (this.keepAliveTimer) clearTimeout(this.keepAliveTimer)
    this.keepAliveTimer = null
  }

  private beginSessionTransition(): number {
    this.generation += 1
    this.restoration = null
    this.clearKeepAliveTimer()
    if (this.runtime) this.releaseLoginSession(this.runtime.loginSession)
    this.runtime = null
    this.cancelPendingLogins()
    for (const session of [...this.loginAgents.keys()]) this.releaseLoginSession(session)
    return this.generation
  }

  private cancelPendingLogins(): void {
    for (const loginId of [...this.pendingLogins.keys()]) this.cancelLogin(loginId)
  }

  private prepareManualLogin(): void {
    this.cancelPendingLogins()
    // A delayed automatic restore must never cancel or overwrite a new manual login.
    if (!this.runtime) {
      this.generation += 1
      this.restoration = null
      this.clearKeepAliveTimer()
      for (const session of [...this.loginAgents.keys()]) this.releaseLoginSession(session)
      const accountId = this.store.getActiveAccountId()
      if (accountId) this.setStatus(accountId, 'offline', '已切换为手动登录，自动重连已停止；保存的登录信息未删除')
    }
  }

  private releaseLoginSession(session: LoginSession | undefined): void {
    if (!session) return
    this.loginDiagnostic(session, 'cancelled', 'cancelled', { reason: 'cancelled' })
    this.loginRequests.get(session)?.abort(new DomainError('SESSION_CHANGED', 'Steam 账号或会话已变更'))
    this.loginRequests.delete(session)
    this.loginTransports.get(session)?.close()
    this.loginTransports.delete(session)
    const network = this.loginNetworks.get(session)
    this.loginNetworks.delete(session)
    try { network?.dispose() } catch { /* Releasing one network must not block other sessions. */ }
    session.cancelLoginAttempt?.()
    this.loginAgents.get(session)?.destroy()
    this.loginAgents.delete(session)
  }

  private isCurrentTransition(generation: number, accountId: string): boolean {
    return !this.disposed && this.generation === generation && this.store.getActiveAccountId() === accountId && !!this.store.getAccount(accountId)
  }

  private isCurrentRuntime(runtime: RuntimeSession): boolean {
    return !this.disposed && this.runtime === runtime && this.store.getActiveAccountId() === runtime.accountId && !!this.store.getAccount(runtime.accountId)
  }

  private requireOpen(): void {
    if (this.disposed) throw new DomainError('STEAM_SERVICE_CLOSED', 'Steam 服务已关闭')
  }

  private now(): number { return (this.options.now ?? Date.now)() }
  private keepAliveMs(): number { return this.options.keepAliveMs ?? KEEP_ALIVE_MS }
  private retryDelay(failures: number, network = false): number {
    const delays = this.options.retryDelaysMs?.length ? this.options.retryDelaysMs : network ? NETWORK_RETRY_DELAYS_MS : RETRY_DELAYS_MS
    return delays[Math.min(failures, delays.length - 1)]!
  }

  private diagnostic(phase: 'restore' | 'refresh' | 'recover', outcome: 'success' | 'transient' | 'expired', reason: string): void {
    this.options.onDiagnostic?.({ phase, outcome, reason })
  }

  private loginFailure(session: LoginSession, error: unknown): void {
    const failure = loginDiagnosticFailure(error)
    const stage = failure.reason === 'timeout' ? 'timeout' : failure.reason === 'cancelled' ? 'cancelled' : 'failed'
    this.loginDiagnostic(session, stage, stage === 'cancelled' ? 'cancelled' : 'failed', failure)
  }

  private loginDiagnostic(
    session: LoginSession,
    stage: LoginDiagnosticEvent['stage'],
    outcome: LoginDiagnosticEvent['outcome'],
    detail: Partial<Pick<LoginDiagnosticEvent, 'endpoint' | 'reason' | 'networkCode' | 'httpStatus' | 'eresult' | 'elapsedMs' | 'transport'>> = {}
  ): void {
    const context = this.loginDiagnostics.get(session)
    if (!context || context.terminal) return
    if (['completed', 'failed', 'cancelled', 'timeout'].includes(stage)) context.terminal = true
    try {
      this.options.onLoginDiagnostic?.({ attempt: context.attempt, mode: context.mode, stage, outcome,
        elapsedMs: loginDiagnosticElapsed(context.startedAt, this.now()),
        ...(context.transport ? { transport: context.transport } : {}), ...detail })
    } catch { /* Diagnostics must not affect Steam authentication. */ }
  }

  private requireActiveCommunity(accountId: string): SteamCommunityClient {
    if (this.store.getActiveAccountId() !== accountId) {
      throw new DomainError('WRONG_ACCOUNT', '请先切换到这个 Steam 账号')
    }
    if (!this.runtime || this.runtime.accountId !== accountId) {
      throw new DomainError('NOT_AUTHENTICATED', '当前 Steam 账号尚未登录')
    }
    return this.runtime.community
  }

  private async tryGetProfile(
    community: SteamCommunityClient,
    steamId: string,
    rejectExpired = false,
    loginSession?: LoginSession
  ): Promise<ProfileSummary | null> {
    if (loginSession) this.loginDiagnostic(loginSession, 'profile', 'started')
    try {
      const profile = await community.getProfileSummary(steamId)
      if (loginSession) this.loginDiagnostic(loginSession, 'profile', 'success')
      return profile
    } catch (error) {
      if (loginSession) this.loginDiagnostic(loginSession, 'profile', 'failed', loginDiagnosticFailure(error))
      if (rejectExpired && error instanceof DomainError && error.code === 'SESSION_EXPIRED') throw error
      return null
    }
  }

  private setStatus(
    accountId: string,
    state: SessionState,
    message: string | null,
    notify = true,
    retry?: { at: string; attempt: number }
  ): void {
    this.statuses.set(accountId, { state, message, ...(retry ? { retryAt: retry.at, retryAttempt: retry.attempt } : {}) })
    if (notify) this.emit({ type: 'snapshotChanged' })
  }

  private async refreshStaleAccountData(accountId: string, force = false): Promise<void> {
    const runtime = this.runtime
    if (!runtime || !this.isCurrentRuntime(runtime) || !this.isAuthenticated(accountId)) return
    const account = this.store.getAccount(accountId)
    if (!account) return
    const staleBefore = Date.now() - 6 * 60 * 60 * 1000
    const friendsStale =
      force || !account.lastFriendSyncAt || Date.parse(account.lastFriendSyncAt) < staleBefore
    const emoticonsStale =
      force || !account.lastEmoticonSyncAt || Date.parse(account.lastEmoticonSyncAt) < staleBefore
    if (friendsStale) {
      try {
        await this.syncFriends(accountId)
      } catch (error) {
        if (!this.isCurrentRuntime(runtime)) return
        this.emit({ type: 'notice', level: 'warning', message: `好友同步失败：${publicErrorMessage(error)}` })
      }
    }
    if (!this.isCurrentRuntime(runtime)) return
    if (emoticonsStale && this.isAuthenticated(accountId)) {
      try {
        await this.syncEmoticons(accountId)
      } catch (error) {
        if (!this.isCurrentRuntime(runtime)) return
        this.emit({ type: 'notice', level: 'warning', message: `表情同步失败：${publicErrorMessage(error)}` })
      }
    }
  }
}

type LoginRequestDiagnostic = Pick<LoginDiagnosticEvent, 'outcome' | 'endpoint' | 'reason' | 'networkCode' | 'httpStatus' | 'eresult' | 'elapsedMs'>

export class BoundedLoginAgent extends Agent {
  private closed = false
  constructor(
    private readonly requestTimeoutMs: number,
    private readonly onDiagnostic?: (event: LoginRequestDiagnostic) => void,
    private readonly now: () => number = Date.now
  ) {
    super({ keepAlive: true })
  }

  addRequest(request: ClientRequest, options: RequestOptions): void {
    const startedAt = this.now()
    const endpoint = loginDiagnosticEndpoint(options)
    let settled = false
    const record = (outcome: LoginDiagnosticEvent['outcome'], detail: Partial<LoginRequestDiagnostic> = {}): void => {
      if (settled) return
      if (outcome !== 'started' && outcome !== 'response') settled = true
      try { this.onDiagnostic?.({ outcome, endpoint, elapsedMs: loginDiagnosticElapsed(startedAt, this.now()), ...detail }) }
      catch { /* Request observation must not change transport behavior. */ }
    }
    if (this.closed) {
      record('cancelled', { reason: 'cancelled' })
      queueMicrotask(() => request.destroy(new Error('Steam login request cancelled')))
      return
    }
    record('started')
    const timer = setTimeout(() => {
      record('failed', { reason: 'timeout' })
      request.destroy(new Error('Steam login network request timed out'))
    }, this.requestTimeoutMs)
    timer.unref?.()
    request.once('close', () => {
      clearTimeout(timer)
      if (this.closed) record('cancelled', { reason: 'cancelled' })
    })
    request.once('response', response => {
      const status = response.statusCode
      const httpStatus = typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined
      record('response', { ...(httpStatus !== undefined ? { httpStatus } : {}),
        ...(httpStatus === 429 ? { reason: 'rate-limited' } : httpStatus === 403 ? { reason: 'access-denied' } : {}) })
    })
    request.once('error', error => record('failed', loginDiagnosticFailure(error)))
    const parent = Agent.prototype as Agent & { addRequest(request: ClientRequest, options: RequestOptions): void }
    try {
      parent.addRequest.call(this, request, options)
    } catch (error) {
      clearTimeout(timer)
      record('failed', loginDiagnosticFailure(error))
      throw error
    }
  }

  override destroy(): void {
    this.closed = true
    super.destroy()
  }
}

class SessionRecoveryScope {
  readonly signal: AbortSignal
  private readonly timer: ReturnType<typeof setTimeout>
  private readonly deadline: number

  constructor(owner: AbortSignal, timeoutMs: number, private readonly now: () => number) {
    const timeout = new AbortController()
    this.signal = AbortSignal.any([owner, timeout.signal])
    this.deadline = now() + timeoutMs
    this.timer = setTimeout(() => timeout.abort(new DomainError('LOGIN_ATTEMPT_TIMEOUT', 'Steam 网页会话建立或核验超时，请稍后重试', true)), timeoutMs)
    this.timer.unref?.()
  }

  remainingMs(): number { return Math.max(0, this.deadline - this.now()) }

  run<T>(action: () => Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      let settled = false
      const finish = (callback: () => void): void => {
        if (settled) return
        settled = true
        this.signal.removeEventListener('abort', abort)
        callback()
      }
      const abort = (): void => finish(() => reject(this.signal.reason))
      this.signal.addEventListener('abort', abort, { once: true })
      if (this.signal.aborted) { abort(); return }
      try {
        // Attach both handlers even when an adapter ignores abort, so a late result cannot revive a session.
        void action().then(value => finish(() => resolve(value)), error => finish(() => reject(error)))
      } catch (error) { finish(() => reject(error)) }
    })
  }

  async wait(delayMs: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await this.run(() => new Promise<void>(resolve => {
        timer = setTimeout(resolve, delayMs)
        timer.unref?.()
      }))
    } finally { if (timer) clearTimeout(timer) }
  }

  finish(): void { clearTimeout(this.timer) }
}

function isDefinitiveAuthenticationError(error: unknown): boolean {
  if (error instanceof DomainError) return false
  if (isCommunityTransferError(error)) return false
  if (!error || typeof error !== 'object' || !('eresult' in error)) return false
  // AccessDenied alone may be a temporary endpoint denial, not a revoked refresh token.
  return [5, 21, 26, 27, 121, 126].includes(Number(error.eresult))
}

function sessionRetryAfterMs(error: unknown): number | undefined {
  if (!error || typeof error !== 'object' || !('retryAfterMs' in error)) return undefined
  return typeof error.retryAfterMs === 'number' && error.retryAfterMs >= 0 ? error.retryAfterMs : undefined
}

function canRetrySessionVerification(error: unknown): boolean {
  const failure = loginDiagnosticFailure(error)
  if (failure.eresult !== undefined) return false
  if (failure.httpStatus !== undefined) return [502, 503, 504].includes(failure.httpStatus)
  if (error instanceof DomainError) return error.code === 'SESSION_CHECK_FAILED'
  if (error && typeof error === 'object' && 'code' in error && error.code === 'EPROTO') return false
  return ['network', 'dns', 'timeout'].includes(failure.reason ?? '')
}

function isLoginEndpointRestricted(error: unknown): boolean {
  const failure = loginDiagnosticFailure(error)
  return failure.reason === 'rate-limited' || failure.reason === 'access-denied'
}

function loginFailureReason(error: unknown): string {
  if (isLoginEndpointRestricted(error)) return error instanceof DomainError ? safeDiagnosticReason(error.code) : 'network_or_service'
  const message = error instanceof Error ? error.message : ''
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
  if (error instanceof DomainError && error.code === 'LOGIN_ATTEMPT_TIMEOUT' || /timeout|timed out/i.test(message) || code === 'ETIMEDOUT') return 'timeout'
  if (/ECONN|ENET|EHOST|ENOTFOUND|EAI_AGAIN|EPIPE|CERT|TLS|SSL/i.test(code) ||
    /network|fetch failed|socket|connection|\bTLS\b|\bSSL\b|certificate/i.test(message)) return 'network'
  return error instanceof DomainError ? safeDiagnosticReason(error.code) : 'network_or_service'
}

function safeDiagnosticReason(code: string): string {
  return ['RATE_LIMITED', 'COMMUNITY_ACCESS_DENIED', 'SESSION_CHECK_FAILED', 'SESSION_CHANGED'].includes(code)
    ? code.toLowerCase() : 'network_or_service'
}

function mapGuardTypes(types: EAuthSessionGuardType[]): GuardType[] {
  return [...new Set(types.map(mapGuardType))]
}

function mapGuardType(type: EAuthSessionGuardType): GuardType {
  switch (type) {
    case EAuthSessionGuardType.EmailCode:
      return 'emailCode'
    case EAuthSessionGuardType.DeviceCode:
      return 'deviceCode'
    case EAuthSessionGuardType.DeviceConfirmation:
      return 'deviceConfirmation'
    case EAuthSessionGuardType.EmailConfirmation:
      return 'emailConfirmation'
    default:
      return 'unknown'
  }
}

export function publicErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return raw
    .replace(/eyJ[A-Za-z0-9._-]+/g, '[token]')
    .replace(/steamLoginSecure=[^\s;]+/gi, 'steamLoginSecure=[redacted]')
    .slice(0, 300)
}
