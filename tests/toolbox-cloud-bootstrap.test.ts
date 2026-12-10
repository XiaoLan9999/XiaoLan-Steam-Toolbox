import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { SqliteStore } from '../src/main/store'
import { ToolboxCloudClient } from '../src/main/toolbox-cloud-client'
import { registerToolboxCloud } from '../src/main/toolbox-cloud-ipc'
import { ToolboxCloudProfile } from '../src/main/toolbox-cloud-profile'
import type { CloudAccountState } from '../src/shared/toolbox-cloud'
import type { CloudProfileStatus, CloudSettings } from '../src/shared/toolbox-cloud-profile'

const alice = 'alice.fixture', bob = 'bob.fixture'
const password = 'test-only toolbox password'
const light: CloudSettings = { version: 1, theme: 'light', language: 'en', energySavingEnabled: false, windowCloseMode: 'ask' }
const dark: CloudSettings = { version: 1, theme: 'dark', language: 'zh-CN', energySavingEnabled: true, windowCloseMode: 'tray' }
const cleanup: (() => Promise<void>)[] = []

afterEach(async () => {
  vi.unstubAllGlobals()
  for (const close of cleanup.splice(0)) await close()
})

async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'toolbox-account-ipc-'))
  const modulePath = '../services/list-sync/server.mjs'
  const { createListServer }: { createListServer(input: { stateDirectory: string }): Server } = await import(modulePath)
  const server = createListServer({ stateDirectory: directory })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  const stores: SqliteStore[] = []
  cleanup.push(async () => {
    for (const store of stores) store.close()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(directory, { recursive: true, force: true })
  })
  const saved = new Map<string, string>()
  const cipher = { backend: () => 'test-keychain', isAvailable: () => true,
    encrypt: (value: string) => { const key = randomBytes(32); saved.set(key.toString('hex'), value); return key },
    decrypt: (value: Buffer) => saved.get(value.toString('hex'))! }
  const routes: string[] = []
  const network = fetch
  type Interceptor = (route: string) => Promise<Response> | undefined
  let intercept: Interceptor = () => undefined
  vi.stubGlobal('fetch', (url: URL, options: RequestInit) => {
    if (url.origin !== origin) throw new Error('Only the test server may be contacted')
    const route = options.method + ' ' + url.pathname
    routes.push(route)
    return intercept(route) ?? network(url, options)
  })

  function device(name: string, initial: CloudSettings = light) {
    const userData = join(directory, name)
    mkdirSync(userData, { recursive: true })
    const store = new SqliteStore(':memory:', cipher)
    stores.push(store)
    store.applyCloudSettings(initial)
    const client = new ToolboxCloudClient({ userData, cipher })
    const profile = new ToolboxCloudProfile({ client, store, requireOwner: () => { throw new Error('Settings must work without a Steam account') } })
    const handlers = new Map<string, (...args: never[]) => unknown>()
    registerToolboxCloud((channel, handler) => { handlers.set(channel, handler) }, client, profile)
    async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
      const handler = handlers.get('cloud:' + channel)
      if (!handler) throw new Error('Unregistered IPC')
      return await handler(...args as never[]) as T
    }
    return { store, profile, client, invoke,
      sign: (mode: 'register' | 'login', username: string, useCloudSettings: boolean, remember = false) =>
        invoke<CloudAccountState>('authenticate', mode, { origin, username, password, useCloudSettings, remember }),
      status: (sessionId: string) => invoke<CloudProfileStatus>('status', { sessionId, kind: 'settings' }) }
  }
  return { routes, device, intercept: (fn: Interceptor) => { intercept = fn } }
}

