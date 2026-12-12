import { DomainError } from '../shared/domain'
import { listGroupKey, parseListSyncDocument, type ListSyncDocument } from '../shared/list-sync-document'

type Group = ListSyncDocument['groups'][number]

export interface LocalLists {
  lists: ListSyncDocument
  // Private SQLite IDs let a local rename retain members not cached on this device.
  namesById: Record<string, string>
}

function editMembers(remote: string[], before: string[], after: string[]): string[] {
  const previous = new Set(before)
  const current = new Set(after)
  const members = new Set(remote.filter(id => !previous.has(id) || current.has(id)))
  for (const id of current) if (!previous.has(id)) members.add(id)
  return [...members]
}

function byId(local: LocalLists): Map<string, Group> {
  const byName = new Map(local.lists.groups.map(group => [listGroupKey(group.name), group]))
  const result = new Map<string, Group>()
  for (const [id, name] of Object.entries(local.namesById)) {
    const group = byName.get(listGroupKey(name))
    if (!group) throw new DomainError('CLOUD_PROFILE_CHANGED', 'Local groups changed; check the lists again.')
    result.set(id, group)
  }
  return result
}

export function applyLocalListEdits(remote: ListSyncDocument, before: LocalLists, after: LocalLists): ListSyncDocument {
  const previous = byId(before)
  const current = byId(after)
  const previousByName = new Map([...previous].map(([id, group]) => [listGroupKey(group.name), { id, group }]))
  const groups = new Map<string, Group>()

  function keep(group: Group): void {
    const key = listGroupKey(group.name)
    // A new/renamed group can collide with a remote-only group after offline work.
    if (groups.has(key)) throw new DomainError('CLOUD_PROFILE_CHANGED', 'A server group already has this name; reconcile the lists again.')
    groups.set(key, group)
  }

  for (const group of remote.groups) {
    const match = previousByName.get(listGroupKey(group.name))
    if (!match) { keep(group); continue }
    const next = current.get(match.id)
    const members = editMembers(group.members, match.group.members, next?.members ?? [])
    if (!next) {
      if (members.length) keep({ ...group, members })
      continue
    }
    keep({ name: next.name === match.group.name ? group.name : next.name,
      color: next.color === match.group.color ? group.color : next.color, members })
  }
  // Pre-existing device-only groups may belong to an earlier toolbox user.
  for (const [id, group] of current) if (!previous.has(id)) keep(group)
  return parseListSyncDocument({ version: 1, ownerSteamId: remote.ownerSteamId,
    blacklist: editMembers(remote.blacklist, before.lists.blacklist, after.lists.blacklist),
    groups: [...groups.values()] }, after.lists.ownerSteamId)
}

export interface CloudListPull {
  additions: ListSyncDocument
  unblock: string[]
  removeGroups: string[]
  removeMembers: { groupId: string; steamId: string }[]
}

// The wire format uses group names. A remote rename appears as a removal and an
// addition. Keep any device-only members of the old group under its original name.
export function planCloudListPull(was: ListSyncDocument, next: ListSyncDocument, previous: LocalLists,
  current: LocalLists, protectedBlocks: ReadonlySet<string>): CloudListPull {
  const oldLocal = byId(previous)
  const local = byId(current)
  const oldIds = new Map([...oldLocal].map(([id, group]) => [listGroupKey(group.name), id]))
  const oldRemote = new Map(was.groups.map(group => [listGroupKey(group.name), group]))
  const newRemote = new Map(next.groups.map(group => [listGroupKey(group.name), group]))
  const wasBlocked = new Set(was.blacklist)
  const serverBlocked = new Set(next.blacklist)
  const linkedBlocks = new Set(previous.lists.blacklist)
  const localBlocks = new Set(current.lists.blacklist)
  const plan: CloudListPull = {
    additions: { version: 1, ownerSteamId: next.ownerSteamId, groups: [],
      blacklist: next.blacklist.filter(id => !wasBlocked.has(id) || !linkedBlocks.has(id) || localBlocks.has(id)) },
    unblock: was.blacklist.filter(id => !serverBlocked.has(id) && linkedBlocks.has(id) && localBlocks.has(id) && !protectedBlocks.has(id)),
    removeGroups: [], removeMembers: []
  }
  for (const group of was.groups) {
    const key = listGroupKey(group.name)
    const id = oldIds.get(key)
    const prior = id && oldLocal.get(id)
    const live = id && local.get(id)
    if (!id || !prior || !live || prior.name !== live.name) continue
    const serverMembers = new Set(newRemote.get(key)?.members)
    const oldServerMembers = new Set(group.members)
    const linkedMembers = new Set(prior.members)
    const removed = live.members.filter(member => oldServerMembers.has(member) && linkedMembers.has(member) && !serverMembers.has(member))
    for (const steamId of removed) plan.removeMembers.push({ groupId: id, steamId })
    if (!newRemote.has(key) && removed.length === live.members.length && prior.color === live.color) plan.removeGroups.push(id)
  }
  for (const group of next.groups) {
    const key = listGroupKey(group.name)
    const previousRemote = oldRemote.get(key)
    const id = oldIds.get(key)
    if (!previousRemote || !id) { plan.additions.groups.push(group); continue }
    const live = local.get(id)
    if (!live) continue  // The user deliberately removed their linked local group.
    const oldServerMembers = new Set(previousRemote.members)
    const beforeMembers = new Set(oldLocal.get(id)!.members)
    const nowMembers = new Set(live.members)
    plan.additions.groups.push({ ...group, name: live.name,
      members: group.members.filter(member => !oldServerMembers.has(member) || !beforeMembers.has(member) || nowMembers.has(member)) })
  }
  return plan
}
