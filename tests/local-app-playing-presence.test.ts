import { afterEach, describe, expect, it, vi } from 'vitest'
import { readLocalAppPlayingPresence } from '../src/main/local-app-playing-presence'

const account = '76561198000000001'
const url = `https://steamcommunity.com/profiles/${account}/?xml=1`
const profile = `<profile><steamID64>${account}</steamID64><privacyState>public</privacyState><visibilityState>3</visibilityState><onlineState><![CDATA[in-game]]></onlineState></profile>`
const reply = (value: string) => vi.fn<typeof fetch>().mockResolvedValue(new Response(value))

describe('public playing presence before a local AppID launch', () => {
  afterEach(() => vi.useRealTimers())

  it('recognizes a matching public game without credentials, redirects or cached presence', async () => {
    const fetchImpl = reply(profile)
    expect(await readLocalAppPlayingPresence(account, undefined, fetchImpl)).toEqual({ inGame: true, appId: null })
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(url, {
      method: 'GET', credentials: 'omit', redirect: 'error', cache: 'no-store', signal: expect.any(AbortSignal),
      headers: { Accept: 'application/xml' }
    })
  })

  it.each([
    profile.replace(account, '76561198000000002'), profile.replace('public', 'private'),
    profile.replace('<visibilityState>3', '<visibilityState>1'), profile.replace('in-game', 'online'),
    profile.replace('in-game', 'offline'), profile.replace(`<steamID64>${account}</steamID64>`, ''),
    profile.replace('</profile>', '<onlineState>offline</onlineState></profile>'), '<profile>',
    '<html><body>Login</body></html>', '<!DOCTYPE profile>' + profile
  ])('treats ambiguous, private and invalid responses as unknown', async value => {
    expect(await readLocalAppPlayingPresence(account, undefined, reply(value))).toEqual({ inGame: false })
  })

  it.each([
    ['https://steamcommunity.com/app/730', 730], ['https://store.steampowered.com/app/570/', 570],
    ['https://steamcommunity.com.evil.invalid/app/730', null], ['https://steamcommunity.com/app/730?other=1', null],
    ['https://steamcommunity.com/app/4294967296', null], ['steam://run/730', null]
  ] as const)('associates activity only with an exact official app link %s', async (link, appId) => {
    const xml = profile.replace('</profile>', `<inGameInfo><gameLink>${link}</gameLink></inGameInfo></profile>`)
    expect(await readLocalAppPlayingPresence(account, undefined, reply(xml))).toEqual({ inGame: true, appId })
  })

  it('does not fetch for invalid identities or a cancelled launch', async () => {
    const fetchImpl = reply(profile)
    expect(await readLocalAppPlayingPresence(account + '/foo', undefined, fetchImpl)).toEqual({ inGame: false })
    expect(await readLocalAppPlayingPresence(account, AbortSignal.abort(), fetchImpl)).toEqual({ inGame: false })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('ignores non-success and unexpected response URLs', async () => {
    const redirected = new Response(profile)
    Object.defineProperty(redirected, 'url', { value: 'https://example.invalid/' })
    for (const response of [redirected, new Response(profile, { status: 429 })]) {
      expect(await readLocalAppPlayingPresence(account, undefined, async () => response)).toEqual({ inGame: false })
    }
  })

  it('bounds both declared and streamed response bytes', async () => {
    for (const headers of [{ 'content-length': '999999' }, undefined]) {
      const cancelled = vi.fn()
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) { controller.enqueue(new Uint8Array(16 * 1024)) }, cancel: cancelled
      })
      const response = new Response(stream, { headers })
      expect(await readLocalAppPlayingPresence(account, undefined, async () => response)).toEqual({ inGame: false })
      expect(cancelled).toHaveBeenCalledOnce()
    }
  })

  it('returns unknown when the deadline passes even if the transport is unresponsive', async () => {
    vi.useFakeTimers()
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(() => new Promise(() => {}))
    const result = readLocalAppPlayingPresence(account, undefined, fetchImpl)
    await vi.advanceTimersByTimeAsync(4000)
    expect(await result).toEqual({ inGame: false })
    expect(fetchImpl.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
  })

  it('cancels a stalled response stream when the launch is cancelled', async () => {
    const cancelled = vi.fn()
    const control = new AbortController()
    let opened!: () => void
    const reading = new Promise<void>(resolve => { opened = resolve })
    const stream = new ReadableStream<Uint8Array>({ pull() { opened() }, cancel: cancelled }, { highWaterMark: 0 })
    const result = readLocalAppPlayingPresence(account, control.signal, async () => new Response(stream))
    await reading
    control.abort()
    expect(await result).toEqual({ inGame: false })
    expect(cancelled).toHaveBeenCalledOnce()
  })
})
