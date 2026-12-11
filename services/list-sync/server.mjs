import { createHash, timingSafeEqual } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { MAX_LIST_BYTES, parseListSnapshot, parseCloudSettings } from './schema.ts'
import { openAccountStore, RequestError } from './accounts.mjs'

const hash = value => createHash('sha256').update(value).digest()
const validToken = value => typeof value === 'string' && /^[A-Za-z0-9_-]{32,256}$/.test(value)
const strongTag = /^"[a-f0-9]{64}"$/

function readBody(req, limit) {
  if (!/^application\/json\s*(;\s*charset\s*=\s*utf-8\s*)?$/i.test(req.headers['content-type'] ?? '')
      || req.headers['content-encoding']) throw new RequestError(415)
  if (Number(req.headers['content-length']) > limit) throw new RequestError(413)
  return new Promise((resolve, reject) => {
    let bytes = 0
    const chunks = []
    const collect = chunk => {
      bytes += chunk.length
      if (bytes <= limit) chunks.push(chunk)
      else {
        req.off('data', collect)
        chunks.length = 0
        reject(new RequestError(413))
      }
    }
    req.on('data', collect)
    req.on('end', () => {
      if (bytes <= limit) resolve(Buffer.concat(chunks, bytes))
    })
    req.on('error', () => reject(new RequestError(400)))
  })
}

function json(bytes, validate) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return validate(JSON.parse(text))
  } catch {
    throw new RequestError(400)
  }
}

export function createListServer({ stateDirectory, token, registration = 'open' }) {
  if (token && !validToken(token)) throw new Error('Set SYNC_TOKEN to 32–256 base64url characters')
  const tokenHash = token ? hash(token) : null
  mkdirSync(stateDirectory, { recursive: true, mode: 0o700 })
  const accounts = openAccountStore(stateDirectory, registration)
  const db = new DatabaseSync(join(stateDirectory, 'lists.sqlite'))
  db.exec(`
    PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS snapshots (
      owner TEXT PRIMARY KEY,
      etag TEXT NOT NULL,
      body TEXT NOT NULL
    ) STRICT;`)
  const select = db.prepare('SELECT body, etag FROM snapshots WHERE owner = ?')
  const insert = db.prepare('INSERT INTO snapshots (body, etag, owner) VALUES (?, ?, ?) ON CONFLICT(owner) DO NOTHING')
  const update = db.prepare('UPDATE snapshots SET body = ?, etag = ? WHERE owner = ? AND etag = ?')

  const server = createServer({
    maxHeaderSize: 8192, requestTimeout: 15_000, headersTimeout: 8_000, connectionsCheckingInterval: 1000
  }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    try {
      const bearer = /^Bearer ([A-Za-z0-9_-]{32,256})$/i.exec(req.headers.authorization ?? '')?.[1]
      const endpoint = /^\/v2\/auth\/(register|login|logout)$/.exec(req.url)?.[1]
      if (endpoint) {
        if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); throw new RequestError(405) }
        if (endpoint === 'logout') {
          if (Number(req.headers['content-length'] ?? 0) !== 0 || req.headers['transfer-encoding']) throw new RequestError(400)
          accounts.logout(bearer)
          res.writeHead(204)
          res.end()
        } else {
          const body = json(await readBody(req, 2048), value => value)
          const result = await accounts.authenticate(endpoint, body, req.socket.remoteAddress ?? '')
          res.writeHead(endpoint === 'register' ? 201 : 200, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify(result))
        }
        return
      }
      const isAccount = req.url.startsWith('/v2/')
      let resource
      if (isAccount) {
        accounts.principal(bearer)
        const link = /^\/v2\/steam-links(?:\/([0-9]{17}))?$/.exec(req.url)
        if (link) {
          const steamId = link[1]
          if (steamId ? req.method !== 'PUT' && req.method !== 'DELETE' : req.method !== 'GET') {
            res.setHeader('Allow', steamId ? 'PUT, DELETE' : 'GET')
            throw new RequestError(405)
          }
          if (Number(req.headers['content-length'] ?? 0) !== 0 || req.headers['transfer-encoding'] || req.headers['content-encoding'])
            throw new RequestError(400)
          const result = steamId ? accounts.setSteamLink(bearer, steamId, req.method === 'PUT') : accounts.steamLinks(bearer)
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify(result))
          return
        }
        resource = req.url === '/v2/settings' ? 'settings' : /^\/v2\/lists\/([0-9]{17})$/.exec(req.url)?.[1]
      } else {
        if (!tokenHash || !bearer || !timingSafeEqual(hash(bearer), tokenHash)) throw new RequestError(401)
        resource = /^\/v1\/lists\/([0-9]{17})$/.exec(req.url)?.[1]
      }
      if (!resource) throw new RequestError(404)
      const linkHeader = req.headers['x-toolbox-require-link']
      const requireLink = isAccount && resource !== 'settings' && linkHeader !== undefined
      if (requireLink && linkHeader !== '1') throw new RequestError(400)
      if (req.method === 'GET') {
        const row = isAccount ? accounts.read(bearer, resource, requireLink) : select.get(resource)
        if (!row) throw new RequestError(404)
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', ETag: row.etag })
        res.end(row.body)
        return
      }
      if (req.method !== 'PUT') {
        res.setHeader('Allow', 'GET, PUT')
        throw new RequestError(405)
      }

      const expected = req.headers['if-match']
      const absent = req.headers['if-none-match']
      if (expected === undefined && absent === undefined) throw new RequestError(428)
      if (absent === undefined ? !strongTag.test(expected) : absent !== '*' || expected !== undefined) {
        throw new RequestError(400)
      }
      const settings = resource === 'settings'
      const body = JSON.stringify(json(await readBody(req, settings ? 2048 : MAX_LIST_BYTES),
        settings ? parseCloudSettings : value => parseListSnapshot(value, resource)))
      const etag = '"' + hash(body).toString('hex') + '"'
      // One conditional SQLite statement covers comparison and commit, including racing connections.
      const changes = isAccount ? accounts.write(bearer, resource, body, etag, expected ?? null, requireLink)
        : (absent === '*' ? insert.run(body, etag, resource) : update.run(body, etag, resource, expected)).changes
      if (changes === 0) throw new RequestError(412)
      res.writeHead(204, { ETag: etag })
      res.end()
    } catch (error) {
      if (error instanceof RequestError && error.status === 401) res.setHeader('WWW-Authenticate', 'Bearer')
      res.writeHead(error instanceof RequestError ? error.status : 500, { Connection: 'close' })
      res.end()
    }
  })
  server.maxConnections = 80
  server.on('close', () => { db.close(); accounts.close() })
  return server
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077)
  const host = process.env.SYNC_HOST ?? '127.0.0.1'
  const port = Number(process.env.SYNC_PORT ?? 47281)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid SYNC_PORT')
  const server = createListServer({ stateDirectory: process.env.SYNC_DATA ?? './state', token: process.env.SYNC_TOKEN,
    registration: process.env.SYNC_REGISTRATION })
  server.listen(port, host, () => console.log('List sync server ready'))
  process.once('SIGTERM', () => server.close())
  process.once('SIGINT', () => server.close())
}
