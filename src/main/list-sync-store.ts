import { randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { listGroupKey, MAX_GROUPS, MAX_LIST_IDS } from '../../services/list-sync/schema'
import { DomainError } from '../shared/domain'
import { parseListSyncDocument, type ListSyncDocument, type ListSyncMergeResult } from '../shared/list-sync-document'

function ownerFor(db: DatabaseSync, accountId: string): string {
  const owner = db.prepare('SELECT steam_id FROM accounts WHERE account_id = ?').get(accountId)?.steam_id
  if (typeof owner !== 'string') throw new DomainError('ACCOUNT_NOT_FOUND', 'Select a toolbox account first.')
  return owner
}

// Project only user-managed lists. In particular, an observed comment_status of
// 'allowed' is not a user-created whitelist entry and must never become one.
export function exportAccountLists(db: DatabaseSync, accountId: string): ListSyncDocument {
  const ownerSteamId = ownerFor(db, accountId)
  const rows = db.prepare(
    'SELECT id, name, color FROM friend_groups WHERE account_id = ? ORDER BY name LIMIT ?'
  ).all(accountId, MAX_GROUPS + 1)
  const groups = new Map(rows.map(row =>
    [row.id, { name: row.name, color: row.color, members: [] as string[] }]))
  const blacklist = db.prepare(
    'SELECT steam_id FROM friend_policies WHERE account_id = ? AND blacklisted = 1 ORDER BY steam_id LIMIT ?'
  ).all(accountId, MAX_LIST_IDS + 1).map(row => row.steam_id)
  for (const row of db.prepare(
    'SELECT group_id, friend_steam_id FROM friend_group_members WHERE account_id = ? ORDER BY group_id, friend_steam_id LIMIT ?'
  ).iterate(accountId, Math.max(1, MAX_LIST_IDS + 1 - blacklist.length))) {
    const group = groups.get(row.group_id)
    if (!group || typeof row.friend_steam_id !== 'string') {
      throw new DomainError('LIST_SYNC_INVALID', 'The local lists are inconsistent or too large.')
    }
    group.members.push(row.friend_steam_id)
  }
  return parseListSyncDocument({ version: 1, ownerSteamId, blacklist, groups: [...groups.values()] })
}

/** Called in the store's transaction so every accepted change commits together. */
export function mergeAccountLists(db: DatabaseSync, accountId: string, input: unknown, preview: boolean): ListSyncMergeResult {
  const doc = parseListSyncDocument(input, ownerFor(db, accountId))
  const known = new Set(db.prepare('SELECT steam_id FROM friends WHERE account_id = ?').all(accountId).map(row => row.steam_id))
  const local = exportAccountLists(db, accountId)
  const blocked = new Set(local.blacklist)
  const missing = new Set<string>()
  const result: ListSyncMergeResult = { addedBlacklist: 0, addedGroups: 0, addedMemberships: 0, missingFriends: 0 }
  const groups = new Map(local.groups.map(group => [listGroupKey(group.name), group]))
  const addPolicy = db.prepare(`INSERT INTO friend_policies (account_id, steam_id, blacklisted) VALUES (?, ?, 1)
    ON CONFLICT (account_id, steam_id) DO UPDATE SET blacklisted = 1`)
  const getGroup = db.prepare('SELECT id FROM friend_groups WHERE account_id = ? AND name = ?')
  const addGroup = db.prepare('INSERT INTO friend_groups (account_id,id,name,color,created_at) VALUES (?,?,?,?,?)')
  const addMember = db.prepare('INSERT INTO friend_group_members (account_id,group_id,friend_steam_id) VALUES (?,?,?)')

  for (const id of doc.blacklist) {
    if (!known.has(id)) { missing.add(id); continue }
    if (blocked.has(id)) continue
    if (!preview) addPolicy.run(accountId, id)
    local.blacklist.push(id)
    result.addedBlacklist++
  }
  for (const group of doc.groups) {
    const key = listGroupKey(group.name)
    let existing = groups.get(key)
    let groupId = getGroup.get(accountId, group.name)?.id
    if (!existing) {
      existing = { name: group.name, color: group.color, members: [] }
      local.groups.push(existing)
      groupId = randomUUID()
      if (!preview) addGroup.run(accountId, groupId, group.name, group.color, new Date().toISOString())
      result.addedGroups++
    }
    const members = new Set(existing.members)
    for (const id of group.members) {
      if (!known.has(id)) { missing.add(id); continue }
      if (members.has(id)) continue
      if (!preview) addMember.run(accountId, groupId!, id)
      existing.members.push(id)
      result.addedMemberships++
    }
  }
  // Preview and apply enforce the same caps for the merged result. Any write
  // over the limit rolls back with the surrounding transaction.
  parseListSyncDocument(local)
  result.missingFriends = missing.size
  return result
}

function reviewInvalid(): DomainError {
  return new DomainError('LIST_SYNC_REVIEW_INVALID', 'The review list database could not be read safely.')
}

function closedReviewStat(file: string) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (lstatSync(file + suffix, { throwIfNoEntry: false })) {
      throw new DomainError('LIST_SYNC_REVIEW_BUSY', 'Fully exit the earlier review build, including its tray icon, and retry.')
    }
  }
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false })
  if (stat && (!stat.isFile() || stat.nlink !== 1n)) throw reviewInvalid()
  return stat
}

/** Read the fixed previous profile only on explicit request. No SQLite recovery,
 * session migration, writable source handle or WAL/SHM creation. */
export function readReviewSyncLists(appData: string, ownerSteamId: string): ListSyncDocument | null {
  const dir = join(appData, 'XiaoLan Steam Toolbox ASF Review')
  const file = join(dir, 'steam-friend-commenter.sqlite3')
  let db: DatabaseSync | undefined
  try {
    const parent = lstatSync(dir, { throwIfNoEntry: false })
    if (!parent) return null
    if (!parent.isDirectory() || parent.isSymbolicLink()) throw reviewInvalid()
    const before = closedReviewStat(file)
    if (!before) return null
    db = new DatabaseSync(pathToFileURL(file).href + '?mode=ro&immutable=1', { readOnly: true, allowExtension: false })
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN')
    if (db.prepare('PRAGMA user_version').get()?.user_version !== 9) throw reviewInvalid()
    const required = ['accounts', 'friend_groups', 'friend_group_members', 'friend_policies']
    const ordinary = new Set(db.prepare('PRAGMA table_list').all()
      .filter(row => row.schema === 'main' && row.type === 'table').map(row => row.name))
    if (required.some(name => !ordinary.has(name))) throw reviewInvalid()
    const accounts = db.prepare('SELECT account_id FROM accounts WHERE steam_id = ? LIMIT 2').all(ownerSteamId)
    if (accounts.length > 1) throw reviewInvalid()
    const id = accounts[0]?.account_id
    if (accounts.length && typeof id !== 'string') throw reviewInvalid()
    const doc = typeof id === 'string' ? exportAccountLists(db, id) : null
    if (doc && doc.ownerSteamId !== ownerSteamId) throw reviewInvalid()
    const after = closedReviewStat(file)
    if (!after || before.ino !== after.ino || before.size !== after.size || before.mtimeNs !== after.mtimeNs) throw reviewInvalid()
    return doc
  } catch (error) {
    if (error instanceof DomainError) throw error
    throw reviewInvalid()
  } finally { db?.close() }
}
