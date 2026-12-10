import { createServer, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readRemoteLists, writeRemoteLists } from '../src/main/services/list-sync-client'
import { MAX_LIST_BYTES, type ListSnapshot } from '../services/list-sync/schema'

const owner = '76561198000000001'
const document: ListSnapshot = { version: 1, ownerSteamId: owner, blacklist: ['76561198000000002'], groups: [] }
const token = 'fixture-only-'.repeat(4)
const etag = '"' + 'a'.repeat(64) + '"'
const local = { origin: 'http://127.0.0.1', token }

async function withServer(listener: RequestListener, run: (origin: string) => Promise<void>): Promise<void> {
  const server = createServer(listener)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  try {
    await run('http://127.0.0.1:' + (server.address() as AddressInfo).port)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('self-hosted list sync transport', () => {
  it('creates an absent snapshot and conditions further writes on the inspected revision', async () => {
    const writes: { create: string | undefined; match: string | undefined; data: unknown }[] = []
    await withServer(async (req, res) => {
      if (req.url !== '/v1/lists/' + owner || req.headers.authorization !== 'Bearer ' + token || req.headers.cookie) {
        res.writeHead(403).end()
        return
      }
      if (req.method === 'GET') {
        if (writes.length === 0) res.writeHead(404).end()
        else res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', ETag: etag }).end(JSON.stringify(document))
        return
      }
      let body = ''
      for await (const chunk of req) body += chunk.toString()
      if (writes.length && req.headers['if-match'] !== etag) {
        res.writeHead(412).end()
        return
      }
      writes.push({ create: req.headers['if-none-match'], match: req.headers['if-match'], data: JSON.parse(body) })
      res.writeHead(204, { ETag: etag }).end()
    }, async origin => {
      const connection = { origin, token }
      expect(await readRemoteLists(connection, owner)).toBeNull()
      expect(await writeRemoteLists(connection, document, null)).toBe(etag)
      expect(await readRemoteLists(connection, owner)).toEqual({ etag, document })
      await expect(writeRemoteLists(connection, document, null)).rejects.toMatchObject({ code: 'listSync.error.conflict' })
      expect(await writeRemoteLists(connection, document, etag)).toBe(etag)
      expect(writes).toEqual([{ create: '*', match: undefined, data: document }, { create: undefined, match: etag, data: document }])
    })
  })

  it('never follows a redirected read or write, including same-origin redirects', async () => {
    const received: string[] = []
    await withServer((req, res) => {
      received.push(req.url!)
      res.writeHead(307, { Location: '/unexpected-target' }).end()
    }, async origin => {
      await expect(readRemoteLists({ origin, token }, owner)).rejects.toMatchObject({ code: 'listSync.error.connection' })
      await expect(writeRemoteLists({ origin, token }, document, null)).rejects.toMatchObject({ code: 'listSync.error.uncertainWrite' })
    })
    expect(received).toEqual(['/v1/lists/' + owner, '/v1/lists/' + owner])
  })

  it('rejects an insecure or ambiguous destination, missing credentials, invalid identity or extra fields before sending', async () => {
    const request = vi.fn()
    vi.stubGlobal('fetch', request)
    for (const origin of ['http://example.invalid', 'http://127.1', 'http://2130706433', 'https://name:pwd@host', 'https://host/sub/..', 'https://host/?', 'https://host/#', 'file:///tmp']) {
      await expect(readRemoteLists({ origin, token }, owner)).rejects.toMatchObject({ code: 'listSync.error.origin' })
    }
    await expect(readRemoteLists({ ...local, token: 'short' }, owner)).rejects.toMatchObject({ code: 'listSync.error.token' })
    await expect(readRemoteLists(local, '../account')).rejects.toMatchObject({ code: 'listSync.error.owner' })
    await expect(writeRemoteLists(local, { ...document, extra: 'fixture only' } as ListSnapshot, null)).rejects.toMatchObject({ code: 'listSync.error.document' })
    await expect(writeRemoteLists(local, document, '*')).rejects.toMatchObject({ code: 'listSync.error.revision' })
    expect(request).not.toHaveBeenCalled()
  })

  it('rejects a mismatched account, unsupported body, and missing revision', async () => {
    const request = vi.fn()
    vi.stubGlobal('fetch', request)
    const headers = { ETag: etag, 'Content-Type': 'application/json' }
    request.mockResolvedValueOnce(new Response(JSON.stringify({ ...document, ownerSteamId: '76561198000000003' }), { headers }))
    await expect(readRemoteLists(local, owner)).rejects.toMatchObject({ code: 'listSync.error.document' })
    request.mockResolvedValueOnce(new Response('<html>private error</html>', { headers: { ETag: etag, 'Content-Type': 'text/html' } }))
    await expect(readRemoteLists(local, owner)).rejects.toMatchObject({ code: 'listSync.error.contentType' })
    request.mockResolvedValueOnce(new Response(JSON.stringify(document), { headers: { ...headers, ETag: 'W/' + etag } }))
    await expect(readRemoteLists(local, owner)).rejects.toMatchObject({ code: 'listSync.error.revision' })
    request.mockResolvedValueOnce(new Response(null, { status: 204 }))
    await expect(writeRemoteLists(local, document, null)).rejects.toMatchObject({ code: 'listSync.error.uncertainWrite' })
  })

  it('enforces the actual response byte limit even without Content-Length', async () => {
    const cancel = vi.fn()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(MAX_LIST_BYTES)); controller.enqueue(new Uint8Array(1)) }, cancel
    })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(stream, { headers: { ETag: etag, 'Content-Type': 'application/json' } })))
    await expect(readRemoteLists(local, owner)).rejects.toMatchObject({ code: 'listSync.error.tooLarge' })
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('times out a stalled body without exposing the remote payload or token', async () => {
    const timeout = AbortSignal.timeout.bind(AbortSignal)
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(70))
    await withServer((_req, res) => {
      res.writeHead(200, { ETag: etag, 'Content-Type': 'application/json' })
      res.write('sensitive test marker')
    }, async origin => {
      const error = await readRemoteLists({ origin, token }, owner).catch((reason: unknown) => reason)
      expect(error).toMatchObject({ code: 'listSync.error.connection' })
      expect(String(error)).not.toContain(token)
      expect(String(error)).not.toContain('sensitive test marker')
    })
  })
})
