import { describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { win32 } from 'node:path'
import { createSteamCachedSwitchRuntime, steamCachedSwitchScript } from '../src/main/steam-cached-switch-runtime'

const client = { executable: 'D:\\SyntheticSteam\\steam.exe', pid: 1234, startTicks: '638000000000000000' }
const root = 'D:\\SyntheticSteam'
function fixture() {
  const run = vi.fn(async (_file: string, args: string[]) => {
    if (args[0] === '/FO') return '"steam.exe","1234","Console","1","100 K"'
    const script = Buffer.from(args.at(-1)!, 'base64').toString('utf16le')
    return JSON.stringify(script.includes('$main.Kill()') ? { stopped: true, pid: 1234 } : client)
  })
  const launch = vi.fn(async () => {})
  return { run, launch, runtime: createSteamCachedSwitchRuntime({ platform: 'win32', run, launch }) }
}
describe('bounded force switching runtime without real process operations', () => {
  it.skipIf(process.platform !== 'win32')('supports the native process filter in a read-only system probe', async () => {
    const runtime = createSteamCachedSwitchRuntime()
    expect(typeof await runtime.isRunning()).toBe('boolean')
  })
  it.skipIf(process.platform !== 'win32')('parses both generated PowerShell programs without executing them', () => {
    for (const script of [steamCachedSwitchScript(root), steamCachedSwitchScript(root, client)]) {
      const encoded = Buffer.from(script, 'utf8').toString('base64')
      const parser = `$source=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}'));$tokens=$null;$errors=$null;$null=[Management.Automation.Language.Parser]::ParseInput($source,[ref]$tokens,[ref]$errors);if($errors.Count){throw ($errors|ForEach-Object{$_.Message}|Out-String)};[Console]::Write('syntax-ok')`
      const output = execFileSync(win32.join(process.env.SystemRoot ?? 'C:/Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(parser, 'utf16le').toString('base64')], { windowsHide: true, timeout: 10000, encoding: 'utf8' })
      expect(output).toBe('syntax-ok')
    }
  })
  it('pins the Steam process by PID/start/image and only permits descendant helpers in the selected installation', () => {
    const script = steamCachedSwitchScript(root, client)
    expect(script).toContain('$hold=$main.Handle')
    expect(script).toContain('$main.Id -ne 1234')
    expect(script).toContain("$ticks -ne '638000000000000000'")
    expect(script).toContain('$row.ParentProcessId')
    expect(script).toContain('$row.CreationDate.ToUniversalTime().Ticks')
    expect(script).toContain("'cef.win64','steamwebhelper.exe'")
    expect(script).toContain('$p.Handle')
    expect(script).toContain('$main.Kill()')
    expect(script).toContain('$main.WaitForExit(5000)')
    for (const text of ['taskkill', 'Stop-Process', 'RunningAppID', '\\Apps', 'Set-ItemProperty', 'Get-Process -Name *', 'readprocessmemory']) expect(script.toLowerCase()).not.toContain(text.toLowerCase())
  })
  it.each(['relative', '\\\\server\\Steam', 'D:\\Steam\0bad'])('rejects unsuitable roots without a process query: %s', value => {
    expect(() => steamCachedSwitchScript(value, client)).toThrow()
  })
  it.each([{ ...client, pid: 0 }, { ...client, pid: 1.5 }, { ...client, startTicks: '1;Kill' }, { ...client, executable: 'D:\\Other\\steam.exe' }])('rejects forged process bindings %j', value => {
    expect(() => steamCachedSwitchScript(root, value)).toThrow()
  })
  it('only force-stops a client returned by this runtime, without a normal shutdown command', async () => {
    const f = fixture(), bound = await f.runtime.resolveRunningClient(root)
    await f.runtime.requestShutdown(bound)
    expect(f.run).toHaveBeenCalledTimes(2)
    const script = Buffer.from(f.run.mock.calls[1]![1].at(-1)!, 'base64').toString('utf16le')
    expect(script).toContain('$main.Kill()'); expect(script).not.toContain('-shutdown')
    await expect(f.runtime.requestShutdown({ ...bound })).rejects.toMatchObject({ code: 'STEAM_CACHE_CLIENT_CHANGED' })
    expect(f.run).toHaveBeenCalledTimes(2)
    await f.runtime.start(bound); expect(f.launch).toHaveBeenCalledExactlyOnceWith(client.executable)
  })
  it.each([
    ['"steam.exe","12","Console"', true], ['\uFEFF"steamwebhelper.exe","12","Console"', true],
    ['"steam_game.exe","12","Console"', false], ['INFO: No tasks match the filter', false]
  ])('uses a fast process-name probe without scanning game registrations: %s', async (csv, active) => {
    const f = fixture(); f.run.mockResolvedValue(csv as string)
    expect(await f.runtime.isRunning()).toBe(active)
    expect(f.run.mock.calls[0]![0].toLowerCase()).toContain('tasklist.exe')
    expect(f.run.mock.calls[0]![1].at(-1)).toBe('IMAGENAME eq steam*')
  })
  it('fails closed on process-list and termination failures without relaunching', async () => {
    const f = fixture(), bound = await f.runtime.resolveRunningClient(root)
    f.run.mockRejectedValue(new Error('synthetic failed system call'))
    await expect(f.runtime.isRunning()).rejects.toMatchObject({ code: 'STEAM_CACHE_UNAVAILABLE' })
    await expect(f.runtime.requestShutdown(bound)).rejects.toMatchObject({ code: 'STEAM_CACHE_EXIT_UNCONFIRMED' })
    expect(f.launch).not.toHaveBeenCalled()
  })
})
