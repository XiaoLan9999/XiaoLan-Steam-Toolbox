import { isListSteamId, MAX_LIST_BYTES, parseListSnapshot, type ListSnapshot } from '../../../services/list-sync/schema'
import { DomainError } from '../../shared/domain'

export interface ListSyncConnection {
  origin: string
  token: string
}

const revisionPattern = /^"[a-f0-9]{64}"$/
const messages = {
  origin: '请输入同步服务的 HTTPS 根地址。本机测试可使用 http://127.0.0.1。',
  owner: '请选择有效的 Steam 账号。',
  token: '同步密钥格式无效，请使用服务端配置的密钥。',
  revision: '名单版本无效，请重新检查服务端名单。',
  auth: '同步服务拒绝访问，请核对同步密钥。',
  conflict: '服务端名单版本已变化，请重新检查名单后再同步。',
  tooLarge: '名单超过同步大小限制。',
  server: '同步服务返回了意外状态，请重新检查服务端名单。',
  connection: '同步连接中断或超时。请检查服务地址和 HTTPS，再重新检查服务端名单。',
  uncertainWrite: '无法确认服务端是否已保存。请重新检查服务端名单后再上传。',
  contentType: '服务端未返回 JSON 名单，请核对服务地址。',
  document: '名单格式或所属账号不正确。'
}

function syncError(reason: keyof typeof messages): DomainError {
  return new DomainError('listSync.error.' + reason, messages[reason])
}

function listEndpoint(origin: string, ownerSteamId: string): URL {
  // Validate the entered authority before URL normalization (e.g. 127.1 or a path with /..).
  const authority = typeof origin === 'string' && /^https?:\/\/(\[[^\]]+\]|[^\s:/?#@\\%]+)(?::\d+)?\/?$/i.exec(origin)
  let url: URL
  try {
    if (!authority) throw new Error()
    url = new URL(origin)
    if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(authority[1]!.toLowerCase())) throw new Error()
  } catch {
    throw syncError('origin')
  }
  if (!isListSteamId(ownerSteamId)) throw syncError('owner')
  return new URL('/v1/lists/' + ownerSteamId, url)
}

function requestHeaders(token: string): Headers {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{32,256}$/.test(token)) {
    throw syncError('token')
  }
  return new Headers({ Accept: 'application/json', Authorization: 'Bearer ' + token })
}

function revision(response: Response, invalid: 'revision' | 'uncertainWrite' = 'revision'): string {
  const etag = response.headers.get('etag')
  if (!etag || !revisionPattern.test(etag)) throw syncError(invalid)
  return etag
}

function statusError(status: number): Error {
  if (status === 401 || status === 403) return syncError('auth')
  if ([409, 412, 428].includes(status)) return syncError('conflict')
  if (status === 413) return syncError('tooLarge')
  return syncError('server')
}

async function send(url: URL, options: RequestInit): Promise<Response> {
  try {
    return await fetch(url, {
      ...options, redirect: 'error', credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(15_000)
    })
  } catch {
    throw syncError(options.method === 'PUT' ? 'uncertainWrite' : 'connection')
  }
}

async function readDocument(response: Response, ownerSteamId: string): Promise<ListSnapshot> {
  if (response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json' || !response.body) {
    throw syncError('contentType')
  }
  if (Number(response.headers.get('content-length')) > MAX_LIST_BYTES) throw syncError('tooLarge')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const chunk = await reader.read().catch(() => { throw syncError('connection') })
      if (chunk.done) break
      total += chunk.value.byteLength
      if (total > MAX_LIST_BYTES) throw syncError('tooLarge')
      chunks.push(chunk.value)
    }
  } finally {
    reader.releaseLock()
  }
  try {
    const json = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total))
    return parseListSnapshot(JSON.parse(json), ownerSteamId)
  } catch {
    throw syncError('document')
  }
}

export async function readRemoteLists(connection: ListSyncConnection, ownerSteamId: string): Promise<{ etag: string; document: ListSnapshot } | null> {
  const url = listEndpoint(connection.origin, ownerSteamId)
  const response = await send(url, { method: 'GET', headers: requestHeaders(connection.token) })
  try {
    if (response.status === 404) return null
    if (response.status !== 200) throw statusError(response.status)
    return { etag: revision(response), document: await readDocument(response, ownerSteamId) }
  } finally {
    void response.body?.cancel().catch(() => undefined)
  }
}

export async function writeRemoteLists(connection: ListSyncConnection, document: ListSnapshot, expectedEtag: string | null): Promise<string> {
  const url = listEndpoint(connection.origin, document.ownerSteamId)
  let body: string
  try { body = JSON.stringify(parseListSnapshot(document, document.ownerSteamId)) } catch { throw syncError('document') }
  if (Buffer.byteLength(body) > MAX_LIST_BYTES) throw syncError('tooLarge')
  const headers = requestHeaders(connection.token)
  headers.set('Content-Type', 'application/json')
  if (expectedEtag === null) headers.set('If-None-Match', '*')
  else {
    if (typeof expectedEtag !== 'string' || !revisionPattern.test(expectedEtag)) throw syncError('revision')
    headers.set('If-Match', expectedEtag)
  }
  const response = await send(url, { method: 'PUT', headers, body })
  try {
    if (response.status !== 204) throw statusError(response.status)
    return revision(response, 'uncertainWrite')
  } finally {
    void response.body?.cancel().catch(() => undefined)
  }
}
