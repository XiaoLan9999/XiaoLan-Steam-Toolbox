import { spawn } from 'node:child_process'
import { dirname, win32 } from 'node:path'
import { DomainError } from '../shared/domain'

const unavailable = (): DomainError => new DomainError('STEAM_CACHE_UNAVAILABLE', 'STEAM_CACHE_UNAVAILABLE')
async function launchSteam(executable: string, mode: 'chooser' | 'cached' | 'shutdown'): Promise<void> {
  if (process.platform !== 'win32' || !/^[A-Za-z]:[\\/]/.test(executable) || win32.basename(executable).toLowerCase() !== 'steam.exe') throw unavailable()
  await new Promise<void>((accept, reject) => {
    const child = spawn(executable, [mode === 'chooser' ? '-userchooser' : mode === 'shutdown' ? '-shutdown' : '-silent'],
      { cwd: dirname(executable), shell: false, windowsHide: mode !== 'chooser', detached: true, stdio: 'ignore' })
    child.once('error', () => reject(new DomainError('STEAM_CACHE_LAUNCH_FAILED', 'STEAM_CACHE_LAUNCH_FAILED')))
    child.once('spawn', () => { child.unref(); accept() })
  })
}
export function requestSteamClientExit(executable: string): Promise<void> {
  return launchSteam(executable, 'shutdown')
}
export function launchSteamCachedAccount(executable: string, _accountName: string): Promise<void> {
  return launchSteam(executable, 'cached')
}
export function launchSteamAccountChooser(executable: string): Promise<void> {
  return launchSteam(executable, 'chooser')
}
