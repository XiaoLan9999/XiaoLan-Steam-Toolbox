import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { parseCloudSettings } from '../services/list-sync/schema'
import { DomainError } from '../src/shared/domain'
import type { CloudSettings } from '../src/shared/toolbox-cloud-profile'
import type { ListSyncDocument } from '../src/shared/list-sync-document'
import { SqliteStore } from '../src/main/store'
import { ToolboxCloudProfile } from '../src/main/toolbox-cloud-profile'
import { ToolboxCloudClient } from '../src/main/toolbox-cloud-client'

const owner = '76561198000000001'
const one = '76561198000000002'
const two = '76561198000000003'
const three = '76561198000000004'
const unknown = '76561198000000005'
const account = 'local-steam-account'
const settings: CloudSettings = { version: 1, theme: 'dark', language: 'en', energySavingEnabled: false, windowCloseMode: 'quit' }
function group(name: string, members: string[]) { return { name, color: '#123456', members } }
function list(blacklist: string[], groups: ListSyncDocument['groups']): ListSyncDocument {
  return { version: 1, ownerSteamId: owner, blacklist, groups }
}
function gate() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { resolve, promise }
}

const stores: SqliteStore[] = []
afterEach(() => { for (const store of stores.splice(0)) store.close() })

function fixture() {
  const store = new SqliteStore(':memory:', { isAvailable: () => false, backend: () => 'fixture',
    encrypt() { throw new Error('unexpected credential access') }, decrypt() { throw new Error('unexpected credential access') } })
  stores.push(store)
  store.upsertAccount({ id: account, steamId: owner, accountName: 'test', displayName: 'test', avatarUrl: '',
    lastLoginAt: null, createdAt: '2026-01-01', lastFriendSyncAt: null, lastEmoticonSyncAt: null })
  store.replaceFriends(account, [one, two, three].map(id => ({ accountId: account, steamId: id, displayName: 'test',
    profileUrl: '', avatarUrl: '', onlineState: 'offline' as const, syncedAt: '2026-01-01' })))
  let session = 'user-a', active = account, sequence = 0
  const cloud = new Map<string, { etag: string; document: CloudSettings | ListSyncDocument }>()
  function persist(key: string, document: CloudSettings | ListSyncDocument, expected?: string | null) {
    if (expected !== undefined && (cloud.get(key)?.etag ?? null) !== expected) throw new DomainError('listSync.error.conflict', 'conflict')
    const etag = String(++sequence)
    cloud.set(key, { document: structuredClone(document), etag })
    return etag
  }
  const settingsKey = (id: string) => id + '/settings'
  const listsKey = (id: string) => id + '/' + owner
  const client = {
    assertSession(id: string) { if (id !== session) throw new DomainError('cloud.error.sessionChanged', 'session changed') },
    readSettings: vi.fn(async (id: string) => {
      const row = cloud.get(settingsKey(id)); return row ? { etag: row.etag, document: parseCloudSettings(row.document) } : null
    }),
    readLists: vi.fn(async (id: string) => {
      const row = cloud.get(listsKey(id)); return row ? { etag: row.etag, document: structuredClone(row.document) as ListSyncDocument } : null
    }),
    writeSettings: vi.fn(async (id: string, value: CloudSettings, etag: string | null) => persist(settingsKey(id), value, etag)),
    writeLists: vi.fn(async (id: string, value: ListSyncDocument, etag: string | null) => persist(listsKey(id), value, etag))
  }
  const update = vi.fn()
  const profile = new ToolboxCloudProfile({ client, store, afterSettingsApplied: update, requireOwner(id) {
    if (id !== active) throw new DomainError('ACCOUNT_NOT_ACTIVE', 'switch')
    return owner
  } })
  async function transfer(resource: 'settings' | 'lists', action: 'upload' | 'download') {
    const local = resource === 'settings' ? null : account
    const preview = await profile.run(session, resource, 'inspect', local)
    return profile.run(session, resource, action, local, preview.revision)
  }
  return { store, profile, cloud, client, persist, update, transfer, settingsKey, listsKey,
    setSession: (next: string) => { session = next }, setActive: (next: string) => { active = next } }
}

it('requires a matching preview and applies all four preferences atomically', async () => {
  const { store, profile, persist, transfer, update } = fixture()
  const original = store.readCloudSettings()
  persist('user-a/settings', settings)
  await expect(profile.run('user-a', 'settings', 'download', null, '1')).rejects.toMatchObject({ code: 'CLOUD_PROFILE_PREVIEW' })
  const failing = vi.spyOn(store, 'setWindowCloseMode').mockImplementationOnce(() => { throw new Error('fixture failure') })
  await expect(transfer('settings', 'download')).rejects.toThrow('fixture failure')
  expect(store.readCloudSettings()).toEqual(original)
  expect(update).not.toHaveBeenCalled()
  failing.mockRestore()
  await transfer('settings', 'download')
  expect(store.readCloudSettings()).toEqual(settings)
  expect(update).toHaveBeenCalledOnce()
  expect(profile.status('user-a', 'settings', null)).toEqual({ linked: true, auto: false, saving: false, error: null })
})

