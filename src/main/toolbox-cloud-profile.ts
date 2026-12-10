import { DomainError } from '../shared/domain'
import type { ListSyncDocument } from '../shared/list-sync-document'
import type { CloudProfileAction, CloudProfileResource, CloudProfileResult, CloudProfileStatus, CloudSettings } from '../shared/toolbox-cloud-profile'
import { mergeForUpload } from './list-sync'
import type { SqliteStore } from './store'
import type { ToolboxCloudClient } from './toolbox-cloud-client'
import { applyLocalListEdits, planCloudListPull, type LocalLists } from './toolbox-cloud-list-edits'

interface Dependencies {
  client: Pick<ToolboxCloudClient, 'assertSession' | 'readSettings' | 'writeSettings' | 'readLists' | 'writeLists'>
  store: Pick<SqliteStore, 'exportSyncLists' | 'mergeSyncLists' | 'applyCloudListPull' | 'getGroups' | 'readCloudSettings' | 'applyCloudSettings'>
  requireOwner(accountId: string): string
  assertReady?(): void
  afterSettingsApplied?(): void
  onStatusChanged?(): void
}

type Document = CloudSettings | ListSyncDocument
type Local = CloudSettings | LocalLists
type Remote = { document: Document; etag: string }
interface Scope {
  session: string
  resource: CloudProfileResource
  account: string | null
  owner: string | null
  preview?: { revision: string | null; local: string }
  linked?: { remote: Remote; local: Local }
  auto: boolean
  busy: boolean
  dirty: boolean
  reconcile: boolean
  protectedBlocks: Set<string>
  error: string | null
}

function changed(): DomainError {
  return new DomainError('CLOUD_PROFILE_CHANGED', '本机或服务器资料已改变，请重新检查')
}

function summary(document: Document | undefined, revision: string | null): CloudProfileResult {
  if (!document) return { revision }
  if ('theme' in document) return { revision, settings: document }
  return { revision, blacklist: document.blacklist.length, groups: document.groups.length,
    members: document.groups.reduce((sum, group) => sum + group.members.length, 0) }
}

export class ToolboxCloudProfile {
  private readonly scopes = new Map<CloudProfileResource, Scope>()

  constructor(private readonly deps: Dependencies) {}

  reset(): void { this.scopes.clear() }
  resetLists(): void { this.scopes.delete('lists') }

  private scope(session: string, resource: CloudProfileResource, account: string | null): Scope {
    this.deps.assertReady?.()
    this.deps.client.assertSession(session)
    if (resource !== 'settings' && resource !== 'lists') throw changed()
    if (resource === 'settings') account = null
    if (resource === 'lists' && typeof account !== 'string') throw new DomainError('ACCOUNT_NOT_ACTIVE', '请先选择 Steam 账号')
    const owner = resource === 'lists' ? this.deps.requireOwner(account!) : null
    const existing = this.scopes.get(resource)
    if (existing?.session === session && existing.account === account && existing.owner === owner) return existing
    const next: Scope = { session, resource, account, owner, busy: false, auto: false, dirty: false, reconcile: false,
      protectedBlocks: new Set(), error: null }
    this.scopes.set(resource, next)
    return next
  }

  private current(scope: Scope): void {
    this.deps.assertReady?.()
    this.deps.client.assertSession(scope.session)
    if (this.scopes.get(scope.resource) !== scope || (scope.account && this.deps.requireOwner(scope.account) !== scope.owner)) throw changed()
  }

  private local(scope: Scope): Local {
    if (scope.resource === 'settings') return this.deps.store.readCloudSettings()
    const account = scope.account!
    const lists = this.deps.store.exportSyncLists(account)
    if (lists.ownerSteamId !== scope.owner) throw changed()
    return { lists, namesById: Object.fromEntries(this.deps.store.getGroups(account).map(group => [group.id, group.name])) }
  }

  private read(scope: Scope): Promise<Remote | null> {
    return scope.resource === 'settings' ? this.deps.client.readSettings(scope.session) : this.deps.client.readLists(scope.session, scope.owner!)
  }

  private write(scope: Scope, document: Document, revision: string | null): Promise<string> {
    return 'theme' in document
      ? this.deps.client.writeSettings(scope.session, document, revision)
      : this.deps.client.writeLists(scope.session, document, revision)
  }

  status(session: string, resource: CloudProfileResource, account: string | null): CloudProfileStatus {
    const scope = this.scope(session, resource, account)
    return { linked: Boolean(scope.linked) && !scope.reconcile, auto: scope.auto, saving: scope.busy, error: scope.error }
  }

