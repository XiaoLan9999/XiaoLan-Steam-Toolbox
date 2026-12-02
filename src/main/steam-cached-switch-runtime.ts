import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { win32 } from 'node:path'
import { DomainError } from '../shared/domain'
import type { ScreenshotSteamClient, ScreenshotSteamRuntime } from './steam-screenshot-lifecycle-runtime'
import { launchSteamCachedAccount } from './steam-cached-accounts-runtime'

const execute = promisify(execFile)
const fail = () => new DomainError('STEAM_CACHE_CLIENT_CHANGED', 'STEAM_CACHE_CLIENT_CHANGED')
const encoded = (value: string) => Buffer.from(value, 'utf8').toString('base64')
const validPid = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0 && Number(value) <= 0xffffffff
const validTicks = (value: unknown): value is string => typeof value === 'string' && /^[1-9]\d{1,18}$/.test(value)
const validRoot = (root: string) => typeof root === 'string' && win32.isAbsolute(root) && !root.startsWith('\\\\') && !root.includes('\0')
const same = (a: string, b: string) => win32.normalize(a).toLowerCase() === win32.normalize(b).toLowerCase()

export function steamCachedSwitchScript(root: string, client?: ScreenshotSteamClient): string {
  if (!validRoot(root) || client && (!validPid(client.pid) || !validTicks(client.startTicks) || !same(client.executable, win32.join(root, 'steam.exe')))) throw fail()
  return `$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false)
$root=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded(win32.normalize(root))}'))
$exe=[IO.Path]::Combine($root,'steam.exe')
$all=@(Get-Process -Name steam -ErrorAction SilentlyContinue)
if($all.Count -ne 1){throw 'Steam instance changed'}
$main=$all[0]
$hold=$main.Handle
if(!$main.Path -or ![IO.Path]::GetFullPath($main.Path).Equals($exe,[StringComparison]::OrdinalIgnoreCase)){throw 'Steam image changed'}
$ticks=$main.StartTime.ToUniversalTime().Ticks.ToString()
${client ? `if($main.Id -ne ${client.pid} -or $ticks -ne '${client.startTicks}'){throw 'Steam identity changed'}
$rows=@(Get-CimInstance Win32_Process -Filter "Name='steamwebhelper.exe'")
$owned=New-Object 'System.Collections.Generic.HashSet[int]'
[void]$owned.Add($main.Id)
$selected=New-Object 'System.Collections.Generic.List[object]'
for($round=0;$round -lt 32;$round++){
 $added=$false
 foreach($row in $rows){
  if($owned.Contains([int]$row.ParentProcessId) -and !$owned.Contains([int]$row.ProcessId) -and $row.ExecutablePath){
   $image=[IO.Path]::GetFullPath([string]$row.ExecutablePath)
   if($image.Equals([IO.Path]::Combine($root,'bin','cef','cef.win64','steamwebhelper.exe'),[StringComparison]::OrdinalIgnoreCase) -or $image.Equals([IO.Path]::Combine($root,'bin','cef','cef.win7','steamwebhelper.exe'),[StringComparison]::OrdinalIgnoreCase)){
    $p=Get-Process -Id ([int]$row.ProcessId) -ErrorAction SilentlyContinue
    if($p){$h=$p.Handle;if(!$p.Path -or ![IO.Path]::GetFullPath($p.Path).Equals($image,[StringComparison]::OrdinalIgnoreCase)){throw 'Steam helper changed'}
     if(!$row.CreationDate -or [Math]::Abs($p.StartTime.ToUniversalTime().Ticks-$row.CreationDate.ToUniversalTime().Ticks) -gt 10){throw 'Steam helper identity changed'}
     if($p.StartTime.ToUniversalTime().Ticks -lt $main.StartTime.ToUniversalTime().Ticks){throw 'Steam helper changed'}
     [void]$owned.Add($p.Id);$selected.Add($p);$added=$true}
   }
  }
 }
 if(!$added){break}
}
if($main.HasExited -or $main.StartTime.ToUniversalTime().Ticks.ToString() -ne '${client.startTicks}'){throw 'Steam changed before termination'}
$main.Kill()
if(!$main.WaitForExit(5000)){throw 'Steam exit timeout'}
foreach($p in $selected){try{if(!$p.HasExited){$p.Kill()};if(!$p.WaitForExit(3000)){throw 'Steam helper exit timeout'}}catch{if(!$p.HasExited){throw}}}
@{stopped=$true;pid=${client.pid}}|ConvertTo-Json -Compress` : '@{executable=$main.Path;pid=$main.Id;startTicks=$ticks}|ConvertTo-Json -Compress'}
`
}

interface Dependencies {
  platform: NodeJS.Platform
  run(executable: string, args: string[]): Promise<string>
  launch(executable: string): Promise<void>
}
export function createSteamCachedSwitchRuntime(overrides: Partial<Dependencies> = {}): ScreenshotSteamRuntime {
  const dependencies: Dependencies = {
    platform: process.platform,
    run: async (file, args) => (await execute(file, args, { windowsHide: true, shell: false, timeout: 15_000, maxBuffer: 128 * 1024, encoding: 'utf8' })).stdout,
    launch: executable => launchSteamCachedAccount(executable, ''), ...overrides
  }
  const known = new WeakMap<ScreenshotSteamClient, string>()
  const windows = () => { if (dependencies.platform !== 'win32') throw fail() }
  const runScript = async (script: string): Promise<unknown> => {
    windows()
    const file = win32.join(process.env.SystemRoot ?? 'C:/Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const stdout = await dependencies.run(file, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')])
    return JSON.parse(stdout.trim().replace(/^\uFEFF/, ''))
  }
  return {
    async isRunning() {
      windows()
      try {
        const stdout = await dependencies.run(win32.join(process.env.SystemRoot ?? 'C:/Windows', 'System32', 'tasklist.exe'), ['/FO', 'CSV', '/NH', '/FI', 'IMAGENAME eq steam*'])
        return /^"(?:steam|steamwebhelper)\.exe","\d+"/im.test(stdout.trimStart())
      } catch { throw new DomainError('STEAM_CACHE_UNAVAILABLE', 'STEAM_CACHE_UNAVAILABLE') }
    },
    async resolveRunningClient(root) {
      const result = await runScript(steamCachedSwitchScript(root)) as Partial<ScreenshotSteamClient>
      if (!result || !validPid(result.pid) || !validTicks(result.startTicks) || typeof result.executable !== 'string' || !same(result.executable, win32.join(root, 'steam.exe'))) throw fail()
      const client = Object.freeze({ executable: result.executable, pid: result.pid, startTicks: result.startTicks })
      known.set(client, root); return client
    },
    async requestShutdown(client) {
      const root = known.get(client)
      if (!root) throw fail()
      try {
        const result = await runScript(steamCachedSwitchScript(root, client)) as { stopped?: unknown; pid?: unknown }
        if (result?.stopped !== true || result.pid !== client.pid) throw fail()
      } catch { throw new DomainError('STEAM_CACHE_EXIT_UNCONFIRMED', 'STEAM_CACHE_EXIT_UNCONFIRMED') }
    },
    async start(client) {
      windows()
      if (!known.has(client)) throw fail()
      await dependencies.launch(client.executable)
    }
  }
}
