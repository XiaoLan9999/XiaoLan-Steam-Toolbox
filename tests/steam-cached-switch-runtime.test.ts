import { describe, expect, it, vi } from 'vitest'
import { win32 as path } from 'node:path'
import { createSteamCachedSwitchRuntime } from '../src/main/steam-cached-switch-runtime'

const root = 'D:\\Synthetic Steam'
const exe = path.join(root, 'steam.exe')
const none = 'INFO: No tasks are running which match the specified criteria.\r\n'
const client = '"steam.exe","123","Console","1","10K"'
const helper = '"steamwebhelper.exe","124","Console","1","10K"'
const row = (name: string, value: string) => '\r\nHKEY_CURRENT_USER\\Software\\Valve\\Steam\r\n    ' + name + '    REG_SZ    ' + value + '\r\n\r\n'

function fixture(...snapshots: string[]) {
  let clock = 0
  const trace: string[] = []
  const run = vi.fn(async (file: string, args: string[], _input?: string) => {
    const binary = path.basename(file)
    trace.push(binary)
    if (binary === 'tasklist.exe') return snapshots.length > 1 ? snapshots.shift()! : snapshots[0] ?? none
    if (binary === 'reg.exe') return row(args[3]!, args[3] === 'SteamExe' ? exe : 'fixture')
    if (binary === 'powershell.exe' && args.at(-1)!.includes('SetValue')) return 'OK'
    throw new Error('unexpected external operation')
  })
  const requestExit = vi.fn(async (_exe: string) => { trace.push('exit') })
  const sleep = vi.fn(async (ms: number) => { clock += ms })
  const verify = vi.fn(async (_file: string, _digest?: string) => { trace.push('image') })
  const deps = { platform: 'win32' as const, run, requestExit, sleep, verify, now: () => clock }
  return { ...deps, runtime: createSteamCachedSwitchRuntime(deps), trace }
}

describe('Steam client owns its shutdown', () => {
  it('starts both lookups immediately, requests exit once and waits for the last web helper', async () => {
    const f = fixture(client + '\r\n' + helper, client, helper, none)
    const stopping = f.runtime.stopClient(root, 'fixture-hash')
    expect(f.trace).toEqual(['reg.exe', 'tasklist.exe'])
    expect(await stopping).toEqual({ root, stopped: true })
    expect(f.verify).toHaveBeenCalledExactlyOnceWith(exe, 'fixture-hash')
    expect(f.requestExit).toHaveBeenCalledExactlyOnceWith(exe)
    expect(f.trace).toEqual(['reg.exe', 'tasklist.exe', 'image', 'exit', 'tasklist.exe', 'tasklist.exe', 'tasklist.exe'])
    expect(f.now()).toBeLessThan(200)
    for (const [file, args] of f.run.mock.calls) {
      expect(path.isAbsolute(file)).toBe(true)
      expect(args).toEqual(path.basename(file) === 'reg.exe' ? ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'SteamExe']
        : ['/FI', 'IMAGENAME eq steam*', '/FO', 'CSV', '/NH'])
    }
  })
  it.each([none, '信息: 没有运行的任务匹配指定标准。', '"steamservice.exe","32","Services","0","80K"'])(
    'does not start Steam to stop an idle client', async snapshot => {
      const f = fixture(snapshot)
      expect(await f.runtime.stopClient()).toEqual({ root, stopped: false })
      expect(f.requestExit).not.toHaveBeenCalled()
      expect(f.sleep).not.toHaveBeenCalled()
    })
  it('does not impose a fixed wait when Steam exits immediately', async () => {
    const f = fixture(client, none)
    expect(await f.runtime.stopClient(root)).toEqual({ root, stopped: true })
    expect(f.sleep).not.toHaveBeenCalled()
  })
  it('allows the shutdown command to overlap the original Steam instance, waiting for both', async () => {
    const f = fixture(client, client + '\r\n' + client.replace('123', '987'), helper, none)
    expect(await f.runtime.stopClient(root)).toEqual({ root, stopped: true })
    expect(f.requestExit).toHaveBeenCalledOnce()
    expect(f.sleep).toHaveBeenCalledTimes(2)
  })
  it('only waits when orphaned helpers are still leaving, and never exits a newly appearing session', async () => {
    const f = fixture(helper, helper, none)
    expect(await f.runtime.stopClient(root)).toEqual({ root, stopped: false })
    expect(f.requestExit).not.toHaveBeenCalled()
    const g = fixture(helper, client)
    await expect(g.runtime.stopClient(root)).rejects.toMatchObject({ code: 'STEAM_CACHE_CLIENT_CHANGED' })
    expect(g.requestExit).not.toHaveBeenCalled()
  })
  it('times out without trying to force shutdown, repeating the request or touching login settings', async () => {
    const f = fixture(client)
    await expect(f.runtime.stopClient(root)).rejects.toMatchObject({ code: 'STEAM_CACHE_EXIT_UNCONFIRMED' })
    expect(f.requestExit).toHaveBeenCalledOnce()
    expect(f.now()).toBe(15000)
    expect(f.trace.slice(4).every(value => value === 'tasklist.exe')).toBe(true)
  })
  it('stops if the toolbox closes before the client request', async () => {
    const f = fixture(client)
    await expect(f.runtime.stopClient(root, undefined, () => true)).rejects.toMatchObject({ code: 'STEAM_CACHE_BUSY' })
    expect(f.requestExit).not.toHaveBeenCalled()
  })
  it('never retries a failed dispatch or treats an unreadable process list as confirmation', async () => {
    for (const fail of [true, false]) {
      const f = fixture(client, 'malformed')
      if (fail) f.requestExit.mockRejectedValueOnce(new Error('synthetic'))
      await expect(f.runtime.stopClient(root)).rejects.toMatchObject({ code: 'STEAM_CACHE_EXIT_UNCONFIRMED' })
      expect(f.requestExit).toHaveBeenCalledOnce()
    }
  })
  it('rejects changed files, ambiguous instances and wrong paths before requesting shutdown', async () => {
    for (const kind of ['image', 'multiple', 'wrongRoot', 'malformed']) {
      const f = fixture(kind === 'multiple' ? client + '\n' + client : kind === 'malformed' ? '' : client)
      if (kind === 'image') f.verify.mockRejectedValueOnce(new Error('changed image'))
      await expect(f.runtime.stopClient(kind === 'wrongRoot' ? 'D:\\Other' : root)).rejects.toThrow()
      expect(f.requestExit).not.toHaveBeenCalled()
    }
  })
  it.each(['relative', '\\\\server\\Steam', '\\Steam', 'D:\\Steam\0bad', 'C:\\Steam:stream', 'C:\\Other\\..\\Steam'])(
    'rejects invalid roots before a system query', async value => {
      const f = fixture()
      await expect(f.runtime.stopClient(value)).rejects.toMatchObject({ code: 'STEAM_CACHE_CLIENT_CHANGED' })
      expect(f.run).not.toHaveBeenCalled()
    })
  it('does not attempt platform commands elsewhere', async () => {
    const f = fixture()
    await expect(createSteamCachedSwitchRuntime({ ...f, platform: 'linux' }).stopClient()).rejects.toThrow()
    expect(f.run).not.toHaveBeenCalled()
  })
})

