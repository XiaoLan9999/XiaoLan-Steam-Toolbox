import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { request as startRequest } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { openAccountStore } from './accounts.mjs'
import { createListServer } from './server.mjs'
import { MAX_STEAM_LINKS, parseSteamLinks } from './schema.ts'

const legacyKey = 'private-test-service-key'.repeat(2)
const steamId = '90000000000000005'
const listPath = '/v2/lists/' + steamId
const password = 'test-only account passphrase'
const defaults = { version: 1, language: 'zh-CN', theme: 'dark', energySavingEnabled: true, windowCloseMode: 'ask' }
const list = { version: 1, ownerSteamId: steamId, blacklist: [], groups: [{ name: '朋友', color: '#123456', members: [] }] }

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'toolbox-account-test-'))
  const servers = []
  t.after(async () => {
    for (const server of servers) if (server.listening) await new Promise(resolve => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  })
  async function open(registration = 'open') {
    const server = createListServer({ stateDirectory: directory, token: legacyKey, registration })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    servers.push(server)
    const base = 'http://127.0.0.1:' + server.address().port
    async function request(path, method = 'GET', token, body, headers = {}) {
      return fetch(base + path, {
        method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers },
        ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) })
      })
    }
    const auth = (kind, username, secret = password) => request('/v2/auth/' + kind, 'POST', undefined, { username, password: secret })
    async function register(name) {
      const response = await auth('register', name)
      assert.equal(response.status, 201)
      const result = await response.json()
      assert.deepEqual(Object.keys(result).sort(), ['expiresAt', 'token', 'username'])
      assert.match(result.token, /^[A-Za-z0-9_-]{43}$/)
      assert.ok(Date.parse(result.expiresAt) > Date.now())
      return result.token
    }
    const put = (path, token, doc, etag) => request(path, 'PUT', token, doc, etag ? { 'If-Match': etag } : { 'If-None-Match': '*' })
    return { base, server, request, put, register, auth, close: () => new Promise(resolve => server.close(resolve)) }
  }
  return { open, directory }
}

test('registered users isolate settings and the same SteamID from each other and the legacy shared key', async t => {
  const { directory, open } = await fixture(t)
  const old = new DatabaseSync(join(directory, 'lists.sqlite'))
  old.exec('CREATE TABLE snapshots(owner TEXT PRIMARY KEY, etag TEXT NOT NULL, body TEXT NOT NULL) STRICT')
  old.prepare('INSERT INTO snapshots VALUES(?,?,?)').run(steamId, '"legacy"', JSON.stringify(list))
  old.close()
  const before = await readFile(join(directory, 'lists.sqlite'))
  const client = await open()
  const a = await client.register('旧设备')
  const b = await client.register('新设备')
  for (const [path, doc] of [['/v2/settings', defaults], [listPath, list]]) {
    assert.equal((await client.request(path, 'GET', legacyKey)).status, 401)
    assert.equal((await client.request(path, 'GET', a)).status, 404)
    const created = await client.put(path, a, doc)
    assert.equal(created.status, 204)
    const tag = created.headers.get('etag')
    assert.match(tag, /^"[a-f0-9]{64}"$/)
    assert.equal((await client.request(path, 'GET', b)).status, 404)
    assert.equal((await client.put(path, b, doc, tag)).status, 412)
    assert.equal((await client.put(path, a, doc)).status, 412)
    assert.deepEqual(await (await client.request(path, 'GET', a)).json(), doc)
  }
  assert.equal((await client.put('/v2/settings', b, { ...defaults, theme: 'light' })).status, 204)
  assert.deepEqual(await (await client.request('/v2/settings', 'GET', a)).json(), defaults)
  assert.equal((await client.request('/v2/settings?user=old', 'GET', b)).status, 404)
  assert.equal((await client.request('/v1/lists/' + steamId, 'GET', a)).status, 401)
  assert.deepEqual(await (await client.request('/v1/lists/' + steamId, 'GET', legacyKey)).json(), list)
  await client.close()
  assert.deepEqual(await readFile(join(directory, 'lists.sqlite')), before)
  const persisted = await readFile(join(directory, 'accounts.sqlite'))
  for (const secret of [password, a, b]) assert.equal(persisted.includes(Buffer.from(secret)), false)
  const restored = await open()
  assert.deepEqual(await (await restored.request('/v2/settings', 'GET', a)).json(), defaults)
})

