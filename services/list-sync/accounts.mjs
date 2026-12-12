import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { MAX_STEAM_LINKS, parseSteamLinks } from './schema.ts'

const derive = promisify(scrypt)
const hour = 60 * 60 * 1000
const sessionLifetime = 30 * 24 * hour
const digest = input => createHash('sha256').update(input).digest()
const randomToken = () => randomBytes(32).toString('base64url')

// Include the algorithm version in stored records so the verifier can evolve independently of user data.
const scryptOptions = { N: 2 ** 17, r: 8, p: 1, maxmem: 160 * 1024 * 1024 }
const dummySalt = randomBytes(16)
const dummyKey = randomBytes(32)

export class RequestError extends Error {
  constructor(status) {
    super('Request rejected')
    this.status = status
  }
}

function credentials(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 2
      || typeof value.username !== 'string' || typeof value.password !== 'string') throw new RequestError(400)
  const username = value.username.normalize('NFKC').trim().toLowerCase()
  const password = value.password
  if (!/^[\p{L}\p{N}][\p{L}\p{N}._-]{2,31}$/u.test(username)
      || [...password].length < 12 || [...password].length > 128 || /\p{Cs}/u.test(password) || Buffer.byteLength(password) > 512) throw new RequestError(400)
  return { username, password }
}

