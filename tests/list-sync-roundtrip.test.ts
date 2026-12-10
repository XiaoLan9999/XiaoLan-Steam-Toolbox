import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { ListSnapshot } from '../services/list-sync/schema'
import { readRemoteLists, writeRemoteLists, type ListSyncConnection } from '../src/main/services/list-sync-client'

// Load the standalone Node server shipped to users against the production Electron transport.
const serverModule = '../services/list-sync/server.mjs'
const { createListServer }: { createListServer(options: { stateDirectory: string; token: string }): Server } = await import(serverModule)
const token = 'isolated-loopback-fixture-only-0001'

async function runServer(stateDirectory: string, test: (connection: ListSyncConnection) => Promise<void>): Promise<void> {
  const server = createListServer({ stateDirectory, token })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  try {
    await test({ origin: 'http://127.0.0.1:' + (server.address() as AddressInfo).port, token })
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}

it('preserves a concurrent edit across a service restart and isolates accounts', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'toolbox-list-sync-roundtrip-'))
  const owner = '76561198000000001'
  const initial: ListSnapshot = {
    version: 1, ownerSteamId: owner, blacklist: ['76561198000000002'],
    groups: [{ name: 'fixture group', color: '#112233', members: ['76561198000000003'] }]
  }
  let saved: ListSnapshot | undefined
  try {
    await runServer(directory, async connection => {
      expect(await readRemoteLists(connection, owner)).toBeNull()
      await expect(readRemoteLists({ ...connection, token: token + 'typo' }, owner)).rejects.toMatchObject({ code: 'listSync.error.auth' })
      const initialEtag = await writeRemoteLists(connection, initial, null)
      expect(await readRemoteLists(connection, owner)).toEqual({ etag: initialEtag, document: initial })
      expect(await readRemoteLists(connection, '76561198000000099')).toBeNull()
      const edits = ['76561198000000004', '76561198000000005'].map(id => ({ ...initial, blacklist: [...initial.blacklist, id] }))
      const writes = await Promise.allSettled(edits.map(doc => writeRemoteLists(connection, doc, initialEtag)))
      expect(writes.filter(result => result.status === 'rejected')).toMatchObject([{ reason: { code: 'listSync.error.conflict' } }])
      const winner = writes.findIndex(result => result.status === 'fulfilled')
      saved = edits[winner]
      expect((await readRemoteLists(connection, owner))?.document).toEqual(saved)
    })
    await runServer(directory, async connection => {
      expect((await readRemoteLists(connection, owner))?.document).toEqual(saved)
      await expect(writeRemoteLists(connection, initial, null)).rejects.toMatchObject({ code: 'listSync.error.conflict' })
    })
  } finally {
    unlinkSync(join(directory, 'lists.sqlite'))
    unlinkSync(join(directory, 'accounts.sqlite'))
    rmdirSync(directory)
  }
})
