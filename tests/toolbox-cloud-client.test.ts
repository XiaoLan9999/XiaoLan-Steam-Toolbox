import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type RequestListener, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ToolboxCloudClient } from '../src/main/toolbox-cloud-client'

const temporary: string[] = []
const username = 'alice.fixture'
const password = 'only a fixture phrase'
const token = () => randomBytes(32).toString('base64url')
const owner = '76561198000000001'
const etag = '"' + '1'.repeat(64) + '"'
const settings = { version: 1, language: 'zh-CN', theme: 'dark', energySavingEnabled: true, windowCloseMode: 'ask' } as const
const lists = { version: 1 as const, ownerSteamId: owner, blacklist: ['76561198000000002'], groups: [] }
const local = 'http://127.0.0.1:47281'
const expires = () => new Date(Date.now() + 3600_000).toISOString()

function fixture(available = true) {
  const userData = mkdtempSync(join(tmpdir(), 'toolbox-cloud-client-'))
  temporary.push(userData)
  const key = randomBytes(32)
  const cipher = {
    isAvailable: () => available,
    encrypt(value: string) {
      const iv = randomBytes(12)
      const encrypt = createCipheriv('aes-256-gcm', key, iv)
      const body = Buffer.concat([encrypt.update(value, 'utf8'), encrypt.final()])
      return Buffer.concat([iv, encrypt.getAuthTag(), body])
    },
    decrypt(value: Buffer) {
      const decrypt = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12))
      decrypt.setAuthTag(value.subarray(12, 28))
      return Buffer.concat([decrypt.update(value.subarray(28)), decrypt.final()]).toString('utf8')
    }
  }
  return { userData, cipher }
}

function loginResponse(value: string, status = 200, name = username) {
  return Response.json({ token: value, username: name, expiresAt: expires() }, { status })
}

async function loopback(listener: RequestListener, run: (origin: string) => Promise<void>) {
  const server = createServer(listener)
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  try { await run('http://127.0.0.1:' + (server.address() as AddressInfo).port) } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true })
})

