import { mkdirSync } from 'node:fs'
import { join, posix, win32 } from 'node:path'
import { homedir } from 'node:os'

/** This is a storage identity, not a product/display name. Keep it stable across releases. */
export const PROFILE_DIRECTORY_NAME = 'steam-friend-commenter'

// Never redirect an isolated preview or test profile to the production key directory.
export function localAuthenticatorDirectory(profile: string, isolated: boolean, localAppData = process.env.LOCALAPPDATA): string {
  const base = isolated || process.platform !== 'win32' ? profile
    : join(localAppData || join(homedir(), 'AppData', 'Local'), PROFILE_DIRECTORY_NAME)
  return join(base, 'data', 'authenticators')
}

export interface ProfilePathApp {
  commandLine: { hasSwitch(name: string): boolean; getSwitchValue(name: string): string }
  getPath(name: 'appData'): string
  setPath(name: 'userData' | 'sessionData', path: string): void
  requestSingleInstanceLock(): boolean
}

export function resolveProfileDirectory(appData: string, explicitDirectory?: string, platform = process.platform): string {
  const paths = platform === 'win32' ? win32 : posix
  const selected = explicitDirectory === undefined ? paths.join(appData, PROFILE_DIRECTORY_NAME) : explicitDirectory
  // In particular, do not turn a malformed isolation argument into a production-profile fallback.
  // A Windows rooted path ("\\preview") is drive-relative even though isAbsolute accepts it.
  const fullyQualifiedWindows = /^[a-z]:[\\/]/i.test(selected) || /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+(?:[\\/]|$)/.test(selected)
  if (!selected.trim() || /[\u0000-\u001f\u007f]/.test(selected) || !paths.isAbsolute(selected) ||
      (platform === 'win32' && !fullyQualifiedWindows)) {
    throw new Error('PROFILE_DIRECTORY_INVALID')
  }
  return paths.normalize(selected)
}

/** Run synchronously before ready, sessions, databases, or the single-instance lock are created. */
export function initializeProfileDirectory(app: ProfilePathApp,
  createDirectory: (path: string) => void = path => { mkdirSync(path, { recursive: true }) }): boolean {
  const explicitDirectory = app.commandLine.hasSwitch('user-data-dir')
    ? app.commandLine.getSwitchValue('user-data-dir') : undefined
  const directory = resolveProfileDirectory(app.getPath('appData'), explicitDirectory)
  createDirectory(directory)
  app.setPath('userData', directory)
  // Set both explicitly: sessionData can already have cached Electron's product-name-based default.
  app.setPath('sessionData', directory)
  return app.requestSingleInstanceLock()
}