it('seeds only settings on explicit signup, saves subsequent edits, applies them after login and on remembered startup', async () => {
  const h = await fixture()
  const first = h.device('first')
  const signed = await first.sign('register', alice, true)
  expect(signed.settingsIssue).toBeNull()
  expect(await first.status(signed.sessionId!)).toMatchObject({ linked: true, auto: true })
  expect(h.routes).toEqual(['POST /v2/auth/register', 'GET /v2/settings', 'GET /v2/settings', 'PUT /v2/settings'])
  first.store.applyCloudSettings(dark)
  first.profile.changed('settings')
  await vi.waitFor(async () => expect((await first.status(signed.sessionId!)).saving).toBe(false))
  expect((await first.client.readSettings(signed.sessionId!))?.document).toEqual(dark)

  const second = h.device('second')
  const login = await second.sign('login', alice, true, true)
  expect(second.store.readCloudSettings()).toEqual(dark)
  expect(await second.status(login.sessionId!)).toMatchObject({ linked: true, auto: true })

  h.routes.length = 0
  const restarted = h.device('second')
  const current = await restarted.invoke<CloudAccountState>('state')
  expect(current.sessionId).not.toBe(login.sessionId)
  await vi.waitFor(() => expect(restarted.store.readCloudSettings()).toEqual(dark))
  expect(h.routes).toEqual(['GET /v2/settings', 'GET /v2/settings'])
  expect(await restarted.status(current.sessionId!)).toMatchObject({ linked: true, auto: true })
})

it('keeps local settings on opt-out, existing empty cloud data and offline restore without contacting list endpoints', async () => {
  const h = await fixture()
  const first = h.device('device')
  const optedOut = await first.sign('register', alice, false)
  expect(h.routes).toEqual(['POST /v2/auth/register'])
  expect(await first.status(optedOut.sessionId!)).toMatchObject({ linked: false, auto: false })
  await first.invoke('logout', optedOut.sessionId)

  h.routes.length = 0
  const empty = await first.sign('login', alice, true, true)
  expect(empty).toMatchObject({ username: alice, settingsIssue: 'CLOUD_PROFILE_EMPTY' })
  expect(h.routes).toEqual(['POST /v2/auth/login', 'GET /v2/settings'])
  expect(first.store.readCloudSettings()).toEqual(light)
  expect(await first.status(empty.sessionId!)).toMatchObject({ linked: false, auto: false })

  h.intercept(route => route === 'GET /v2/settings' ? Promise.reject(new Error('fixture offline')) : undefined)
  const restored = h.device('device', dark)
  await vi.waitFor(async () => expect(await restored.invoke('state')).toMatchObject({ username: alice, settingsIssue: 'listSync.error.connection' }))
  expect(restored.store.readCloudSettings()).toEqual(dark)
  expect(h.routes.filter(route => route.includes('/lists/') || route.startsWith('PUT'))).toEqual([])
})

it('discards late bootstrap downloads and leaves the next toolbox user and local settings linked to each other', async () => {
  const h = await fixture()
  const device = h.device('station', light)
  const first = await device.sign('register', alice, true)
  await device.invoke('logout', first.sessionId)
  device.store.applyCloudSettings(dark)
  const second = await device.sign('register', bob, true)
  await device.invoke('logout', second.sessionId)
  device.store.applyCloudSettings(light)
  let reads = 0
  let release!: (response: Response) => void
  const delayed = new Promise<Response>(resolve => { release = resolve })
  h.intercept(route => route === 'GET /v2/settings' && ++reads === 2 ? delayed : undefined)

  const pending = device.sign('login', alice, true)
  await vi.waitFor(() => expect(reads).toBe(2))
  const old = await device.invoke<CloudAccountState>('state')
  expect(old.username).toBe(alice)
  await device.invoke('logout', old.sessionId)
  const next = await device.sign('login', bob, true)
  expect(device.store.readCloudSettings()).toEqual(dark)
  release(Response.json(light, { headers: { ETag: '"' + 'a'.repeat(64) + '"' } }))
  await expect(pending).rejects.toMatchObject({ code: 'cloud.error.sessionChanged' })
  expect(await device.invoke('state')).toMatchObject({ sessionId: next.sessionId, username: bob, settingsIssue: null })
  expect(device.store.readCloudSettings()).toEqual(dark)
  expect(await device.status(next.sessionId!)).toMatchObject({ linked: true, auto: true })
  expect(h.routes.some(route => route.includes('/lists/'))).toBe(false)
})
