import { describe, expect, it, vi } from 'vitest'
import { MAX_GROUPS } from '../services/list-sync/schema'
import { ListSync } from '../src/main/list-sync'
import type { readRemoteLists, writeRemoteLists } from '../src/main/services/list-sync-client'
import type { ListSyncDocument } from '../src/shared/list-sync-document'

const owner = '76561198000000001'
const friends = ['76561198000000002', '76561198000000003', '76561198000000004'] as const
const etag = '"' + 'a'.repeat(64) + '"'
const updated = '"' + 'b'.repeat(64) + '"'
const target = { accountId: 'local-fixture', origin: 'http://127.0.0.1', token: 'fixture-only' }

function group(name: string, color = '#111111', members: string[] = []) {
  return { name, color, members }
}

function lists(blacklist: string[] = [], groups: ListSyncDocument['groups'] = []): ListSyncDocument {
  return { version: 1, ownerSteamId: owner, blacklist, groups }
}

function fixture() {
  const remote = lists([friends[0]], [group('Test', '#123456', [friends[1]])])
  const result = { addedBlacklist: 1, addedGroups: 2, addedMemberships: 3, missingFriends: 4 }
  const deps = {
    requireOwner: vi.fn((_accountId: string): string => owner),
    exportLists: vi.fn((_accountId: string) => lists()),
    mergeLists: vi.fn((_accountId: string, _document: ListSyncDocument) => result),
    readReview: vi.fn<(_owner: string) => Promise<ListSyncDocument | null>>().mockResolvedValue(remote),
    readRemote: vi.fn<typeof readRemoteLists>().mockResolvedValue({ etag, document: remote }),
    writeRemote: vi.fn<typeof writeRemoteLists>().mockResolvedValue(updated)
  }
  return { sync: new ListSync(deps), deps, remote }
}