describe('registered toolbox cloud session', () => {
  it('reads the registered user’s settings and categories on another device after the shipped service restarts', async () => {
    const path = '../services/list-sync/server.mjs'
    const { createListServer }: { createListServer(input: { stateDirectory: string }): Server } = await import(path)
    const directory = mkdtempSync(join(tmpdir(), 'toolbox-cloud-server-'))
    temporary.push(directory)
    async function serve(run: (origin: string) => Promise<void>) {
      const server = createListServer({ stateDirectory: directory })
      await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
      try { await run('http://127.0.0.1:' + (server.address() as AddressInfo).port) } finally {
        server.closeAllConnections()
        await new Promise<void>(resolve => server.close(() => resolve()))
      }
    }
    const snapshot = { ...lists, groups: [{ name: 'Fixture friends', color: '#111111', members: [lists.blacklist[0]!] }] }
    await serve(async origin => {
      const a = new ToolboxCloudClient(fixture())
      const id = (await a.authenticate('register', { origin, username, password })).sessionId!
      expect(await a.readSettings(id)).toBeNull()
      await a.writeSettings(id, settings, null)
      await a.writeLists(id, snapshot, null)
      await a.logout(id)
    })
    await serve(async origin => {
      const b = new ToolboxCloudClient(fixture())
      const id = (await b.authenticate('login', { origin, username, password })).sessionId!
      expect((await b.readSettings(id))?.document).toEqual(settings)
      expect((await b.readLists(id, owner))?.document).toEqual(snapshot)
      await expect(b.writeSettings(id, { ...settings, theme: 'light' }, null)).rejects.toMatchObject({ code: 'listSync.error.conflict' })
      await b.logout(id)
      const other = (await b.authenticate('register', { origin, username: 'second.device', password })).sessionId!
      expect(await b.readSettings(other)).toBeNull()
      expect(await b.readLists(other, owner)).toBeNull()
    })
  })

  it('uses one registered account on loopback for settings and lists, and clears disk and server on logout', async () => {
    const bearer = token()
    const requests: { path: string | undefined; bearer: boolean; body: string; match?: string }[] = []
    const options = fixture()
    const client = new ToolboxCloudClient(options)
    await loopback(async (req, res) => {
      let body = ''
      for await (const part of req) body += part
      const authenticated = req.headers.authorization === 'Bearer ' + bearer
      requests.push({ path: req.url, bearer: authenticated, body, match: req.headers['if-match'] ?? req.headers['if-none-match'] })
      if (req.url === '/v2/auth/register') {
        res.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify({ username, token: bearer, expiresAt: expires() }))
      } else if (!authenticated) res.writeHead(401).end()
      else if (req.url === '/v2/auth/logout') res.writeHead(204).end()
      else if (req.method === 'PUT') res.writeHead(204, { ETag: etag }).end()
      else res.writeHead(200, { 'Content-Type': 'application/json', ETag: etag }).end(JSON.stringify(req.url === '/v2/settings' ? settings : lists))
    }, async origin => {
      const state = await client.authenticate('register', { origin, username: username.toUpperCase(), password, remember: true })
      const id = state.sessionId!
      expect(state).toMatchObject({ username, origin, remembered: true })
      expect(JSON.stringify(state)).not.toContain(bearer)
      expect((await client.readSettings(id))?.document).toEqual(settings)
      expect(await client.writeSettings(id, settings, etag)).toBe(etag)
      expect((await client.readLists(id, owner))?.document).toEqual(lists)
      expect(await client.writeLists(id, lists, null)).toBe(etag)
      expect(JSON.parse(requests[0]!.body)).toEqual({ username, password })
      expect(requests.map(item => item.bearer)).toEqual([false, true, true, true, true])
      expect(requests.filter(item => item.match).map(item => item.match)).toEqual([etag, '*'])
      const bytes = readFileSync(join(options.userData, readdirSync(options.userData)[0]!))
      expect(bytes.includes(Buffer.from(bearer))).toBe(false)
      expect(options.cipher.decrypt(bytes)).not.toContain(password)
      const restored = new ToolboxCloudClient(options)
      expect(restored.state()).toMatchObject({ remembered: true, origin, username })
      expect(restored.state().sessionId).not.toBe(id)
      await restored.logout(restored.state().sessionId!)
      expect(restored.state().username).toBeNull()
      expect(requests.at(-1)?.path).toBe('/v2/auth/logout')
      expect(readdirSync(options.userData)).toEqual([])
    })
  })

  it('validates input before contacting a server and disallows unexpected fields in outgoing settings', async () => {
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    const client = new ToolboxCloudClient(fixture())
    const auth = { origin: local, username, password }
    for (const origin of ['http://example.invalid', 'http://127.1', 'https://name:password@site.invalid', 'https://site.invalid/path'])
      await expect(client.authenticate('register', { ...auth, origin })).rejects.toMatchObject({ code: 'listSync.error.origin' })
    for (const input of [{ username: '..' }, { password: 'too short' }])
      await expect(client.authenticate('login', { ...auth, ...input })).rejects.toMatchObject({ code: 'cloud.error.invalidInput' })
    expect(fetcher).not.toHaveBeenCalled()
    fetcher.mockResolvedValueOnce(loginResponse(token()))
    const { sessionId } = await client.authenticate('login', auth)
    await expect(client.writeSettings(sessionId!, { ...settings, extra: 'private' } as typeof settings, null))
      .rejects.toMatchObject({ code: 'listSync.error.document' })
    await expect(client.readLists(sessionId!, '../owner')).rejects.toMatchObject({ code: 'listSync.error.owner' })
    await expect(client.writeSettings(sessionId!, settings, '*')).rejects.toMatchObject({ code: 'listSync.error.revision' })
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('remembers an explicit cloud-settings choice only for its session, preserving old-format and failed writes', async () => {
    const options = fixture()
    const before = new ToolboxCloudClient(options)
    const auth = { origin: local, username, password, remember: true, useCloudSettings: true }
    const fetcher = vi.fn().mockResolvedValueOnce(loginResponse(token()))
    vi.stubGlobal('fetch', fetcher)
    const first = (await before.authenticate('login', auth)).sessionId!
    expect(before.wantsCloudSettings(first)).toBe(true)
    expect(JSON.parse(fetcher.mock.calls[0]![1].body)).toEqual({ username, password })

    const file = join(options.userData, 'toolbox-cloud-session.bin')
    const encrypted = readFileSync(file)
    const restarted = new ToolboxCloudClient(options)
    const id = restarted.state().sessionId!
    expect(restarted.wantsCloudSettings(id)).toBe(true)
    expect(() => restarted.setCloudSettingsPreference(first, false)).toThrow()
    vi.spyOn(options.cipher, 'encrypt').mockImplementationOnce(() => { throw new Error('fixture unavailable') })
    expect(() => restarted.setCloudSettingsPreference(id, false)).toThrow()
    expect(readFileSync(file)).toEqual(encrypted)
    expect(restarted.wantsCloudSettings(id)).toBe(true)
    restarted.setCloudSettingsPreference(id, false)
    const changed = new ToolboxCloudClient(options)
    expect(changed.wantsCloudSettings(changed.state().sessionId!)).toBe(false)

    const oldFormat = JSON.parse(options.cipher.decrypt(encrypted))
    delete oldFormat.useCloudSettings
    writeFileSync(file, options.cipher.encrypt(JSON.stringify(oldFormat)))
    const older = new ToolboxCloudClient(options)
    const oldId = older.state().sessionId!
    expect(older.wantsCloudSettings(oldId)).toBe(false)
    fetcher.mockResolvedValueOnce(new Response(null, { status: 204 }))
    await older.logout(oldId)
    fetcher.mockResolvedValueOnce(loginResponse(token(), 200, 'second.user'))
    const next = (await older.authenticate('login', { origin: local, username: 'second.user', password })).sessionId!
    expect(older.wantsCloudSettings(next)).toBe(false)
    older.setCloudSettingsPreference(next, true)
    expect(older.wantsCloudSettings(next)).toBe(true)
    expect(readdirSync(options.userData)).toEqual([])
  })

  it('clears a revoked or expired remembered session and never substitutes an unavailable encryption backend', async () => {
    const options = fixture()
    const client = new ToolboxCloudClient(options)
    const auth = { origin: local, username, password, remember: true }
    const fetcher = vi.fn().mockResolvedValueOnce(loginResponse(token())).mockResolvedValueOnce(new Response(null, { status: 401 }))
    vi.stubGlobal('fetch', fetcher)
    const id = (await client.authenticate('login', auth)).sessionId!
    await expect(client.readSettings(id)).rejects.toMatchObject({ code: 'cloud.error.session' })
    expect(client.state().sessionId).toBeNull()
    expect(readdirSync(options.userData)).toEqual([])
    fetcher.mockResolvedValueOnce(loginResponse(token()))
    await client.authenticate('login', auth)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 3700_000)
    expect(new ToolboxCloudClient(options).state().sessionId).toBeNull()
    expect(readdirSync(options.userData)).toEqual([])
    const memoryOptions = fixture(false)
    const memory = new ToolboxCloudClient(memoryOptions)
    fetcher.mockResolvedValueOnce(loginResponse(token()))
    expect((await memory.authenticate('login', auth)).remembered).toBe(false)
    expect(readdirSync(memoryOptions.userData)).toEqual([])
  })

  it('discards an old request after another account signs in and prevents an old 401 from revoking the new session', async () => {
    const client = new ToolboxCloudClient(fixture())
    const request = vi.fn().mockResolvedValueOnce(loginResponse(token()))
    vi.stubGlobal('fetch', request)
    const first = (await client.authenticate('login', { origin: local, username, password })).sessionId!
    await expect(client.authenticate('login', { origin: local, username, password })).rejects.toMatchObject({ code: 'cloud.error.busy' })
    let settle!: (value: Response) => void
    request.mockReturnValueOnce(new Promise<Response>(resolve => { settle = resolve }))
    const reading = client.readSettings(first)
    request.mockResolvedValueOnce(new Response(null, { status: 204 }))
    await client.logout(first)
    request.mockResolvedValueOnce(loginResponse(token(), 200, 'bob'))
    const second = await client.authenticate('login', { origin: local, username: 'bob', password })
    settle(new Response(null, { status: 401 }))
    await expect(reading).rejects.toMatchObject({ code: 'cloud.error.sessionChanged' })
    await expect(client.readSettings(first)).rejects.toMatchObject({ code: 'cloud.error.sessionChanged' })
    expect(client.state()).toEqual(second)
  })

  it('does not forward sign-in data on redirect and forgets local credentials even when remote logout fails', async () => {
    const paths: string[] = []
    const client = new ToolboxCloudClient(fixture())
    await loopback((req, res) => {
      paths.push(req.url!)
      res.writeHead(307, { Location: '/other' }).end()
    }, async origin => {
      await expect(client.authenticate('register', { origin, username, password })).rejects.toMatchObject({ code: 'cloud.error.registerUnconfirmed' })
    })
    expect(paths).toEqual(['/v2/auth/register'])
    const options = fixture()
    const remembered = new ToolboxCloudClient(options)
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(loginResponse(token())).mockRejectedValueOnce(new Error('private server error')))
    const { sessionId } = await remembered.authenticate('login', { origin: local, username, password, remember: true })
    await expect(remembered.logout(sessionId!)).rejects.toMatchObject({ code: 'cloud.error.logoutUnconfirmed' })
    expect(remembered.state().sessionId).toBeNull()
    expect(readdirSync(options.userData)).toEqual([])
  })

  it('handles damaged saved state, oversized or mismatched auth replies and sanitized denial messages', async () => {
    const options = fixture()
    writeFileSync(join(options.userData, 'toolbox-cloud-session.bin'), 'not a saved session')
    const client = new ToolboxCloudClient(options)
    expect(client.state().sessionId).toBeNull()
    const auth = { origin: local, username, password }
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    for (const [status, code] of [[401, 'credentials'], [403, 'registrationClosed'], [409, 'usernameTaken'], [429, 'rateLimited']] as const) {
      fetcher.mockResolvedValueOnce(new Response('private server response', { status }))
      await expect(client.authenticate('register', auth)).rejects.toMatchObject({ code: 'cloud.error.' + code })
    }
    fetcher.mockResolvedValueOnce(loginResponse(token(), 200, 'other'))
    await expect(client.authenticate('login', auth)).rejects.toMatchObject({ code: 'cloud.error.server' })
    fetcher.mockResolvedValueOnce(new Response('x'.repeat(5000), { headers: { 'Content-Type': 'application/json' } }))
    await expect(client.authenticate('login', auth)).rejects.toMatchObject({ code: 'listSync.error.tooLarge' })
    expect(client.state().sessionId).toBeNull()
  })
})
