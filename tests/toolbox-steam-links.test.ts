import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { ToolboxCloudClient } from '../src/main/toolbox-cloud-client'
import { ToolboxSteamLinks } from '../src/main/toolbox-steam-links'
import { DomainError } from '../src/shared/domain'
import type { AccountView } from '../src/shared/types'

const account = 'local-fixture'
const owner = '76561198000000001'
const other = '76561198000000002'
const link = { steamId: owner, linkedAt: '2026-01-01T00:00:00.000Z' }
const user = { username: 'fixture.user', password: 'fixture-only passphrase' }
const view: AccountView = {
  id: account, steamId: owner, displayName: 'fixture', accountName: 'local-private-name', avatarUrl: '',
  createdAt: link.linkedAt, lastLoginAt: null, lastFriendSyncAt: null, lastEmoticonSyncAt: null,
  sessionState: 'authenticated', sessionMessage: null, statusCheckState: 'verified'
}
const folders: string[] = []

function directory() {
  const dir = mkdtempSync(join(tmpdir(), 'toolbox-steam-link-'))
  folders.push(dir)
  return dir
}

afterEach(() => {
  vi.unstubAllGlobals()
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function device() {
  const client = new ToolboxCloudClient({
    userData: directory(), requireLink: true,
    cipher: { isAvailable: () => false, encrypt: () => { throw new Error() }, decrypt: () => { throw new Error() } }
  })
  const steam = { isAuthenticated: vi.fn(() => true), refreshAccountStatus: vi.fn(async () => view) }
  const requireOwner = vi.fn((id: string) => {
    if (id !== account) throw new DomainError('ACCOUNT_NOT_ACTIVE', 'Fixture account changed')
    return owner
  })
  const resetLists = vi.fn()
  const links = new ToolboxSteamLinks({ client, steam, requireOwner, assertReady: () => {}, resetLists })
  return { client, steam, links, requireOwner, resetLists }
}

async function signedIn() {
  const network = vi.fn(async (_url: URL, _options: RequestInit) => Response.json({ links: [link] }))
  vi.stubGlobal('fetch', network)
  const fixtures = device()
  const origin = 'https://fixture.invalid'
  network.mockResolvedValueOnce(Response.json({ username: user.username, token: randomBytes(32).toString('base64url'),
    expiresAt: new Date(Date.now() + 60_000).toISOString() }))
  const session = (await fixtures.client.authenticate('login', { ...user, origin })).sessionId!
  network.mockClear()
  return { ...fixtures, network, session, origin }
}

it('sends only the locally verified SteamID, rejects duplicate clicks, and permits unlinking a signed-out Steam account', async () => {
  const { session, network, links, steam, resetLists, origin } = await signedIn()
  const binding = links.bind(session, account)
  await expect(links.bind(session, account)).rejects.toMatchObject({ code: 'CLOUD_LINK_BUSY' })
  expect(await binding).toEqual({ links: [link] })
  expect(steam.refreshAccountStatus).toHaveBeenCalledWith(account)
  expect(network).toHaveBeenCalledOnce()
  const [url, options] = network.mock.calls[0]!
  expect(url.href).toBe(origin + '/v2/steam-links/' + owner)
  expect(options).toMatchObject({ method: 'PUT', redirect: 'error', credentials: 'omit' })
  expect(options.body).toBeUndefined()
  expect(Object.keys(options.headers!)).toEqual(['Accept', 'Authorization'])
  steam.isAuthenticated.mockReturnValue(false)
  network.mockResolvedValueOnce(Response.json({ links: [] }))
  expect(await links.unbind(session, owner)).toEqual({ links: [] })
  expect(resetLists).toHaveBeenCalledWith(owner)
  expect(network.mock.calls.at(-1)![1].method).toBe('DELETE')
  expect(steam.refreshAccountStatus).toHaveBeenCalledOnce()
})

it('never binds a renderer-supplied SteamID, a remembered user, an unverified session, or an account that changed during verification', async () => {
  const { session, network, links, steam, requireOwner } = await signedIn()
  await expect(links.bind(session, owner)).rejects.toMatchObject({ code: 'ACCOUNT_NOT_ACTIVE' })
  steam.isAuthenticated.mockReturnValueOnce(false)
  await expect(links.bind(session, account)).rejects.toMatchObject({ code: 'CLOUD_LINK_LOGIN_REQUIRED' })
  expect(steam.refreshAccountStatus).not.toHaveBeenCalled()
  steam.refreshAccountStatus.mockResolvedValueOnce({ ...view, statusCheckState: 'unverified' })
  await expect(links.bind(session, account)).rejects.toMatchObject({ code: 'CLOUD_LINK_UNVERIFIED' })
  steam.refreshAccountStatus.mockResolvedValueOnce({ ...view, steamId: other })
  await expect(links.bind(session, account)).rejects.toMatchObject({ code: 'CLOUD_LINK_CHANGED' })
  requireOwner.mockReturnValueOnce(owner).mockReturnValueOnce(other)
  await expect(links.bind(session, account)).rejects.toMatchObject({ code: 'CLOUD_LINK_CHANGED' })
  await expect(links.unbind(session, owner + '/extra')).rejects.toMatchObject({ code: 'CLOUD_LINK_CHANGED' })
  expect(network).not.toHaveBeenCalled()
})

it('drops Steam verification and a pending link response that finish after toolbox logout', async () => {
  const { session, network, links, client } = await signedIn()
  const staleList = links.list(session)
  const binding = links.bind(session, account)
  network.mockResolvedValueOnce(new Response(null, { status: 204 }))
  await client.logout(session)
  await expect(binding).rejects.toMatchObject({ code: 'cloud.error.session' })
  await expect(staleList).rejects.toMatchObject({ code: 'cloud.error.sessionChanged' })
  expect(network.mock.calls.map(([, options]) => options.method)).toEqual(['GET', 'POST'])
})

it('discards a slow list response that started before an unlink', async () => {
  const { session, network, links } = await signedIn()
  let resolveRead!: (response: Response) => void
  network.mockImplementationOnce(() => new Promise<Response>(resolve => { resolveRead = resolve }))
  const pending = links.list(session)
  network.mockResolvedValueOnce(Response.json({ links: [] }))
  await links.unbind(session, owner)
  resolveRead(Response.json({ links: [link] }))
  await expect(pending).rejects.toMatchObject({ code: 'CLOUD_LINK_CHANGED' })
})

it('rejects wrong confirmations, untrusted fields and oversize replies, then expires an invalid user session', async () => {
  const { session, network, links, client } = await signedIn()
  network.mockResolvedValueOnce(Response.json({ links: [] }))
  await expect(links.bind(session, account)).rejects.toMatchObject({ code: 'cloud.error.linkUnconfirmed' })
  network.mockResolvedValueOnce(Response.json({ links: [{ ...link, privateField: 'forbidden' }] }))
  await expect(links.list(session)).rejects.toMatchObject({ code: 'cloud.error.server' })
  network.mockResolvedValueOnce(Response.json({ links: [], extra: 'x'.repeat(16_384) }))
  await expect(links.list(session)).rejects.toMatchObject({ code: 'cloud.error.server' })
  network.mockResolvedValueOnce(new Response(null, { status: 404 }))
  await expect(links.list(session)).rejects.toMatchObject({ code: 'cloud.error.linksUnsupported' })
  network.mockResolvedValueOnce(new Response(null, { status: 401 }))
  await expect(links.list(session)).rejects.toMatchObject({ code: 'cloud.error.session' })
  expect(client.state().sessionId).toBeNull()
})

it('preserves links across devices and isolates different users of the real service, including after unlink', async () => {
  const modulePath = '../services/list-sync/server.mjs'
  const { createListServer }: { createListServer(input: { stateDirectory: string }): Server } = await import(modulePath)
  const server = createListServer({ stateDirectory: directory() })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  try {
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
    const first = device(), second = device()
    const id = (await first.client.authenticate('register', { ...user, origin })).sessionId!
    const lists = { version: 1 as const, ownerSteamId: owner, blacklist: [other], groups: [] }
    await expect(first.client.writeLists(id, lists, null)).rejects.toMatchObject({ code: 'listSync.error.unlinked' })
    await expect(first.client.readLists(id, owner)).rejects.toMatchObject({ code: 'listSync.error.unlinked' })
    const linked = await first.links.bind(id, account)
    const etag = await first.client.writeLists(id, lists, null)
    expect(linked.links.map(item => item.steamId)).toEqual([owner])
    const next = (await second.client.authenticate('login', { ...user, origin })).sessionId!
    expect(await second.links.list(next)).toEqual(linked)
    await first.client.logout(id)
    const separate = (await first.client.authenticate('register', { ...user, username: 'separate.user', origin })).sessionId!
    expect(await first.links.list(separate)).toEqual({ links: [] })
    await first.links.bind(separate, account)
    expect(await first.client.readLists(separate, owner)).toBeNull()
    expect(await second.links.unbind(next, owner)).toEqual({ links: [] })
    await expect(second.client.writeLists(next, lists, etag)).rejects.toMatchObject({ code: 'listSync.error.unlinked' })
    await expect(second.client.readLists(next, owner)).rejects.toMatchObject({ code: 'listSync.error.unlinked' })
    await second.links.bind(next, account)
    expect(await second.client.readLists(next, owner)).toEqual({ etag, document: lists })
    expect((await first.links.list(separate)).links.map(item => item.steamId)).toEqual([owner])
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