const linksPath = '/v2/steam-links'
const linkPath = linksPath + '/' + steamId
const linkedOnly = { 'X-Toolbox-Require-Link': '1' }

test('Steam links survive upgrade and restart, are private to a toolbox user and never claim prior lists', async t => {
  const { open, directory } = await fixture(t)
  const old = await open()
  const a = await old.register('owner-a')
  const b = await old.register('owner-b')
  assert.equal((await old.put(listPath, a, list)).status, 204)
  await old.close()
  // Recreate the preceding v2 schema, which had documents and sessions but no links table.
  const db = new DatabaseSync(join(directory, 'accounts.sqlite'))
  db.exec('DROP TABLE steam_links')
  db.close()

  const client = await open()
  assert.deepEqual(await (await client.request(linksPath, 'GET', a)).json(), { links: [] })
  assert.equal((await client.request(listPath, 'GET', a, undefined, linkedOnly)).status, 403)
  const bound = await client.request(linkPath, 'PUT', a)
  assert.equal(bound.status, 200)
  const document = parseSteamLinks(await bound.json())
  assert.equal(document.links.length, 1)
  assert.equal(document.links[0].steamId, steamId)
  assert.deepEqual(await (await client.request(linkPath, 'PUT', a)).json(), document)
  assert.deepEqual(await (await client.request(listPath, 'GET', a, undefined, linkedOnly)).json(), list)
  assert.deepEqual(await (await client.request(linksPath, 'GET', b)).json(), { links: [] })
  assert.equal((await client.request(listPath, 'GET', b, undefined, linkedOnly)).status, 403)
  assert.equal((await client.request(linkPath, 'PUT', b)).status, 200)
  assert.equal((await client.request(listPath, 'GET', b, undefined, linkedOnly)).status, 404)
  assert.deepEqual(await (await client.request(linkPath, 'DELETE', b)).json(), { links: [] })
  await client.close()

  const second = await open()
  const next = await (await second.auth('login', 'owner-a')).json()
  assert.deepEqual(await (await second.request(linksPath, 'GET', next.token)).json(), document)
  assert.deepEqual(await (await second.request(linkPath, 'DELETE', a)).json(), { links: [] })
  assert.deepEqual(await (await second.request(linkPath, 'DELETE', next.token)).json(), { links: [] })
  assert.equal((await second.request(listPath, 'GET', next.token, undefined, linkedOnly)).status, 403)
  assert.deepEqual(await (await second.request(listPath, 'GET', next.token)).json(), list)
})

test('Steam link requests require an active account session, an exact route and an empty body', async t => {
  const { open } = await fixture(t)
  const client = await open()
  const token = await client.register('link-test')
  for (const invalid of [undefined, legacyKey]) {
    assert.equal((await client.request(linksPath, 'GET', invalid)).status, 401)
    assert.equal((await client.request(linkPath, 'PUT', invalid)).status, 401)
  }
  for (const path of [linkPath + '0', linkPath.slice(0, -1), linkPath + '?user=b', linksPath + '/invalid'])
    assert.equal((await client.request(path, 'PUT', token)).status, 404)
  assert.equal((await client.request(linksPath, 'PUT', token)).status, 405)
  assert.equal((await client.request(linkPath, 'GET', token)).status, 405)
  assert.equal((await client.request(linkPath, 'PUT', token, { userId: 1 })).status, 400)
  assert.equal((await client.request(linkPath, 'DELETE', token, '{}')).status, 400)
  assert.equal((await client.request(listPath, 'GET', token, undefined, { 'X-Toolbox-Require-Link': '0' })).status, 400)
  assert.deepEqual(await (await client.request(linksPath, 'GET', token)).json(), { links: [] })
  assert.equal((await client.request('/v2/auth/logout', 'POST', token)).status, 204)
  assert.equal((await client.request(linkPath, 'PUT', token)).status, 401)
})

