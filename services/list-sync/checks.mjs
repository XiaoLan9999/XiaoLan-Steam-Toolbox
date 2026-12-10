import assert from 'node:assert/strict'
import { once } from 'node:events'
import { cp, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import './account-checks.mjs'
import { MAX_LIST_BYTES, MAX_LIST_IDS, parseListSnapshot } from './schema.ts'
import { createListServer } from './server.mjs'

const owner = '90000000000000001'
const other = '90000000000000002'
const member = '90000000000000111'
const token = 's'.repeat(64)
const original = { version: 1, ownerSteamId: owner, blacklist: [member], groups: [] }

async function fixture(t) {
  const stateDirectory = await mkdtemp(join(tmpdir(), 'list-sync-'))
  const servers = []
  t.after(async () => {
    for (const server of servers) {
      if (server.listening) await new Promise(resolve => server.close(resolve))
    }
    await rm(stateDirectory, { recursive: true, force: true })
  })
  async function open(directory = join(stateDirectory, 'current')) {
    const server = createListServer({ stateDirectory: directory, token })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    servers.push(server)
    const address = 'http://127.0.0.1:' + server.address().port
    const request = (method, id = owner, headers = {}, body) => fetch(address + '/v1/lists/' + id, {
      method,
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body, duplex: 'half' })
    })
    return {
      request,
      create: (document = original) => request('PUT', document.ownerSteamId, { 'If-None-Match': '*' }, JSON.stringify(document)),
      set: (document, etag) => request('PUT', document.ownerSteamId, { 'If-Match': etag }, JSON.stringify(document)),
      close: () => new Promise(resolve => server.close(resolve))
    }
  }
  return { open, stateDirectory, ...await open() }
}

test('authentication, first upload, repeat, restart and account scope', async t => {
  const first = await fixture(t)
  assert.equal((await first.request('GET', owner, { Authorization: 'Bearer wrong' })).status, 401)
  assert.equal((await first.request('GET')).status, 404)
  assert.equal((await first.request('PUT', owner, {}, JSON.stringify(original))).status, 428)
  const created = await first.create()
  assert.equal(created.status, 204)
  const etag = created.headers.get('ETag')
  assert.match(etag, /^"[a-f0-9]{64}"$/)
  assert.equal((await first.create()).status, 412)
  await first.close()
  const second = await first.open()
  const get = await second.request('GET')
  assert.equal(get.status, 200)
  assert.equal(get.headers.get('ETag'), etag)
  assert.deepEqual(await get.json(), original)
  assert.equal((await second.request('GET', other)).status, 404)
  assert.equal((await second.request('PUT', other, { 'If-None-Match': '*' }, JSON.stringify(original))).status, 400)
  assert.equal((await second.request('GET', other)).status, 404)
})

test('an offline state-directory backup restores on a new instance', async t => {
  const client = await fixture(t)
  const tag = (await client.create()).headers.get('ETag')
  await client.close()
  const restoredDirectory = join(client.stateDirectory, 'restored')
  await cp(join(client.stateDirectory, 'current'), restoredDirectory, { recursive: true })
  const restored = await client.open(restoredDirectory)
  const result = await restored.request('GET')
  assert.equal(result.headers.get('ETag'), tag)
  assert.deepEqual(await result.json(), original)
  assert.equal((await restored.set({ ...original, blacklist: [] }, tag)).status, 204)
  const initial = await client.open()
  assert.deepEqual(await (await initial.request('GET')).json(), original)
})

test('competing devices cannot overwrite stale revisions', async t => {
  const first = await fixture(t)
  const second = await first.open()
  const etag = (await first.create()).headers.get('ETag')
  const variants = ['one', 'two'].map(name => ({ ...original, groups: [{ name, color: '#123aBc', members: [member] }] }))
  const results = await Promise.all([first.set(variants[0], etag), second.set(variants[1], etag)])
  assert.deepEqual(results.map(r => r.status).sort(), [204, 412])
  const stored = await first.request('GET')
  assert.notEqual(stored.headers.get('ETag'), etag)
  assert.deepEqual(await stored.json(), variants[results.findIndex(r => r.status === 204)])
})

test('invalid, oversized and unknown fields leave existing content unchanged', async t => {
  const client = await fixture(t)
  const etag = (await client.create()).headers.get('ETag')
  const put = (body, headers) => client.request('PUT', owner, { 'If-Match': etag, ...headers }, body)
  assert.equal((await put('{"broken":')).status, 400)
  assert.equal((await put(Buffer.from([0xc3, 0x28]))).status, 400)
  assert.equal((await put(JSON.stringify({ ...original, password: 'fixture-only' }))).status, 400)
  assert.equal((await put('x'.repeat(MAX_LIST_BYTES + 1))).status, 413)
  async function* unbounded() {
    for (let index = 0; index < 17; index++) yield Buffer.alloc(65_536, 32)
  }
  assert.equal((await put(unbounded())).status, 413)
  assert.equal((await put('{}', { 'If-None-Match': '*' })).status, 400)
  assert.equal((await put('{}', { 'If-Match': '*' })).status, 400)
  assert.equal((await put('{}', { 'Content-Type': 'text/plain' })).status, 415)
  const stored = await client.request('GET')
  assert.equal(stored.headers.get('ETag'), etag)
  assert.deepEqual(await stored.json(), original)
})

test('wire schema accepts only explicitly supported named groups and individual IDs', () => {
  const group = { name: '白名单', color: '#00ABcd', members: [member] }
  const populated = { ...original, groups: [group] }
  assert.deepEqual(parseListSnapshot(populated, owner), populated)
  for (const patch of [
    { groups: [{ ...group, note: 'unexpected' }] },
    { groups: [{ ...group, name: '\u0000' }] },
    { groups: [{ ...group, name: ' blank ' }] },
    { groups: [{ ...group, color: '#transparent' }] },
    { groups: [{ ...group, name: 'A' }, { ...group, name: 'a' }] },
    { groups: [{ ...group, members: [member, member] }] },
    { blacklist: ['1'] }, { blacklist: [member, member] },
    { blacklist: Array(MAX_LIST_IDS + 1).fill(member) }, { version: 2 }
  ]) assert.throws(() => parseListSnapshot({ ...populated, ...patch }, owner))
  assert.throws(() => parseListSnapshot(populated, other))
})