it('rejects stale preview, stale auto opt-in, wrong tenant and changed local settings', async () => {
  const { store, profile, persist, transfer, setSession } = fixture()
  const preview = await profile.run('user-a', 'settings', 'inspect', null)
  persist('user-a/settings', settings)
  await expect(profile.run('user-a', 'settings', 'upload', null, preview.revision)).rejects.toMatchObject({ code: 'CLOUD_PROFILE_CHANGED' })
  const next = await profile.run('user-a', 'settings', 'inspect', null)
  store.setWindowCloseMode('tray')
  await expect(profile.run('user-a', 'settings', 'download', null, next.revision)).rejects.toMatchObject({ code: 'CLOUD_PROFILE_CHANGED' })
  await transfer('settings', 'upload')
  expect(() => profile.setAuto('user-a', 'settings', null, true, 'no longer current')).toThrow()
  setSession('user-b')
  expect(profile.status('user-b', 'settings', null).linked).toBe(false)
  expect(() => profile.setAuto('user-a', 'settings', null, true)).toThrow()
})

it('never applies an in-flight download to a switched Steam account or a reset toolbox session', async () => {
  const { store, profile, client, setActive, persist } = fixture()
  const document = list([one], [])
  persist('user-a/' + owner, document)
  for (const interrupt of [() => setActive('other-steam'), () => profile.reset()]) {
    setActive(account)
    const preview = await profile.run('user-a', 'lists', 'inspect', account)
    const wait = gate()
    client.readLists.mockImplementationOnce(async () => { await wait.promise; return { document, etag: preview.revision! } })
    const action = profile.run('user-a', 'lists', 'download', account, preview.revision)
    interrupt(); wait.resolve()
    await expect(action).rejects.toThrow()
    expect(store.exportSyncLists(account).blacklist).toEqual([])
  }
})

it('serializes subsequent normal preference edits and visibly pauses after a server conflict', async () => {
  const { store, client, profile, transfer, cloud, persist } = fixture()
  await transfer('settings', 'upload')
  profile.setAuto('user-a', 'settings', null, true)
  const wait = gate()
  client.writeSettings.mockImplementationOnce(async (id, value, etag) => { await wait.promise; return persist(id + '/settings', value, etag) })
  store.setTheme('dark'); profile.changed('settings')
  store.setLanguage('en'); profile.changed('settings')
  wait.resolve()
  await vi.waitFor(() => expect(profile.status('user-a', 'settings', null).saving).toBe(false))
  expect(cloud.get('user-a/settings')?.document).toMatchObject({ theme: 'dark', language: 'en' })
  persist('user-a/settings', settings)
  store.setWindowCloseMode('tray'); profile.changed('settings')
  await vi.waitFor(() => expect(profile.status('user-a', 'settings', null)).toMatchObject({ auto: false, linked: false, error: 'listSync.error.conflict' }))
  expect(store.getWindowCloseMode()).toBe('tray')
  expect(cloud.get('user-a/settings')?.document).toEqual(settings)
})

it('keeps private device-only lists out of auto uploads across toolbox users sharing a local Steam identity', async () => {
  const { store, profile, transfer, persist, setSession, cloud, listsKey } = fixture()
  store.createGroup(account, 'Private to user A', '#000000')
  store.setBlacklist(account, [one], true)
  await transfer('lists', 'upload')
  setSession('user-b'); profile.reset()
  persist(listsKey('user-b'), list([two], [group('Group B', [two, unknown])]))
  expect((await transfer('lists', 'download')).skipped).toBe(1)
  profile.setAuto('user-b', 'lists', account, true)
  const id = store.getGroups(account).find(item => item.name === 'Group B')!.id
  store.renameGroup(account, id, 'Edited'); profile.changed('lists', account)
  await vi.waitFor(() => expect(profile.status('user-b', 'lists', account).saving).toBe(false))
  expect(cloud.get(listsKey('user-b'))?.document).toEqual(list([two], [group('Edited', [two, unknown])]))
  store.setFriendGroups(account, [two], [])
  store.setBlacklist(account, [two], false)
  profile.changed('lists', account)
  await vi.waitFor(() => expect(profile.status('user-b', 'lists', account).saving).toBe(false))
  expect(cloud.get(listsKey('user-b'))?.document).toEqual(list([], [group('Edited', [unknown])]))
  store.deleteGroup(account, id); profile.changed('lists', account)
  await vi.waitFor(() => expect(profile.status('user-b', 'lists', account).saving).toBe(false))
  expect(cloud.get(listsKey('user-b'))?.document).toEqual(list([], [group('Edited', [unknown])]))
  expect(cloud.get(listsKey('user-a'))?.document).toEqual(list([one], [{ name: 'Private to user A', color: '#000000', members: [] }]))
})

