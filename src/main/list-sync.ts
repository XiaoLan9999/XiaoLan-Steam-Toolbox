import { createHash } from 'node:crypto'
import { DomainError } from '../shared/domain'
import type { ListSyncSummary, ListSyncTarget } from '../shared/list-sync'
import { listGroupKey, parseListSyncDocument, type ListSyncDocument, type ListSyncMergeResult } from '../shared/list-sync-document'
import { readRemoteLists, writeRemoteLists } from './services/list-sync-client'

function summary(document: ListSyncDocument | null, revision: string | null): ListSyncSummary {
  return { revision, blacklist: document?.blacklist.length ?? 0, groups: document?.groups.length ?? 0,
    members: document?.groups.reduce((total, group) => total + group.members.length, 0) ?? 0 }
}

function applied(result: ListSyncMergeResult, revision: string): ListSyncSummary {
  return { revision, blacklist: result.addedBlacklist, groups: result.addedGroups, members: result.addedMemberships, skipped: result.missingFriends }
}

export function mergeForUpload(remote: ListSyncDocument | undefined, local: ListSyncDocument): ListSyncDocument {
  if (!remote) return local
  const groups = new Map(remote.groups.map(group => [listGroupKey(group.name), { ...group, members: new Set(group.members) }]))
  for (const group of local.groups) {
    const existing = groups.get(listGroupKey(group.name))
    if (existing) for (const id of group.members) existing.members.add(id)
    else groups.set(listGroupKey(group.name), { ...group, members: new Set(group.members) })
  }
  return parseListSyncDocument({ version: 1, ownerSteamId: local.ownerSteamId,
    blacklist: [...new Set([...remote.blacklist, ...local.blacklist])],
    groups: [...groups.values()].map(group => ({ ...group, members: [...group.members] }))
  }, local.ownerSteamId)
}

interface ListSyncDependencies {
  requireOwner(accountId: string): string
  exportLists(accountId: string): ListSyncDocument
  mergeLists(accountId: string, document: ListSyncDocument): ListSyncMergeResult
  readReview(owner: string): ListSyncDocument | null | Promise<ListSyncDocument | null>
  readRemote?: typeof readRemoteLists
  writeRemote?: typeof writeRemoteLists
}

export class ListSync {
  constructor(private readonly deps: ListSyncDependencies) {}

  async remote(action: 'inspect' | 'download' | 'upload', target: ListSyncTarget, revision?: string | null): Promise<ListSyncSummary> {
    const accountId = target?.accountId
    const owner = this.deps.requireOwner(accountId)
    const remote = await (this.deps.readRemote ?? readRemoteLists)(target, owner)
    // Account switches, DB import and shutdown can start while the network request is pending.
    if (this.deps.requireOwner(accountId) !== owner)
      throw new DomainError('ACCOUNT_NOT_ACTIVE', '当前账号已改变，请重新查看名单')
    const etag = remote?.etag ?? null
    if (action === 'inspect') return summary(remote?.document ?? null, etag)
    if (etag !== revision || (action === 'download' && !remote))
      throw new DomainError('LIST_SYNC_CHANGED', '服务器名单已改变，请重新查看后再同步')
    if (action === 'download' && remote) return applied(this.deps.mergeLists(accountId, remote.document), remote.etag)
    const document = mergeForUpload(remote?.document, this.deps.exportLists(accountId))
    const updated = await (this.deps.writeRemote ?? writeRemoteLists)(target, document, etag)
    return summary(document, updated)
  }

  async review(accountId: string, expected?: string): Promise<ListSyncSummary> {
    const owner = this.deps.requireOwner(accountId)
    const document = await this.deps.readReview(owner)
    if (this.deps.requireOwner(accountId) !== owner)
      throw new DomainError('ACCOUNT_NOT_ACTIVE', '当前账号已改变，请重新查看名单')
    const revision = document ? createHash('sha256').update(JSON.stringify(document)).digest('hex') : null
    if (expected === undefined) return summary(document, revision)
    if (!document || !revision || revision !== expected)
      throw new DomainError('LIST_SYNC_REVIEW_CHANGED', '审阅版名单已改变，请重新查看后再导入')
    return applied(this.deps.mergeLists(accountId, document), revision)
  }
}
