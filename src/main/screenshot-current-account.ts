import { execFile } from 'node:child_process'
import { win32 } from 'node:path'
import { promisify } from 'node:util'
import type { ScreenshotCatalog } from '../shared/steam-screenshots'

const execute = promisify(execFile)
const steamIdBase = 76_561_197_960_265_728n
interface Dependencies {
  platform?: NodeJS.Platform
  execute?: (file: string, args: string[], options: {
    timeout: number; maxBuffer: number; windowsHide: true; shell: false; encoding: 'utf8'
  }) => Promise<{ stdout: string }>
}

// Take both samples in one read-only call. The client can change user without
// changing PID, and Steam may briefly have two processes during a restart.
const inspect = String.raw`$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$session=[Diagnostics.Process]::GetCurrentProcess().SessionId
$root='HKCU:\Software\Valve\Steam'
function Read-SteamSnapshot {
  $active=Get-ItemProperty -LiteralPath "$root\ActiveProcess" -Name pid,ActiveUser
  $exe=Get-ItemPropertyValue -LiteralPath $root -Name SteamExe
  $clients=@(Get-Process -Name steam | Where-Object { $_.SessionId -eq $session })
  if ($clients.Count -ne 1) { throw 'Ambiguous Steam client' }
  $client=$clients[0]
  @{pid=$active.pid;user=$active.ActiveUser;registered=$exe;clientPid=$client.Id;image=$client.Path;started=$client.StartTime.ToUniversalTime().Ticks.ToString()}
}
$first=Read-SteamSnapshot
$last=Read-SteamSnapshot
@($first,$last) | ConvertTo-Json -Compress`

function localPath(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z]:[\\/]/.test(value) && !/[\0\r\n:]/.test(value.slice(2))
    && !value.split(/[\\/]/).some(part => part === '.' || part === '..')
}

/** An optional suggestion for the local folder picker. Live import always targets the Steam session. */
export async function detectScreenshotUser(catalog: ScreenshotCatalog, deps: Dependencies = {}): Promise<string | null> {
  if ((deps.platform ?? process.platform) !== 'win32' || !localPath(catalog.steamPath) || !catalog.users.length) return null
  const expected = win32.join(catalog.steamPath, 'steam.exe').toLowerCase()
  const powershell = win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  try {
    const { stdout } = await (deps.execute ?? execute)(powershell,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', inspect],
      { windowsHide: true, shell: false, timeout: 1500, maxBuffer: 8192, encoding: 'utf8' })
    if (typeof stdout !== 'string' || Buffer.byteLength(stdout) > 8192) return null
    const samples: unknown = JSON.parse(stdout.trim())
    if (!Array.isArray(samples) || samples.length !== 2) return null
    const [first, last] = samples
    for (const sample of samples) {
      if (!sample || !Number.isSafeInteger(sample.user) || sample.user < -0x80000000 || sample.user > 0xffffffff || sample.user === 0 ||
          !Number.isSafeInteger(sample.pid) || sample.pid <= 0 || sample.pid > 0xffffffff || sample.pid !== sample.clientPid ||
          typeof sample.started !== 'string' || !/^[1-9]\d{1,18}$/.test(sample.started) ||
          ![sample.registered, sample.image].every(file => localPath(file) && win32.normalize(file).toLowerCase() === expected)) return null
    }
    if (first.pid !== last.pid || first.started !== last.started || first.user !== last.user) return null
    // Windows PowerShell may represent a registry DWORD as a signed Int32.
    const id = String(first.user >>> 0)
    const steamId = String(steamIdBase + BigInt(id))
    return catalog.users.some(user => user.id === id && user.steamId === steamId) ? id : null
  } catch {
    return null
  }
}