function transaction(db, action) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = action()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export function openAccountStore(directory, registration) {
  if (registration !== 'open' && registration !== 'closed') throw new Error('Invalid SYNC_REGISTRATION')
  const db = new DatabaseSync(join(directory, 'accounts.sqlite'))
  db.exec(`
    PRAGMA busy_timeout = 3000;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS toolbox_users (
      id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE, scheme TEXT NOT NULL, salt BLOB NOT NULL, verifier BLOB NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS sessions (
      digest BLOB PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES toolbox_users(id), expires INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id,expires);
    CREATE TABLE IF NOT EXISTS user_documents (
      user_id INTEGER NOT NULL REFERENCES toolbox_users(id), resource TEXT NOT NULL, etag TEXT NOT NULL, body TEXT NOT NULL,
      PRIMARY KEY(user_id,resource)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS steam_links (
      user_id INTEGER NOT NULL REFERENCES toolbox_users(id) ON DELETE CASCADE,
      steam_id TEXT NOT NULL CHECK(length(steam_id) = 17 AND steam_id NOT GLOB '*[^0-9]*'),
      linked_at TEXT NOT NULL,
      PRIMARY KEY(user_id,steam_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS auth_budgets (
      scope BLOB PRIMARY KEY, used INTEGER NOT NULL, expires INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS auth_budgets_expiry ON auth_budgets(expires);
  `)
  const spend = db.prepare(`INSERT INTO auth_budgets(scope,used,expires) VALUES(?,1,?)
    ON CONFLICT(scope) DO UPDATE SET used=auth_budgets.used+1 WHERE auth_budgets.used < ?`)
  const prune = db.prepare('DELETE FROM auth_budgets WHERE expires <= ?')
  const find = db.prepare('SELECT id,scheme,salt,verifier FROM toolbox_users WHERE username = ?')
  const current = db.prepare('SELECT user_id FROM sessions WHERE digest = ? AND expires > ?')
  const links = db.prepare('SELECT steam_id AS steamId, linked_at AS linkedAt FROM steam_links WHERE user_id = ? ORDER BY linked_at DESC, steam_id')
  const link = db.prepare('INSERT INTO steam_links(user_id,steam_id,linked_at) VALUES(?,?,?) ON CONFLICT(user_id,steam_id) DO NOTHING')
  const unlink = db.prepare('DELETE FROM steam_links WHERE user_id = ? AND steam_id = ?')
  const linkedProfile = db.prepare('SELECT 1 FROM steam_links WHERE user_id = ? AND steam_id = ?')
  let hashing = 0

  function principal(token) {
    if (typeof token !== 'string' || token.length !== 43) throw new RequestError(401)
    const row = current.get(digest(token), Date.now())
    if (!row) throw new RequestError(401)
    return row.user_id
  }

  function readLinks(user) {
    const rows = links.all(user)
    if (rows.length > MAX_STEAM_LINKS) throw new RequestError(429)
    return parseSteamLinks({ links: rows })
  }

  function documentOwner(token, resource, requireLink) {
    const user = principal(token)
    if (requireLink && !linkedProfile.get(user, resource)) throw new RequestError(403)
    return user
  }

  function reserve(kind, username, peer) {
    const now = Date.now()
    // Only the immediate peer is trusted; reverse proxies can impose additional per-client limits.
    const budgets = kind === 'register'
      ? [['registration-total', 48, hour], ['registration-peer/' + peer, 10, hour]]
      : [['login-total', 300, hour / 4], ['login-peer/' + peer, 60, hour / 4], ['login-name/' + username, 12, hour / 4]]
    transaction(db, () => {
      prune.run(now)
      for (const [key, limit, duration] of budgets) {
        if (!spend.run(digest(key), now + duration, limit).changes) throw new RequestError(429)
      }
    })
  }

  function issueSession(userId, username) {
    const token = randomToken()
    const expires = Date.now() + sessionLifetime
    db.prepare('DELETE FROM sessions WHERE expires <= ?').run(Date.now())
    db.prepare(`DELETE FROM sessions WHERE digest IN (SELECT digest FROM sessions WHERE user_id = ?
      ORDER BY expires DESC, rowid DESC LIMIT -1 OFFSET 15)`).run(userId)
    db.prepare('INSERT INTO sessions(digest,user_id,expires) VALUES(?,?,?)').run(digest(token), userId, expires)
    return { username, token, expiresAt: new Date(expires).toISOString() }
  }

  return {
    principal,
    async authenticate(kind, input, peer) {
      if (kind === 'register' && registration === 'closed') throw new RequestError(403)
      const { username, password } = credentials(input)
      if (hashing >= 2) throw new RequestError(429)
      reserve(kind, username, peer)
      const stored = kind === 'login' ? find.get(username) : null
      const salt = kind === 'register' ? randomBytes(16) : stored?.salt ?? dummySalt
      hashing++
      let verifier
      try { verifier = await derive(password, salt, 32, scryptOptions) } finally { hashing-- }
      try {
        if (kind === 'login') {
          const match = timingSafeEqual(stored?.verifier ?? dummyKey, verifier)
          if (!match || !stored || stored.scheme !== 'scrypt-v1') throw new RequestError(401)
          return transaction(db, () => issueSession(stored.id, username))
        }
        return transaction(db, () => {
          if (db.prepare('SELECT COUNT(*) AS total FROM toolbox_users').get().total >= 256) throw new RequestError(429)
          const result = db.prepare(`INSERT INTO toolbox_users(username,scheme,salt,verifier)
            VALUES(?,'scrypt-v1',?,?) ON CONFLICT(username) DO NOTHING`).run(username, salt, verifier)
          if (!result.changes) throw new RequestError(409)
          return issueSession(result.lastInsertRowid, username)
        })
      } finally { verifier.fill(0) }
    },
    logout(token) {
      principal(token)
      db.prepare('DELETE FROM sessions WHERE digest = ?').run(digest(token))
    },
    // Links organize one user's profiles. They confer no authentication or access to another user's documents.
    steamLinks(token) {
      return readLinks(principal(token))
    },
    setSteamLink(token, steamId, linked) {
      return transaction(db, () => {
        const user = principal(token)
        if (linked) link.run(user, steamId, new Date().toISOString())
        else unlink.run(user, steamId)
        return readLinks(user)
      })
    },
    read(token, resource, requireLink = false) {
      const read = () => db.prepare('SELECT body,etag FROM user_documents WHERE user_id = ? AND resource = ?')
        .get(documentOwner(token, resource, requireLink), resource)
      return requireLink ? transaction(db, read) : read()
    },
    write(token, resource, body, etag, previous, requireLink = false) {
      // Check revocation and apply the precondition inside one transaction after receiving the full body.
      return transaction(db, () => {
        const id = documentOwner(token, resource, requireLink)
        if (previous !== null) {
          return db.prepare('UPDATE user_documents SET body=?,etag=? WHERE user_id=? AND resource=? AND etag=?')
            .run(body, etag, id, resource, previous).changes
        }
        if (resource !== 'settings' && db.prepare("SELECT count(*) AS total FROM user_documents WHERE user_id=? AND resource <> 'settings'").get(id).total >= 64) {
          if (db.prepare('SELECT 1 FROM user_documents WHERE user_id=? AND resource=?').get(id, resource)) return 0
          throw new RequestError(429)
        }
        return db.prepare('INSERT INTO user_documents(user_id,resource,body,etag) VALUES(?,?,?,?) ON CONFLICT(user_id,resource) DO NOTHING')
          .run(id, resource, body, etag).changes
      })
    },
    close: () => db.close()
  }
}
