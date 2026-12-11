import { isListSteamId } from '../../services/list-sync/schema'
import { DomainError } from '../shared/domain'
import type { CloudSteamLinks } from '../shared/toolbox-cloud'
import type { SteamService } from './steam-service'
import type { ToolboxCloudClient } from './toolbox-cloud-client'

interface Dependencies {
  client: Pick<ToolboxCloudClient, 'assertSession' | 'steamLinks'>
  steam: Pick<SteamService, 'isAuthenticated' | 'refreshAccountStatus'>
  requireOwner(accountId: string): string
  assertReady(): void
  resetLists(steamId: string): void
}

function changed(): DomainError {
  return new DomainError('CLOUD_LINK_CHANGED', '账号或绑定状态已变化，请刷新后重试')
}

export class ToolboxSteamLinks {
  private pendingSession?: string
  private revision = 0

  constructor(private readonly deps: Dependencies) {}

  private ready(sessionId: string): void {
    this.deps.assertReady()
    this.deps.client.assertSession(sessionId)
    if (this.pendingSession === sessionId) throw new DomainError('CLOUD_LINK_BUSY', '正在更新绑定，请稍候')
  }

  async list(sessionId: string): Promise<CloudSteamLinks> {
    this.ready(sessionId)
    const revision = this.revision
    const result = await this.deps.client.steamLinks(sessionId)
    this.ready(sessionId)
    if (revision !== this.revision) throw changed()
    return result
  }

  async bind(sessionId: string, accountId: string): Promise<CloudSteamLinks> {
    this.ready(sessionId)
    if (typeof accountId !== 'string' || !accountId) throw changed()
    const owner = this.deps.requireOwner(accountId)
    if (!isListSteamId(owner)) throw changed()
    if (!this.deps.steam.isAuthenticated(accountId))
      throw new DomainError('CLOUD_LINK_LOGIN_REQUIRED', '请先在工具箱登录此 Steam 账号')
    this.pendingSession = sessionId
    this.revision++
    try {
      // Resolve the SteamID from the active toolbox session. Only that ID is sent to the account service.
      const view = await this.deps.steam.refreshAccountStatus(accountId)
      this.deps.assertReady()
      this.deps.client.assertSession(sessionId)
      if (this.deps.requireOwner(accountId) !== owner || view.id !== accountId || view.steamId !== owner) throw changed()
      if (!this.deps.steam.isAuthenticated(accountId) || view.sessionState !== 'authenticated' || view.statusCheckState !== 'verified')
        throw new DomainError('CLOUD_LINK_UNVERIFIED', '无法核验此 Steam 网页会话，请重新登录或稍后重试')
      return await this.deps.client.steamLinks(sessionId, { method: 'PUT', steamId: owner })
    } finally {
      if (this.pendingSession === sessionId) this.pendingSession = undefined
    }
  }

  async unbind(sessionId: string, steamId: string): Promise<CloudSteamLinks> {
    this.ready(sessionId)
    if (!isListSteamId(steamId)) throw changed()
    this.pendingSession = sessionId
    this.revision++
    try {
      // Pause local saves before sending: even a timeout can mean the server already removed the link.
      this.deps.resetLists(steamId)
      return await this.deps.client.steamLinks(sessionId, { method: 'DELETE', steamId })
    } finally {
      if (this.pendingSession === sessionId) this.pendingSession = undefined
    }
  }
}
