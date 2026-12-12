import { XMLParser, XMLValidator } from 'fast-xml-parser'

export type LocalAppPlayingPresence = { inGame: true; appId: number | null } | { inGame: false }
const maxProfileBytes = 128 * 1024

async function readProfile(response: Response, signal: AbortSignal): Promise<string | null> {
  if (!response.body) return null
  const reader = response.body.getReader()
  const cancel = (): void => { void reader.cancel().catch(() => undefined) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    const chunks: Uint8Array[] = []
    let size = 0
    while (!signal.aborted) {
      const { done, value } = await reader.read()
      if (done) return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))
      size += value.byteLength
      if (size > maxProfileBytes) return null
      chunks.push(value)
    }
    return null
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
    reader.releaseLock()
  }
}

async function requestPresence(steamId: string, signal: AbortSignal, fetchImpl: typeof fetch): Promise<LocalAppPlayingPresence> {
  const url = `https://steamcommunity.com/profiles/${steamId}/?xml=1`
  const response = await fetchImpl(url, {
    method: 'GET', credentials: 'omit', redirect: 'error', cache: 'no-store', signal,
    headers: { Accept: 'application/xml' }
  })
  if (signal.aborted || response.status !== 200 || response.redirected || (response.url && response.url !== url) ||
      Number(response.headers.get('content-length')) > maxProfileBytes) {
    void response.body?.cancel().catch(() => undefined)
    return { inGame: false }
  }
  const xml = await readProfile(response, signal)
  if (signal.aborted || !xml || /<!DOCTYPE/i.test(xml) || XMLValidator.validate(xml) !== true) return { inGame: false }
  const profile = new XMLParser({ processEntities: false, parseTagValue: false, trimValues: true }).parse(xml)?.profile
  if (!profile || profile.steamID64 !== steamId || profile.onlineState !== 'in-game' ||
      (profile.privacyState !== undefined && profile.privacyState !== 'public') ||
      (profile.visibilityState !== undefined && profile.visibilityState !== '3')) return { inGame: false }
  const link = profile.inGameInfo?.gameLink
  const match = typeof link === 'string' && /^https?:\/\/(?:steamcommunity\.com|store\.steampowered\.com)\/app\/([1-9]\d{0,9})\/?$/.exec(link)
  const appId = match ? Number(match[1]) : null
  return { inGame: true, appId: appId !== null && appId <= 0xffffffff ? appId : null }
}

/** Public activity can establish a conflict. An absent or hidden game is never proof that the account is free. */
export async function readLocalAppPlayingPresence(steamId: string, signal?: AbortSignal, fetchImpl: typeof fetch = fetch): Promise<LocalAppPlayingPresence> {
  if (!/^\d{17}$/.test(steamId) || signal?.aborted) return { inGame: false }
  const deadline = new AbortController()
  const requestSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal
  const timer = setTimeout(() => deadline.abort(), 4000)
  timer.unref()
  let onAbort!: () => void
  const aborted = new Promise<LocalAppPlayingPresence>(resolve => {
    onAbort = () => resolve({ inGame: false })
    requestSignal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([requestPresence(steamId, requestSignal, fetchImpl), aborted])
  } catch {
    return { inGame: false }
  } finally {
    clearTimeout(timer)
    requestSignal.removeEventListener('abort', onAbort)
  }
}
