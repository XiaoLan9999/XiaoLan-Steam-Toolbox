import { describe, expect, it, vi } from 'vitest'
import { createSteamCachedSwitchRuntime } from '../src/main/steam-cached-switch-runtime'

const host = 'D:\\Fixture\\steam-switch\\steam-switch-host-x64.exe'
const root = 'D:\\Synthetic Steam'
function fixture() {
  const run = vi.fn(async (_file: string, _args: string[], _input?: string) => JSON.stringify({ root, stopped: true }))
  return { run, runtime: createSteamCachedSwitchRuntime(host, { platform: 'win32', run }) }
}

describe('direct Steam client control without real process or registry access', () => {
  it('starts one host immediately with only a pinned root, or the installed root for first use', async () => {
    const f = fixture()
    const stop = f.runtime.stopClient(root)
    expect(f.run).toHaveBeenCalledExactlyOnceWith(host, ['stop', root], undefined)
    expect(await stop).toEqual({ root, stopped: true })
    f.run.mockResolvedValueOnce(JSON.stringify({ root, stopped: false }))
    expect(await f.runtime.stopClient()).toEqual({ root, stopped: false })
    expect(f.run).toHaveBeenLastCalledWith(host, ['stop'], undefined)
  })
  it.each(['relative', '\\\\server\\Steam', '\\Steam', 'D:\\Steam\0bad', 'C:\\Steam:stream'])('rejects an invalid installation %s', async value => {
    const f = fixture()
    await expect(f.runtime.stopClient(value)).rejects.toMatchObject({ code: 'STEAM_CACHE_CLIENT_CHANGED' })
    expect(f.run).not.toHaveBeenCalled()
  })
  it('never falls back to killing by name on invalid platform, host or reply', async () => {
    const { run, runtime } = fixture()
    await expect(createSteamCachedSwitchRuntime(host, { platform: 'linux', run }).stopClient()).rejects.toThrow()
    await expect(createSteamCachedSwitchRuntime('steam-switch-host-x64.exe', { platform: 'win32', run }).stopClient()).rejects.toThrow()
    expect(run).not.toHaveBeenCalled()
    run.mockResolvedValueOnce(JSON.stringify({ root: 'D:\\Other', stopped: true }))
    await expect(runtime.stopClient(root)).rejects.toMatchObject({ code: 'STEAM_CACHE_CLIENT_CHANGED' })
    run.mockResolvedValueOnce(JSON.stringify({ root, stopped: 'false' }))
    await expect(runtime.stopClient(root)).rejects.toMatchObject({ code: 'STEAM_CACHE_EXIT_UNCONFIRMED' })
    expect(run).toHaveBeenCalledTimes(2)
  })
  it.each([[2, 'STEAM_CACHE_CLIENT_CHANGED'], [3, 'STEAM_CACHE_EXIT_UNCONFIRMED'],
    ['ENOENT', 'STEAM_CACHE_UNAVAILABLE'], [null, 'STEAM_CACHE_EXIT_UNCONFIRMED']])('maps host failure %s without leaking detail', async (code, message) => {
    const f = fixture()
    f.run.mockRejectedValueOnce(Object.assign(new Error('private fixture'), { code }))
    await expect(f.runtime.stopClient(root)).rejects.toMatchObject({ code: message, message })
    expect(f.run).toHaveBeenCalledOnce()
  })
  it('requires an explicit response for exit and selector checks', async () => {
    const { runtime, run } = fixture()
    run.mockResolvedValueOnce('{"running":false}').mockResolvedValueOnce('{}').mockResolvedValueOnce('not json')
    expect(await runtime.isRunning()).toBe(false)
    await expect(runtime.isRunning()).rejects.toMatchObject({ code: 'STEAM_CACHE_UNAVAILABLE' })
    await expect(runtime.readAutoLogin()).rejects.toMatchObject({ code: 'STEAM_CACHE_UNAVAILABLE' })
  })
  it('accepts only the installed client path and preserves absent and empty login values', async () => {
    const { runtime, run } = fixture()
    run.mockResolvedValueOnce(JSON.stringify({ value: root + '\\steam.exe' }))
    expect(await runtime.getSteamPath()).toBe(root)
    run.mockResolvedValueOnce(JSON.stringify({ value: root + '\\other.exe' }))
    await expect(runtime.getSteamPath()).rejects.toThrow()
    for (const value of [null, '', 'fixture_name']) {
      run.mockResolvedValueOnce(JSON.stringify({ value }))
      expect(await runtime.readAutoLogin()).toBe(value)
      run.mockResolvedValueOnce('{}')
      await runtime.writeAutoLogin(value)
      expect(run).toHaveBeenLastCalledWith(host, ['write'], value === null ? '-' : Buffer.from(value).toString('base64'))
    }
  })
  it.each(['x\ncommand', 'x\rcommand', 'x\0bad', 'a'.repeat(257)])('rejects unsafe selector data', async value => {
    const { runtime, run } = fixture()
    await expect(runtime.writeAutoLogin(value)).rejects.toThrow()
    expect(run).not.toHaveBeenCalled()
    run.mockResolvedValueOnce(JSON.stringify({ value }))
    await expect(runtime.readAutoLogin()).rejects.toThrow()
  })
})
