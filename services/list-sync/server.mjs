import { createHash, timingSafeEqual } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { MAX_LIST_BYTES, parseListSnapshot } from './schema.ts'

const hash = value => createHash('sha256').update(value).digest()
const validToken = value => typeof value === 'string' && /^[A-Za-z0-9_-]{32,256}$/.test(value)
const strongTag = /^"[a-f0-9]{64}"$/

class RequestError extends Error {
  constructor(status) {
    super('Request rejected')
    this.status = status
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let bytes = 0
    const chunks = []
    const collect = chunk => {
      bytes += chunk.length
      if (bytes <= MAX_LIST_BYTES) chunks.push(chunk)
      else {
        req.off('data', collect)
        chunks.length = 0
        reject(new RequestError(413))
      }
    }
    req.on('data', collect)
    req.on('end', () => {
      if (bytes <= MAX_LIST_BYTES) resolve(Buffer.concat(chunks, bytes))
    })
    req.on('error', () => reject(new RequestError(400)))
  })
}

function snapshotForWire(bytes, owner) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return JSON.stringify(parseListSnapshot(JSON.parse(text), owner))
  } catch {
    throw new RequestError(400)
  }
}

export function createListServer({ stateDirectory, token }) {
  if (!validToken(token)) throw new Error('Set SYNC_TOKEN to 32–256 base64url characters')
  const tokenHash = hash(token)
  mkdirSync(stateDirectory, { recursive: true, mode: 0o700 })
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
      const auth = /^Bearer ([A-Za-z0-9_-]{32,256})$/i.exec(req.headers.authorization ?? '')
      if (!auth || !timingSafeEqual(hash(auth[1]), tokenHash)) {
        res.setHeader('WWW-Authenticate', 'Bearer')
        throw new RequestError(401)
      }
      const owner = /^\/v1\/lists\/([0-9]{17})$/.exec(req.url)?.[1]
      if (!owner) throw new RequestError(404)
      if (req.method === 'GET') {
        const row = select.get(owner)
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
      if (!/^application\/json\s*(;\s*charset\s*=\s*utf-8\s*)?$/i.test(req.headers['content-type'] ?? '')
          || req.headers['content-encoding']) throw new RequestError(415)
      if (Number(req.headers['content-length']) > MAX_LIST_BYTES) throw new RequestError(413)
      const body = snapshotForWire(await readBody(req), owner)
      const etag = '"' + hash(body).toString('hex') + '"'
      // One conditional SQLite statement covers comparison and commit, including racing connections.
      const result = absent === '*' ? insert.run(body, etag, owner) : update.run(body, etag, owner, expected)
      if (result.changes === 0) throw new RequestError(412)
      res.writeHead(204, { ETag: etag })
      res.end()
    } catch (error) {
      res.writeHead(error instanceof RequestError ? error.status : 500, { Connection: 'close' })
      res.end()
    }
  })
  server.maxConnections = 80
  server.on('close', () => db.close())
  return server
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077)
  const host = process.env.SYNC_HOST ?? '127.0.0.1'
  const port = Number(process.env.SYNC_PORT ?? 47281)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid SYNC_PORT')
  const server = createListServer({ stateDirectory: process.env.SYNC_DATA ?? './state', token: process.env.SYNC_TOKEN })
  server.listen(port, host, () => console.log('List sync server ready'))
  process.once('SIGTERM', () => server.close())
  process.once('SIGINT', () => server.close())
}
