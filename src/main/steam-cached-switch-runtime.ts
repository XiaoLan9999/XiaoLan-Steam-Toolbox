import { execFile } from 'node:child_process'
import { win32 } from 'node:path'
import { DomainError } from '../shared/domain'
import type { SteamCachedAccountsError } from '../shared/steam-cached-accounts'

const error = (code: SteamCachedAccountsError): DomainError => new DomainError(code, code)
const unavailable = () => error('STEAM_CACHE_UNAVAILABLE')
const changed = () => error('STEAM_CACHE_CLIENT_CHANGED')
const validRoot = (root: unknown): root is string => typeof root === 'string' &&
  /^[A-Za-z]:[\\/]/.test(root) && !/[\0\r\n]/.test(root) && !root.slice(2).includes(':')
const validSelector = (value: unknown): value is string | null =>
  value === null || typeof value === 'string' && value.length <= 256 && !/[\0\r\n]/.test(value)

export interface SteamCachedSwitchRuntime {
  stopClient(expectedRoot?: string): Promise<{ root: string; stopped: boolean }>
  isRunning(): Promise<boolean>
}

interface Dependencies {
  platform: NodeJS.Platform
  run(executable: string, args: string[], input?: string): Promise<string>
}

function invoke(file: string, args: string[], input?: string): Promise<string> {
  return new Promise((accept, reject) => {
    const child = execFile(file, args, {
      windowsHide: true, shell: false, timeout: 12_000, maxBuffer: 16_384, encoding: 'utf8'
    }, (failure, stdout) => failure ? reject(failure) : accept(stdout))
    // Never expose the account name in process arguments or exception text.
    if (input !== undefined) {
      if (!child.stdin) { reject(unavailable()); return }
      child.stdin.once('error', reject)
      child.stdin.end(input + '\n')
    }
  })
}

export function createSteamCachedSwitchRuntime(host: string, overrides: Partial<Dependencies> = {}) {
  const { platform, run } = { platform: process.platform, run: invoke, ...overrides }
  async function call(args: string[], input?: string): Promise<Record<string, unknown>> {
    if (platform !== 'win32' || !validRoot(host) || win32.basename(host) !== 'steam-switch-host-x64.exe') throw unavailable()
    try {
      const stdout = await run(host, args, input)
      const result: unknown = JSON.parse(stdout.trim().replace(/^\uFEFF/, ''))
      if (!result || typeof result !== 'object' || Array.isArray(result)) throw unavailable()
      return result as Record<string, unknown>
    } catch (failure) {
      const code = (failure as NodeJS.ErrnoException | null)?.code
      if (args[0] === 'stop') {
        if (Number(code) === 2) throw changed()
        if (code !== 'ENOENT' && code !== 'EACCES' && Number(code) !== 1) throw error('STEAM_CACHE_EXIT_UNCONFIRMED')
      }
      throw unavailable()
    }
  }
  return {
    async stopClient(expectedRoot?: string) {
      if (expectedRoot !== undefined && !validRoot(expectedRoot)) throw changed()
      const { root, stopped } = await call(expectedRoot === undefined ? ['stop'] : ['stop', expectedRoot])
      if (!validRoot(root) || expectedRoot !== undefined && win32.resolve(root).toLowerCase() !== win32.resolve(expectedRoot).toLowerCase()) throw changed()
      if (typeof stopped !== 'boolean') throw error('STEAM_CACHE_EXIT_UNCONFIRMED')
      return { root, stopped }
    },
    async isRunning() {
      const { running } = await call(['running'])
      if (typeof running !== 'boolean') throw unavailable()
      return running
    },
    async getSteamPath() {
      const { value } = await call(['path'])
      if (!validRoot(value) || win32.basename(value).toLowerCase() !== 'steam.exe') throw unavailable()
      return win32.dirname(value)
    },
    async readAutoLogin() {
      const { value } = await call(['read'])
      if (!validSelector(value)) throw unavailable()
      return value
    },
    async writeAutoLogin(value: string | null) {
      if (!validSelector(value)) throw unavailable()
      await call(['write'], value === null ? '-' : Buffer.from(value, 'utf8').toString('base64'))
    }
  }
}
