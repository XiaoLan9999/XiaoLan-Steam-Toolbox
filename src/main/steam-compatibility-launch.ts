import { isAbsolute } from 'node:path'
import type { SteamCompatibilityCapability, SteamCompatibilityLaunchProfile } from '../shared/steam-compatibility'

export type SteamCompatibilityResolver = (sha256: string, capability: SteamCompatibilityCapability) => Promise<SteamCompatibilityLaunchProfile | null>

export function steamCompatibilityArguments(profile?: SteamCompatibilityLaunchProfile | null): string[] {
  if (!profile) return []
  if (typeof profile.profilePath !== 'string' || !isAbsolute(profile.profilePath) || profile.profilePath.startsWith('\\\\') || /[\x00-\x1f]/.test(profile.profilePath) ||
    typeof profile.profileSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(profile.profileSha256)) throw new Error('COMPATIBILITY_PROFILE_INVALID')
  return ['--compat-profile', profile.profilePath, '--compat-sha256', profile.profileSha256]
}