describe('narrow login selector registry operations', () => {
  it('uses an exact Unicode read if console output is ambiguous, preserving absent and empty fields', async () => {
    const f = fixture()
    f.run.mockResolvedValueOnce(row('SteamExe', 'D:\\??\\Steam.exe')).mockResolvedValueOnce(JSON.stringify({ value: 'D:/游戏/Steam.exe' }))
    expect(await f.runtime.getSteamPath()).toBe('D:\\游戏')
    expect(f.run.mock.calls[1]?.[2]).toBe('SteamExe')
    for (const value of [null, '', 'fixture name']) {
      f.run.mockRejectedValueOnce(new Error('missing')).mockResolvedValueOnce(JSON.stringify({ value }))
      expect(await f.runtime.readAutoLogin()).toBe(value)
      expect(f.run.mock.calls.at(-1)?.[2]).toBe('AutoLoginUser')
    }
    expect(await f.runtime.readAutoLogin()).toBe('fixture')
  })
  it('keeps user values out of argv and compares expected values on both write and restore', async () => {
    const f = fixture()
    for (const value of [null, '', 'fixture_one', '测试']) {
      await f.runtime.writeAutoLogin(value, 'fixture_two')
      const [file, args, input] = f.run.mock.calls.at(-1)!
      expect(path.basename(file)).toBe('powershell.exe')
      expect(args.slice(0, 4)).toEqual(['-NoLogo', '-NoProfile', '-NonInteractive', '-Command'])
      expect(args.join(' ')).not.toMatch(/fixture_|测试/)
      expect(JSON.parse(input!)).toEqual({ value, expected: 'fixture_two' })
      expect(input).not.toMatch(/[^\x20-\x7e]/)
    }
  })
  it.each([['CHANGED', 'STEAM_CACHE_CHANGED'], ['BUSY', 'STEAM_CACHE_CLIENT_CHANGED'], ['unknown', 'STEAM_CACHE_UNAVAILABLE']])(
    'rejects incomplete writes: %s', async (output, code) => {
      const f = fixture()
      f.run.mockResolvedValueOnce(output)
      await expect(f.runtime.writeAutoLogin('fixture', null)).rejects.toMatchObject({ code })
    })
  it.each(['x\ncommand', 'x\rcommand', 'x\0bad', 'a'.repeat(257)])('rejects unsafe selector data', async value => {
    const f = fixture()
    await expect(f.runtime.writeAutoLogin(value, null)).rejects.toThrow()
    await expect(f.runtime.writeAutoLogin('fixture', value)).rejects.toThrow()
    expect(f.run).not.toHaveBeenCalled()
    f.run.mockResolvedValueOnce('').mockResolvedValueOnce(JSON.stringify({ value }))
    await expect(f.runtime.readAutoLogin()).rejects.toThrow()
  })
})
