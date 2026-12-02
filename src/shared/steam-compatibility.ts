export type SteamCompatibilityCapability = 'presence' | 'identity' | 'screenshots'

export const STEAM_COMPATIBILITY_METHOD_SLOTS = {
  CreatePipe: 0, ReleasePipe: 1, ConnectUser: 2, ReleaseUser: 4, GetUser: 5,
  GetFriends: 8, GetUtils: 9, GetGeneric: 12, GetApps: 15,
  LoggedOn: 1, SteamId: 2, GetAppId: 9, SubscribedApp: 6,
  SetPresence: 41, GetPresence: 43, CountPresence: 44, IndexPresence: 45,
  SendMethod: 0, ResponseInfo: 1, ResponseData: 2, ReleaseMethod: 3, SendNotification: 4,
  GetScreenshots: 18, AddScreenshot: 1
} as const
export type SteamCompatibilityMethod = keyof typeof STEAM_COMPATIBILITY_METHOD_SLOTS
export const STEAM_COMPATIBILITY_EXPORTS = ['Steam_BGetCallback', 'Steam_FreeLastCallback', 'Steam_ReleaseThreadLocalMemory'] as const
export type SteamCompatibilityExport = typeof STEAM_COMPATIBILITY_EXPORTS[number]
export interface SteamCompatibilityCall { vtableRva: number; slot: number; functionRva: number }
export interface SteamCompatibilityProfile {
  sha256: string
  fileVersion: string
  architecture: 'x64'
  abi: 'steam-public-v1'
  capabilities: SteamCompatibilityCapability[]
  methods: Partial<Record<SteamCompatibilityMethod, SteamCompatibilityCall>>
  exports?: Partial<Record<SteamCompatibilityExport, number>>
}
export interface SteamCompatibilityCatalog {
  schema: 1
  revision: number
  publishedAt: string
  minToolboxVersion: string
  profiles: SteamCompatibilityProfile[]
  revokedSha256?: string[]
}
export interface SignedSteamCompatibilityCatalog { schema: 1; keyId: string; payload: string; signature: string }
export interface SteamCompatibilityLaunchProfile { profilePath: string; profileSha256: string }
export type SteamCompatibilityError = 'compat.invalid' | 'compat.signature' | 'compat.network' | 'compat.stale' |
  'compat.conflict' | 'compat.tooNew' | 'compat.cache' | 'compat.cacheFull' | 'compat.unavailable' | 'compat.cancelled'
export interface SteamCompatibilityState {
  phase: 'idle' | 'checking' | 'ready' | 'unavailable' | 'error'
  revision: number | null
  checkedAt: string | null
  sourceRouteId: string | null
  profiles: Array<Pick<SteamCompatibilityProfile, 'sha256' | 'fileVersion' | 'capabilities'>>
  error: SteamCompatibilityError | null
  revokedCount?: number
}