test('a slow list upload checks the binding at commit time even when a second device unlinks', async t => {
  const { open } = await fixture(t)
  const first = await open()
  const second = await open()
  const token = await first.register('shared-device')
  await first.request(linkPath, 'PUT', token)
  const body = JSON.stringify(list)
  const request = startRequest(first.base + listPath, { method: 'PUT', headers: {
    ...linkedOnly, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body), 'If-None-Match': '*'
  } })
  const started = once(first.server, 'request')
  const response = once(request, 'response')
  request.write(body.slice(0, 1))
  await started
  assert.equal((await second.request(linkPath, 'DELETE', token)).status, 200)
  request.end(body.slice(1))
  const [result] = await response
  result.resume()
  assert.equal(result.statusCode, 403)
  assert.equal((await first.request(listPath, 'GET', token)).status, 404)
  await second.request(linkPath, 'PUT', token)
  assert.equal((await first.request(listPath, 'PUT', token, list, { ...linkedOnly, 'If-None-Match': '*' })).status, 204)
})

test('two devices cannot exceed the link quota and repeating a link at capacity succeeds', async t => {
  const { open } = await fixture(t)
  const first = await open()
  const second = await open()
  const token = await first.register('quota-user')
  const path = id => linksPath + '/' + (BigInt(steamId) + BigInt(id))
  for (let id = 0; id < MAX_STEAM_LINKS - 1; id++) {
    const response = await first.request(path(id), 'PUT', token)
    assert.equal(response.status, 200)
    await response.arrayBuffer()
  }
  const results = await Promise.all([first.request(path(MAX_STEAM_LINKS), 'PUT', token),
    second.request(path(MAX_STEAM_LINKS + 1), 'PUT', token)])
  assert.deepEqual(results.map(r => r.status).sort(), [200, 429])
  const saved = await (await first.request(linkPath, 'PUT', token)).json()
  assert.equal(saved.links.length, MAX_STEAM_LINKS)
  assert.deepEqual(await (await second.request(linksPath, 'GET', token)).json(), saved)
  const one = saved.links[0]
  for (const invalid of [{ links: [one, one] }, { links: [{ ...one, linkedAt: 'bad' }] }, { links: [{ ...one, userId: 1 }] },
    { links: [{ ...one, steamId: 'invalid' }] }, { links: [], extra: 'unknown' }]) assert.throws(() => parseSteamLinks(invalid))
})

test('canonical registration, salting, per-device logout, session expiry and closed registration', async t => {
  const { directory, open } = await fixture(t)
  const client = await open()
  const a = await client.register(' Player０１ ')
  const b = await client.register('player02')
  assert.equal((await client.auth('register', 'PLAYER01')).status, 409)
  const login = await client.auth('login', 'Player01')
  assert.equal(login.status, 200)
  const second = await login.json()
  assert.equal(second.username, 'player01')
  assert.notEqual(second.token, a)
  assert.equal((await client.auth('login', 'player01', 'wrong password value')).status, 401)
  assert.equal((await client.auth('login', 'no-such-player', 'wrong password value')).status, 401)
  assert.equal((await client.request('/v2/auth/logout', 'POST', a, { otherDevice: true })).status, 400)
  assert.equal((await client.request('/v2/auth/logout', 'POST', a)).status, 204)
  assert.equal((await client.request('/v2/settings', 'GET', a)).status, 401)
  assert.equal((await client.request('/v2/settings', 'GET', second.token)).status, 404)
  await client.close()
  const db = new DatabaseSync(join(directory, 'accounts.sqlite'))
  const users = db.prepare('SELECT scheme, salt, verifier FROM toolbox_users ORDER BY username').all()
  assert.equal(users[0].scheme, 'scrypt-v1')
  assert.notDeepEqual(users[0].salt, users[1].salt)
  assert.notDeepEqual(users[0].verifier, users[1].verifier)
  db.prepare('UPDATE sessions SET expires=0 WHERE digest=?').run(createHash('sha256').update(second.token).digest())
  db.close()
  const closed = await open('closed')
  assert.equal((await closed.auth('register', 'player03')).status, 403)
  assert.equal((await closed.request('/v2/settings', 'GET', second.token)).status, 401)
  assert.equal((await closed.request('/v2/settings', 'GET', b)).status, 404)
  assert.equal((await closed.auth('login', 'PLAYER01')).status, 200)
})

