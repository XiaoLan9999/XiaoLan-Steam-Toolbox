import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it } from 'vitest'
import { MAX_GROUPS } from '../services/list-sync/schema'
import { readReviewSyncLists } from '../src/main/list-sync-store'
import { SqliteStore, type SecretCipher } from '../src/main/store'
import type { ListSyncDocument } from '../src/shared/list-sync-document'

const owner = '76561198000000001'
const other = '76561198000000002'
const alice = '76561198000000101'
const bob = '76561198000000102'
const missing = '76561198000000103'
const alternate = 'XiaoLan Steam Toolbox ASF Review'
const filename = 'steam-friend-commenter.sqlite3'
const cipher: SecretCipher = {
  isAvailable: () => true, backend: () => 'fixture', encrypt: () => Buffer.from('fixture secret'),
  decrypt: () => { throw Error('List operations must not use the secret cipher') }
}
const stores = new Set<SqliteStore>()
const roots: string[] = []
afterEach(() => {
  for (const store of stores) store.close()
  stores.clear()
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function root() {
  const dir = mkdtempSync(join(tmpdir(), 'list-sync-fixture-'))
  roots.push(dir)
  return dir
}
function create(path: string) {
  const store = new SqliteStore(path, cipher)
  stores.add(store)
  return store
}
function seed(store: SqliteStore, accountId: string, steamId: string, friends: string[]) {
  const now = new Date().toISOString()
  store.upsertAccount({ id: accountId, steamId, displayName: 'Private persona', avatarUrl: '',
    accountName: 'Private login name', lastFriendSyncAt: null, lastLoginAt: null, lastEmoticonSyncAt: null,
    createdAt: now }, 'fixture-token')
  store.replaceFriends(accountId, friends.map(id => ({
    accountId, steamId: id, displayName: 'Private friend name', profileUrl: '', avatarUrl: '',
    onlineState: 'offline' as const, syncedAt: now
  })))
}
function empty(ownerSteamId = owner): ListSyncDocument {
  return { version: 1, ownerSteamId, blacklist: [], groups: [] }
}

it('exports explicit account-scoped lists by SteamID without account metadata, probes or credentials', () => {
  const store = create(':memory:')
  seed(store, 'local-a', owner, [alice, bob])
  seed(store, 'local-b', other, [alice])
  store.recordFriendCommentAvailability('local-a', alice, { status: 'allowed', reason: 'Fixture probe' })
  store.setBlacklist('local-a', [bob], true)
  store.setBlacklist('local-b', [alice], true)
  const g = store.createGroup('local-a', '白名单', '#aBc001')
  store.setFriendGroups('local-a', [alice], [g.id])
  store.createGroup('local-b', 'Another account', '#123456')
  expect(store.exportSyncLists('local-a')).toEqual({ version: 1, ownerSteamId: owner, blacklist: [bob],
    groups: [{ name: '白名单', color: '#aBc001', members: [alice] }] })
})

it('previews, merges and retries without replacing local restrictions, groups, or unknown friends', () => {
  const store = create(':memory:')
  seed(store, 'local-a', owner, [alice, bob])
  seed(store, 'local-b', other, [alice])
  const g = store.createGroup('local-a', 'Local', '#123456')
  store.setFriendGroups('local-a', [alice], [g.id])
  store.setBlacklist('local-a', [alice], true)
  store.recordFriendCommentAvailability('local-a', bob, { status: 'blocked', reason: 'Restricted' })
  const doc: ListSyncDocument = { ...empty(), blacklist: [bob, missing], groups: [
    { name: 'LOCAL', color: '#000000', members: [bob, missing] },
    { name: 'New', color: '#aabbcc', members: [alice] }] }
  const before = store.exportSyncLists('local-a')
  const counts = { addedBlacklist: 1, addedGroups: 1, addedMemberships: 2, missingFriends: 1 }
  expect(store.mergeSyncLists('local-a', doc, true)).toEqual(counts)
  expect(store.exportSyncLists('local-a')).toEqual(before)
  expect(store.mergeSyncLists('local-a', doc)).toEqual(counts)
  expect(store.exportSyncLists('local-a')).toMatchObject({ blacklist: [alice, bob], groups: [
    { name: 'Local', color: '#123456', members: [alice, bob] }, { name: 'New', members: [alice] }] })
  expect(store.getFriendPolicies('local-a').find(policy => policy.steamId === bob))
    .toMatchObject({ blacklisted: true, commentStatus: 'blocked' })
  expect(store.mergeSyncLists('local-a', doc)).toEqual({ addedBlacklist: 0, addedGroups: 0, addedMemberships: 0, missingFriends: 1 })
  expect(store.exportSyncLists('local-b')).toEqual(empty(other))
})

it('rejects invalid snapshots, account mismatches, and a merged result over the limit atomically', () => {
  const store = create(':memory:')
  seed(store, 'a', owner, [alice])
  expect(() => store.mergeSyncLists('a', { ...empty(), extra: 'not allowed' } as ListSyncDocument)).toThrow()
  expect(() => store.mergeSyncLists('a', empty(other))).toThrow(expect.objectContaining({ code: 'LIST_SYNC_OWNER_MISMATCH' }))
  store.createGroup('a', 'Existing', '#ffffff')
  const doc = { ...empty(), blacklist: [alice], groups: Array.from({ length: MAX_GROUPS }, (_, i) =>
    ({ name: 'Group ' + i, color: '#334455', members: [] })) }
  for (const preview of [true, false]) {
    expect(() => store.mergeSyncLists('a', doc, preview)).toThrow(expect.objectContaining({ code: 'LIST_SYNC_INVALID' }))
    expect(store.exportSyncLists('a')).toMatchObject({ blacklist: [], groups: [{ name: 'Existing' }] })
  }
})

it('reads only a closed, matched review profile without changing file bytes or creating sidecars', () => {
  const appData = root()
  expect(readReviewSyncLists(appData, owner)).toBeNull()
  expect(existsSync(join(appData, alternate))).toBe(false)
  const dir = join(appData, alternate)
  const file = join(dir, filename)
  const store = create(file)
  seed(store, 'review-owner-id', owner, [alice])
  store.setBlacklist('review-owner-id', [alice], true)
  expect(() => readReviewSyncLists(appData, owner)).toThrow(expect.objectContaining({ code: 'LIST_SYNC_REVIEW_BUSY' }))
  store.close()
  stores.delete(store)
  const fingerprint = () => createHash('sha256').update(readFileSync(file)).digest('hex')
  const hash = fingerprint()
  expect(readReviewSyncLists(appData, owner)).toEqual({ ...empty(), blacklist: [alice] })
  expect(readReviewSyncLists(appData, other)).toBeNull()
  expect(readdirSync(dir)).toEqual([filename])
  expect(fingerprint()).toBe(hash)
})

it('rejects redirected profile directories and disguised list tables', () => {
  const appData = root()
  const otherDir = root()
  symlinkSync(otherDir, join(appData, alternate), 'junction')
  expect(() => readReviewSyncLists(appData, owner)).toThrow(expect.objectContaining({ code: 'LIST_SYNC_REVIEW_INVALID' }))
  const second = root()
  const dir = join(second, alternate)
  mkdirSync(dir)
  const db = new DatabaseSync(join(dir, filename))
  db.exec('PRAGMA user_version=9; CREATE VIEW accounts AS SELECT 1 AS account_id;')
  db.close()
  expect(() => readReviewSyncLists(second, owner)).toThrow(expect.objectContaining({ code: 'LIST_SYNC_REVIEW_INVALID' }))
})