  async run(session: string, resource: CloudProfileResource, action: CloudProfileAction, account: string | null, revision?: string | null): Promise<CloudProfileResult> {
    const scope = this.scope(session, resource, account)
    if (scope.busy) throw new DomainError('CLOUD_PROFILE_BUSY', '资料同步正在进行')
    if (action !== 'inspect' && action !== 'download' && action !== 'upload') throw changed()
    const confirmed = scope.preview
    if (action !== 'inspect' && (!confirmed || revision !== confirmed.revision))
      throw new DomainError('CLOUD_PROFILE_PREVIEW', '请先检查此账号的服务器资料')
    scope.preview = undefined
    scope.busy = true
    scope.error = null
    try {
      const remote = await this.read(scope)
      this.current(scope)
      const etag = remote?.etag ?? null
      const local = this.local(scope)
      const last = scope.linked
      const plan = remote && 'ownerSteamId' in remote.document && 'lists' in local && last && 'lists' in last.local && 'ownerSteamId' in last.remote.document
        ? planCloudListPull(last.remote.document, remote.document, last.local, local, scope.protectedBlocks) : undefined
      const removals = plan ? { removedBlacklist: plan.unblock.length, removedGroups: plan.removeGroups.length, removedMembers: plan.removeMembers.length } : {}
      if (action === 'inspect') {
        scope.preview = { revision: etag, local: JSON.stringify(local) }
        return { ...summary(remote?.document, etag), ...removals }
      }
      if (etag !== revision || JSON.stringify(local) !== confirmed!.local) throw changed()
      scope.auto = false
      if (action === 'download') {
        if (!remote) throw changed()
        let result = summary(remote.document, etag)
        if ('theme' in remote.document) {
          this.deps.store.applyCloudSettings(remote.document)
          this.deps.afterSettingsApplied?.()
        } else {
          const additions = plan ? this.deps.store.applyCloudListPull(account!, plan) : this.deps.store.mergeSyncLists(account!, remote.document)
          result = { revision: etag, blacklist: additions.addedBlacklist, groups: additions.addedGroups,
            members: additions.addedMemberships, skipped: additions.missingFriends, ...removals }
        }
        scope.linked = { remote, local: this.local(scope) }
        scope.reconcile = false
        return result
      }
      let document: Document
      if ('lists' in local) {
        const serverLists = remote && 'ownerSteamId' in remote.document ? remote.document : undefined
        if (last && last.remote.etag !== etag)
          throw new DomainError('CLOUD_PROFILE_PULL_FIRST', '服务器有新的分类编辑，请先下载核对，再上传本机资料')
        const edits = serverLists && last && 'lists' in last.local && 'ownerSteamId' in last.remote.document
          ? applyLocalListEdits(serverLists, last.local, local) : serverLists
        // Explicit upload includes all local entries. Auto-save below sends only edits made after linking.
        document = mergeForUpload(edits, local.lists)
      } else document = local
      const saved = await this.write(scope, document, etag)
      this.current(scope)
      scope.linked = { remote: { document, etag: saved }, local }
      scope.reconcile = false
      return summary(document, saved)
    } catch (error) {
      this.pause(scope, error)
      throw error
    } finally {
      scope.busy = false
      if (scope.dirty && scope.auto) this.changed(scope.resource, scope.account)
      this.deps.onStatusChanged?.()
    }
  }

  setAuto(session: string, resource: CloudProfileResource, account: string | null, enabled: boolean, expectedRevision?: string | null): CloudProfileStatus {
    const scope = this.scope(session, resource, account)
    if (typeof enabled !== 'boolean') throw changed()
    if (enabled && expectedRevision !== undefined && expectedRevision !== scope.linked?.remote.etag) throw changed()
    if (enabled && (!scope.linked || scope.reconcile || scope.busy || JSON.stringify(scope.linked.local) !== JSON.stringify(this.local(scope)))) {
      throw new DomainError('CLOUD_PROFILE_UNLINKED', '请先将当前本机和服务器资料同步一次')
    }
    scope.auto = enabled
    scope.dirty = false
    this.deps.onStatusChanged?.()
    return this.status(session, resource, account)
  }

  changed(resource: CloudProfileResource, account: string | null = null, newlyBlockedIds?: readonly string[]): void {
    const scope = this.scopes.get(resource)
    if (!scope || scope.account !== account) return
    scope.preview = undefined
    if (scope.linked && resource === 'lists' && newlyBlockedIds)
      for (const id of newlyBlockedIds) scope.protectedBlocks.add(id)
    if (!scope.auto) return
    scope.dirty = true
    // The first write takes the lock immediately; subsequent edits are coalesced while it runs.
    if (!scope.busy) void this.saveChanges(scope)
  }

  private pause(scope: Scope, error: unknown): void {
    scope.auto = false
    scope.dirty = false
    // Keep the last confirmed pair so a recheck after an ETag conflict can show the actual remote delta.
    scope.reconcile = true
    scope.preview = undefined
    scope.error = error instanceof DomainError ? error.code : 'CLOUD_PROFILE_FAILED'
  }

  private async saveChanges(scope: Scope): Promise<void> {
    scope.busy = true
    this.deps.onStatusChanged?.()
    try {
      while (scope.auto && scope.dirty && scope.linked) {
        this.current(scope)
        scope.dirty = false
        scope.preview = undefined
        const local = this.local(scope)
        const previous = scope.linked
        let document: Document
        if ('lists' in local) {
          if (!('lists' in previous.local) || !('ownerSteamId' in previous.remote.document)) throw changed()
          document = applyLocalListEdits(previous.remote.document, previous.local, local)
        } else document = local
        let etag = previous.remote.etag
        if (JSON.stringify(document) !== JSON.stringify(previous.remote.document)) {
          etag = await this.write(scope, document, etag)
          this.current(scope)
        }
        scope.linked = { remote: { document, etag }, local }
      }
    } catch (error) {
      this.pause(scope, error)
    } finally {
      scope.busy = false
      this.deps.onStatusChanged?.()
    }
  }
}