test('account input and cloud schema reject unexpected fields, stale writes and oversized data', async t => {
  const { open } = await fixture(t)
  const client = await open()
  const route = '/v2/auth/register'
  assert.equal((await client.request(route)).status, 405)
  for (const bad of [{ username: 'ok-name', password, user_id: 1 }, { username: '__bad', password }, { username: 'good', password: 'tiny' },
    { username: 'good', password: 'unpaired-surrogate-\ud800' }])
    assert.equal((await client.request(route, 'POST', undefined, bad)).status, 400)
  assert.equal((await client.request(route, 'POST', undefined, '{}', { 'Content-Type': 'text/plain' })).status, 415)
  assert.equal((await client.request(route, 'POST', undefined, 'x'.repeat(2049))).status, 413)
  const token = await client.register('profile-test')
  for (const bad of [{ ...defaults, owner: 9 }, { ...defaults, theme: 'system' }, { ...defaults, version: 2 }, { ...defaults, energySavingEnabled: 1 }])
    assert.equal((await client.put('/v2/settings', token, bad)).status, 400)
  assert.equal((await client.put(listPath, token, { ...list, ownerSteamId: '90000000000000006' })).status, 400)
  assert.equal((await client.request('/v2/settings', 'PUT', token, defaults)).status, 428)
  const tag = (await client.put('/v2/settings', token, defaults)).headers.get('etag')
  const second = await open()
  const responses = await Promise.all([client.put('/v2/settings', token, { ...defaults, theme: 'light' }, tag),
    second.put('/v2/settings', token, { ...defaults, language: 'en' }, tag)])
  assert.deepEqual(responses.map(r => r.status).sort(), [204, 412])
})

test('authentication budgets survive restarts and do not trust forwarded client addresses', async t => {
  const { directory, open } = await fixture(t)
  const client = await open()
  await client.register('budget-user')
  await client.close()
  const db = new DatabaseSync(join(directory, 'accounts.sqlite'))
  const spend = db.prepare('INSERT OR REPLACE INTO auth_budgets(scope,used,expires) VALUES(?,?,?)')
  const hash = text => createHash('sha256').update(text).digest()
  const future = Date.now() + 600_000
  spend.run(hash('login-name/budget-user'), 11, future)
  spend.run(hash('registration-peer/127.0.0.1'), 10, future)
  db.close()
  const reopened = await open()
  const fail = await reopened.auth('login', 'budget-user', 'wrong test passphrase')
  assert.equal(fail.status, 401)
  assert.equal(await fail.text(), '')
  assert.equal((await reopened.auth('login', 'BUDGET-USER')).status, 429)
  assert.equal((await reopened.request('/v2/auth/register', 'POST', undefined, { username: 'next01', password },
    { 'X-Forwarded-For': '192.0.2.1' })).status, 429)
  await reopened.close()
  const again = await open()
  assert.equal((await again.auth('login', 'budget-user')).status, 429)
})

test('password verification bounds simultaneous memory work even for different users', async t => {
  const { directory } = await fixture(t)
  const store = openAccountStore(directory, 'open')
  try {
    const started = ['user-first', 'user-second'].map(username => store.authenticate('register', { username, password }, '127.0.0.1'))
    const limited = store.authenticate('register', { username: 'user-third', password }, '127.0.0.1')
    const results = await Promise.allSettled([...started, limited])
    assert.deepEqual(results.map(value => value.status), ['fulfilled', 'fulfilled', 'rejected'])
    assert.equal(results[2].reason.status, 429)
  } finally { store.close() }
})