describe('settings list sync actions', () => {
  it('inspects counts without local or remote writes, then applies only a confirmed revision', async () => {
    const { sync, deps, remote } = fixture()
    const preview = await sync.remote('inspect', target)
    expect(preview).toEqual({ revision: etag, blacklist: 1, groups: 1, members: 1 })
    expect(deps.readRemote).toHaveBeenCalledWith(target, owner)
    expect(deps.mergeLists).not.toHaveBeenCalled()
    expect(deps.exportLists).not.toHaveBeenCalled()
    expect(deps.writeRemote).not.toHaveBeenCalled()
    expect(await sync.remote('download', target, preview.revision)).toEqual({ revision: etag, blacklist: 1, groups: 2, members: 3, skipped: 4 })
    expect(deps.mergeLists).toHaveBeenCalledWith(target.accountId, remote)
  })

  it.each(['upload', 'download'] as const)('requires a fresh preview for %s when a snapshot appears, changes or disappears', async action => {
    const { sync, deps, remote } = fixture()
    for (const [stored, expected] of [[{ etag, document: remote }, null], [{ etag, document: remote }, updated], [null, etag]] as const) {
      deps.readRemote.mockResolvedValueOnce(stored)
      await expect(sync.remote(action, target, expected)).rejects.toMatchObject({ code: 'LIST_SYNC_CHANGED' })
    }
    expect(deps.mergeLists).not.toHaveBeenCalled()
    expect(deps.exportLists).not.toHaveBeenCalled()
    expect(deps.writeRemote).not.toHaveBeenCalled()
  })

  it('creates an absent remote only after inspection; never downloads an absent remote', async () => {
    const { sync, deps } = fixture()
    deps.readRemote.mockResolvedValue(null)
    const preview = await sync.remote('inspect', target)
    expect(preview).toEqual({ revision: null, blacklist: 0, groups: 0, members: 0 })
    await expect(sync.remote('upload', target)).rejects.toMatchObject({ code: 'LIST_SYNC_CHANGED' })
    await expect(sync.remote('download', target, preview.revision)).rejects.toMatchObject({ code: 'LIST_SYNC_CHANGED' })
    expect(deps.writeRemote).not.toHaveBeenCalled()
    expect(deps.mergeLists).not.toHaveBeenCalled()
    await sync.remote('upload', target, preview.revision)
    expect(deps.writeRemote).toHaveBeenCalledWith(target, lists(), null)
  })

  it.each(['inspect', 'download', 'upload'] as const)('rechecks the active owner after waiting for %s', async action => {
    const { sync, deps, remote } = fixture()
    deps.readRemote.mockImplementationOnce(async () => {
      await Promise.resolve()
      deps.requireOwner.mockReturnValue('76561198000000099')
      return { etag, document: remote }
    })
    await expect(sync.remote(action, target, etag)).rejects.toMatchObject({ code: 'ACCOUNT_NOT_ACTIVE' })
    expect(deps.mergeLists).not.toHaveBeenCalled()
    expect(deps.exportLists).not.toHaveBeenCalled()
    expect(deps.writeRemote).not.toHaveBeenCalled()
  })

  it('uploads a union with SQLite ASCII NOCASE, preserving remote colors, memberships and remote-only groups', async () => {
    const { sync, deps } = fixture()
    const remote = lists([friends[0], friends[1]], [
      group('Group', '#ff0000', [friends[0], friends[1]]), group('remote only'), group('Å')
    ])
    const local = lists([friends[1], friends[2]], [
      group('gROup', '#0000ff', [friends[1], friends[2]]), group('local only'), group('å')
    ])
    deps.readRemote.mockResolvedValue({ etag, document: remote })
    deps.exportLists.mockReturnValue(local)
    expect(await sync.remote('upload', target, etag)).toEqual({ revision: updated, blacklist: 3, groups: 5, members: 3 })
    expect(deps.writeRemote).toHaveBeenCalledWith(target, lists([...friends], [
      group('Group', '#ff0000', [...friends]), group('remote only'), group('Å'), group('local only'), group('å')
    ]), etag)
    expect(remote.groups[0]?.members).toEqual([friends[0], friends[1]])
    expect(deps.mergeLists).not.toHaveBeenCalled()
  })

  it('refuses an over-limit union instead of trimming either side', async () => {
    const { sync, deps } = fixture()
    const full = lists([], Array.from({ length: MAX_GROUPS }, (_, index) => group('group' + index)))
    deps.readRemote.mockResolvedValue({ etag, document: full })
    deps.exportLists.mockReturnValue(lists([], [group('one more')]))
    await expect(sync.remote('upload', target, etag)).rejects.toMatchObject({ code: 'LIST_SYNC_INVALID' })
    expect(deps.writeRemote).not.toHaveBeenCalled()
    expect(full.groups).toHaveLength(MAX_GROUPS)
  })

  it('re-reads the review lists on confirmation and detects changed contents even when counts are equal', async () => {
    const { sync, deps, remote } = fixture()
    const preview = await sync.review(target.accountId)
    expect(preview).toEqual({ revision: expect.stringMatching(/^[a-f0-9]{64}$/), blacklist: 1, groups: 1, members: 1 })
    expect(deps.readReview).toHaveBeenCalledWith(owner)
    expect(deps.mergeLists).not.toHaveBeenCalled()
    deps.readReview.mockResolvedValueOnce({ ...remote, blacklist: [friends[2]] })
    await expect(sync.review(target.accountId, preview.revision!)).rejects.toMatchObject({ code: 'LIST_SYNC_REVIEW_CHANGED' })
    deps.readReview.mockResolvedValueOnce(null)
    await expect(sync.review(target.accountId, preview.revision!)).rejects.toMatchObject({ code: 'LIST_SYNC_REVIEW_CHANGED' })
    expect(deps.mergeLists).not.toHaveBeenCalled()
    expect(await sync.review(target.accountId, preview.revision!)).toEqual({ revision: preview.revision, blacklist: 1, groups: 2, members: 3, skipped: 4 })
    expect(deps.mergeLists).toHaveBeenCalledWith(target.accountId, remote)
    expect(deps.readRemote).not.toHaveBeenCalled()
    expect(deps.writeRemote).not.toHaveBeenCalled()
  })

  it('does not import review data after an active-account switch', async () => {
    const { sync, deps, remote } = fixture()
    const preview = await sync.review(target.accountId)
    deps.readReview.mockImplementationOnce(async () => {
      await Promise.resolve()
      deps.requireOwner.mockReturnValue('76561198000000099')
      return remote
    })
    await expect(sync.review(target.accountId, preview.revision!)).rejects.toMatchObject({ code: 'ACCOUNT_NOT_ACTIVE' })
    expect(deps.mergeLists).not.toHaveBeenCalled()
  })
})