it('previews and applies a linked server rename/unblock while preserving local-only members and independent blocks', async () => {
  const { store, profile, transfer, persist, listsKey } = fixture()
  store.setBlacklist(account, [three], true)
  persist(listsKey('user-a'), list([one, two], [group('Old', [one]), group('Removed', [one])]))
  await transfer('lists', 'download')
  const id = store.getGroups(account).find(item => item.name === 'Old')!.id
  store.setFriendGroups(account, [three], [id])
  profile.changed('lists', account, [two]) // User explicitly reblocked this person.
  persist(listsKey('user-a'), list([], [group('New', [one])]))
  const preview = await profile.run('user-a', 'lists', 'inspect', account)
  expect(preview).toMatchObject({ removedGroups: 1, removedBlacklist: 1, removedMembers: 2 })
  await expect(profile.run('user-a', 'lists', 'upload', account, preview.revision)).rejects.toMatchObject({ code: 'CLOUD_PROFILE_PULL_FIRST' })
  expect((await transfer('lists', 'download'))).toMatchObject({ removedGroups: 1, removedBlacklist: 1, removedMembers: 2 })
  expect(store.exportSyncLists(account)).toEqual(list([two, three], [group('New', [one]), group('Old', [three])]))
})

it('registers and signs in from separate fixture devices and receives subsequent cloud category edits', async () => {
  const source = '../services/list-sync/server.mjs'
  const { createListServer }: { createListServer(options: { stateDirectory: string; token: string }): Server } = await import(source)
  const root = mkdtempSync(join(tmpdir(), 'toolbox-cloud-profile-roundtrip-'))
  const server = createListServer({ stateDirectory: join(root, 'server'), token: randomBytes(32).toString('hex') })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  const password = randomBytes(24).toString('base64url')
  async function device(name: string, username: string, mode: 'register' | 'login') {
    const userData = join(root, name)
    mkdirSync(userData)
    const { store } = fixture()
    const client = new ToolboxCloudClient({ userData, cipher: { isAvailable: () => false,
      encrypt() { throw new Error('unexpected persistence') }, decrypt() { throw new Error('unexpected credential access') } } })
    const { sessionId } = await client.authenticate(mode, { origin, username, password })
    expect(sessionId).toBeTruthy()
    const profile = new ToolboxCloudProfile({ client, store, requireOwner: () => owner })
    async function sync(resource: 'settings' | 'lists', action: 'download' | 'upload') {
      const id = resource === 'lists' ? account : null
      const preview = await profile.run(sessionId!, resource, 'inspect', id)
      return profile.run(sessionId!, resource, action, id, preview.revision)
    }
    return { client, store, profile, sync, sessionId: sessionId! }
  }
  try {
    const a = await device('a', 'fixture.shared', 'register')
    const b = await device('b', 'fixture.shared', 'login')
    const c = await device('c', 'fixture.separate', 'register')
    a.store.applyCloudSettings(settings)
    const id = a.store.createGroup(account, 'Before rename', '#123456').id
    a.store.setFriendGroups(account, [one], [id])
    await a.sync('settings', 'upload'); await a.sync('lists', 'upload')
    await b.sync('settings', 'download'); await b.sync('lists', 'download')
    expect(b.store.readCloudSettings()).toEqual(settings)
    expect(b.store.exportSyncLists(account)).toEqual(list([], [group('Before rename', [one])]))
    a.profile.setAuto(a.sessionId, 'lists', account, true)
    a.store.renameGroup(account, id, 'After rename')
    a.profile.changed('lists', account)
    await vi.waitFor(() => expect(a.profile.status(a.sessionId, 'lists', account).saving).toBe(false))
    const result = await b.sync('lists', 'download')
    expect(result).toMatchObject({ groups: 1, removedGroups: 1, members: 1, removedMembers: 1 })
    expect(b.store.exportSyncLists(account)).toEqual(list([], [group('After rename', [one])]))
    expect((await c.profile.run(c.sessionId, 'lists', 'inspect', account)).revision).toBeNull()
    expect((await c.profile.run(c.sessionId, 'settings', 'inspect', null)).revision).toBeNull()
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(root, { recursive: true, force: true })
  }
})
