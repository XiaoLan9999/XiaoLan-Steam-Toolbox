import { describe, expect, it, vi } from 'vitest'
import { detectScreenshotUser } from '../src/main/screenshot-current-account'
import type { ScreenshotCatalog, ScreenshotUser } from '../src/shared/steam-screenshots'

const path = 'D:\\Fixture 游戏'
const user = (id: string): ScreenshotUser => ({
  id, steamId: String(76_561_197_960_265_728n + BigInt(id)), displayName: 'Same name', nameSource: 'fallback', mostRecent: id === '1'
})
const catalog = (): ScreenshotCatalog => ({
  steamPath: path, steamRunning: true, refreshedAt: '', warnings: [], games: [], users: [user('1'), user('12')]
})
const sample = { pid: 321, clientPid: 321, user: 12, registered: 'd:/Fixture 游戏/steam.exe', image: path + '\\Steam.EXE', started: '638000000000000000' }
const fixture = (data: unknown) => ({
  platform: 'win32' as const,
  execute: vi.fn(async (_file: string, _args: string[], _options: unknown) => ({ stdout: '\uFEFF' + JSON.stringify(data) + '\r\n' }))
})

describe('screenshot account hint with synthetic Steam samples', () => {
  it('uses a live second user over stale Steam status, a recent flag and duplicate names', async () => {
    const deps = fixture([sample, sample])
    const value = { ...catalog(), steamRunning: false }
    expect(await detectScreenshotUser(value, deps)).toBe('12')
    expect(value.users[0]?.mostRecent).toBe(true)
    expect(deps.execute).toHaveBeenCalledOnce()
    const [program, args, options] = deps.execute.mock.calls[0]!
    expect(program).toMatch(/\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i)
    expect(options).toMatchObject({ shell: false, windowsHide: true, timeout: 1500, maxBuffer: 8192 })
    const script = args.at(-1)!
    expect(script).toContain('ActiveProcess')
    expect(script).toContain('pid,ActiveUser')
    expect(script).toContain('-Name SteamExe')
    expect(script).toContain('$clients.Count -ne 1')
    expect(script).toContain('SessionId -eq $session')
    expect(script).not.toContain(path)
    expect(script).not.toMatch(/RunningAppID|\\Apps|steamclient|worker|Stop-Process|Set-Item|Start-Process|Get-CimInstance/i)
  })
  it.each([[-1, '4294967295'], [-2147483648, '2147483648'], [4294967295, '4294967295']])(
    'accepts a DWORD represented as %s', async (value, id) => {
      const active = { ...sample, user: value }
      expect(await detectScreenshotUser({ ...catalog(), users: [user(id)] }, fixture([active, active]))).toBe(id)
    })
  it.each([
    { user: 0 }, { user: '12' }, { user: 1.5 }, { user: 4294967296 }, { user: -4294967284 },
    { user: 17 }, { pid: '321' }, { pid: 0, clientPid: 0 }, { pid: 10 }, { clientPid: 10 }, { started: '' },
    { registered: 'C:\\Elsewhere\\Steam.exe' }, { image: 'C:\\Elsewhere\\Steam.exe' },
    { image: 'd:\\Fixture 游戏\\sub\\..\\Steam.exe' }, { image: null }, { image: 'steam.exe' }
  ])('declines a stale, unsafe, malformed or unknown sample %j', async changes => {
    const active = { ...sample, ...changes }
    expect(await detectScreenshotUser(catalog(), fixture([active, active]))).toBeNull()
  })
  it.each([{ user: 1 }, { started: '638000000000000001' }, { pid: 322, clientPid: 322 }, { image: 'C:\\Other\\steam.exe' }])(
    'discards a change during detection %j', async changes => {
      expect(await detectScreenshotUser(catalog(), fixture([sample, { ...sample, ...changes }]))).toBeNull()
    })
  it('requires the selected catalog user to match the full Steam identity', async () => {
    const inconsistent = { ...catalog(), users: [{ ...user('1'), id: '12' }] }
    expect(await detectScreenshotUser(inconsistent, fixture([sample, sample]))).toBeNull()
  })
  it('skips unsupported platforms and empty or untrusted catalog locations', async () => {
    const deps = fixture([])
    for (const steamPath of [null, '', '\\\\server\\steam', 'steam', 'C:\\tmp\\..\\Steam', 'C:\\Steam\0']) {
      expect(await detectScreenshotUser({ ...catalog(), steamPath }, deps)).toBeNull()
    }
    expect(await detectScreenshotUser({ ...catalog(), users: [] }, deps)).toBeNull()
    expect(await detectScreenshotUser(catalog(), { ...deps, platform: 'linux' })).toBeNull()
    expect(deps.execute).not.toHaveBeenCalled()
  })
  it('returns no hint on timeouts, invalid output and incomplete reads', async () => {
    const deps = fixture([sample])
    deps.execute.mockRejectedValueOnce(new Error('fixture timeout')).mockResolvedValueOnce({ stdout: 'not JSON' })
      .mockResolvedValueOnce({ stdout: ' '.repeat(8193) + JSON.stringify([sample, sample]) })
    for (let attempt = 0; attempt < 4; attempt++) expect(await detectScreenshotUser(catalog(), deps)).toBeNull()
  })
})
