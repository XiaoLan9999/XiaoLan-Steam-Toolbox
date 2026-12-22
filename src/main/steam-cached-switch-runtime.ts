import { execFile } from 'node:child_process'
import { win32 as path } from 'node:path'
import { DomainError } from '../shared/domain'
import type { SteamCachedAccountsError } from '../shared/steam-cached-accounts'
import { checkSteamSwitchImage } from './steam-cached-accounts'
import { requestSteamClientExit } from './steam-cached-accounts-runtime'

const error = (code: SteamCachedAccountsError): DomainError => new DomainError(code, code)
const unavailable = () => error('STEAM_CACHE_UNAVAILABLE')
const changed = () => error('STEAM_CACHE_CLIENT_CHANGED')
const unconfirmed = () => error('STEAM_CACHE_EXIT_UNCONFIRMED')
const validSelector = (value: unknown): value is string | null =>
  value === null || typeof value === 'string' && value.length <= 256 && !/[\0\r\n]/.test(value)
const registryKey = 'HKCU\\Software\\Valve\\Steam'
const system = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
const shell = path.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const validPath = (value: string) => /^[A-Za-z]:[\\/]/.test(value) && !/[\0\r\n"<>|?*]/.test(value) &&
  !value.slice(2).includes(':') && !value.split(/[\\/]/).some(part => part === '.' || part === '..')

export interface SteamCachedSwitchRuntime {
  stopClient(expectedRoot?: string, digest?: string, cancelled?: () => boolean): Promise<{ root: string; stopped: boolean }>
  isRunning(): Promise<boolean>
}

interface Dependencies {
  platform: NodeJS.Platform
  run(executable: string, args: string[], input?: string): Promise<string>
  verify: typeof checkSteamSwitchImage
  requestExit: typeof requestSteamClientExit
  now(): number
  sleep(ms: number): Promise<void>
}

function invoke(file: string, args: string[], input?: string): Promise<string> {
  return new Promise((accept, reject) => {
    const child = execFile(file, args, {
      windowsHide: true, shell: false, timeout: 5_000, maxBuffer: 256 * 1024, encoding: 'utf8'
    }, (failure, stdout) => failure ? reject(failure) : accept(stdout))
    if (input !== undefined) {
      if (!child.stdin) { reject(unavailable()); return }
      child.stdin.once('error', reject)
      child.stdin.end(input + '\n')
    }
  })
}

// Fixed registry operations only. Non-ASCII paths and missing/empty values
// need a lossless read because reg.exe uses the Windows console code page.
const registryAccess = "$ErrorActionPreference='Stop'\n[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)\n" +
  "$key=Get-Item -LiteralPath 'HKCU:\\Software\\Valve\\Steam'\n"
const readValue = registryAccess + [
  '$name=[Console]::ReadLine()',
  "if($name -notin 'SteamExe','AutoLoginUser'){throw 'Invalid name'}",
  "if($key.GetValueNames() -contains $name -and $key.GetValueKind($name) -ne 'String'){throw 'Invalid type'}",
  '@{value=$key.GetValue($name,$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)}|ConvertTo-Json -Compress'
].join('\n')

// Keep names out of argv. Recheck the original value immediately before the
// write (including rollback) so an intervening change is never overwritten.
const updateSelector = registryAccess + [
  '$edit=ConvertFrom-Json -InputObject ([Console]::ReadLine())',
  "$name='AutoLoginUser'",
  "if($key.GetValueNames() -contains $name -and $key.GetValueKind($name) -ne 'String'){throw 'Invalid type'}",
  "$old=$key.GetValue($name,$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)",
  "if(![object]::Equals($old,$edit.expected)){[Console]::Write('CHANGED');return}",
  "if(@(Get-Process -Name steam,steamwebhelper -ErrorAction SilentlyContinue).Count){[Console]::Write('BUSY');return}",
  "$write=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\\Valve\\Steam',$true)",
  "try { if($null -eq $edit.value){$write.DeleteValue($name,$false)}else{$write.SetValue($name,[string]$edit.value,[Microsoft.Win32.RegistryValueKind]::String)} }finally{ $write.Dispose() }",
  "[Console]::Write('OK')"
].join('\n')

export function createSteamCachedSwitchRuntime(overrides: Partial<Dependencies> = {}) {
  const { platform, run, verify, requestExit, now, sleep }: Dependencies = {
    platform: process.platform, run: invoke, verify: checkSteamSwitchImage, requestExit: requestSteamClientExit,
    now: () => performance.now(), sleep: ms => new Promise(done => setTimeout(done, ms)), ...overrides
  }
  async function call(file: string, args: string[], input?: string) {
    if (platform !== 'win32') throw unavailable()
    try { return (await run(file, args, input)).replace(/^\uFEFF/, '') }
    catch { throw unavailable() }
  }
  const registry = (script: string, input: string) => call(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], input)
  async function read(name: 'SteamExe' | 'AutoLoginUser'): Promise<string | null> {
    if (platform !== 'win32') throw unavailable()
    const output = await call(path.join(system, 'reg.exe'), ['query', registryKey, '/v', name]).catch(() => '')
    const rows = output.split(/\r?\n/).filter(line => line.trim() !== '')
    const row = rows.length === 2 && rows[1]?.match(/^\s*(SteamExe|AutoLoginUser)\s+REG_SZ\s+([!-~][ -~]*)$/i)
    if (row && row[1]?.toLowerCase() === name.toLowerCase() && row[2] &&
        (name === 'SteamExe' ? !row[2].includes('?') : /^[A-Za-z0-9_][A-Za-z0-9_.@+\-]{0,255}$/.test(row[2]))) return row[2]
    try {
      const { value } = JSON.parse(await registry(readValue, name))
      if (value === null || typeof value === 'string') return value
    } catch { /* Do not include a command, user name or registry value in an error. */ }
    throw unavailable()
  }
  async function getSteamPath() {
    const exe = await read('SteamExe')
    if (!exe || !validPath(exe) || path.basename(exe).toLowerCase() !== 'steam.exe') throw unavailable()
    return path.dirname(path.normalize(exe))
  }
  async function processes(awaitingExit = false) {
    const stdout = await call(path.join(system, 'tasklist.exe'), ['/FI', 'IMAGENAME eq steam*', '/FO', 'CSV', '/NH'])
    const rows = stdout.trim().split(/\r?\n/)
    // A successful tasklist returns a localized notice when there are no rows.
    if (rows.length === 1 && /^[^"\r\n]+[:：]\s*[^"\r\n]+$/.test(rows[0]!)) return { client: false, active: false }
    let count = 0, helpers = false
    for (const row of rows) {
      const match = row.match(/^"([^"]+)","\d+",/)
      if (!match) throw unavailable()
      if (match[1]!.toLowerCase() === 'steam.exe') count++
      if (match[1]!.toLowerCase() === 'steamwebhelper.exe') helpers = true
    }
    // During shutdown the short-lived Steam command process may coexist
    // with the original client. Both must be gone before we accept the exit.
    if (!awaitingExit && count > 1) throw changed()
    return { client: count > 0, active: count > 0 || helpers }
  }
  return {
    async stopClient(expectedRoot?: string, digest?: string, cancelled?: () => boolean) {
      if (expectedRoot !== undefined && !validPath(expectedRoot)) throw changed()
      const [root, initial] = await Promise.all([getSteamPath(), processes()])
      if (expectedRoot !== undefined && path.resolve(root).toLowerCase() !== path.resolve(expectedRoot).toLowerCase()) throw changed()
      if (!initial.active) return { root, stopped: false }
      if (initial.client) {
        const exe = path.join(root, 'steam.exe')
        try { await verify(exe, digest) } catch { throw changed() }
        if (cancelled?.()) throw error('STEAM_CACHE_BUSY')
        try { await requestExit(exe) } catch { throw unconfirmed() }
      }
      const deadline = now() + 15_000
      // The request may return while Steam is still saving. Only its observed
      // exit permits the caller to edit the selection or relaunch.
      for (let interval = 40; ; interval = Math.min(250, interval * 2)) {
        if (cancelled?.()) throw error('STEAM_CACHE_BUSY')
        const current = await processes(true).catch(() => { throw unconfirmed() })
        if (!current.active) return { root, stopped: initial.client }
        if (!initial.client && current.client) throw changed()
        const left = deadline - now()
        if (left <= 0) throw unconfirmed()
        await sleep(Math.min(interval, left))
      }
    },
    async isRunning() { return (await processes()).active },
    getSteamPath,
    async readAutoLogin() {
      const value = await read('AutoLoginUser')
      if (!validSelector(value)) throw unavailable()
      return value
    },
    async writeAutoLogin(value: string | null, expected: string | null) {
      if (!validSelector(value) || !validSelector(expected)) throw unavailable()
      const input = JSON.stringify({ expected, value }).replace(/[^\x00-\x7f]/g,
        char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'))
      const result = (await registry(updateSelector, input)).trim()
      if (result === 'CHANGED') throw error('STEAM_CACHE_CHANGED')
      if (result === 'BUSY') throw changed()
      if (result !== 'OK') throw unavailable()
    }
  }
}
