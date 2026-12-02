import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { steamCompatibilityArguments } from '../src/main/steam-compatibility-launch'

describe('signed Steam compatibility production wiring', () => {
  it('exposes only state and fixed-source check IPC, and reuses the resolver across all native consumers', () => {
    const main = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8')
    expect(main).toContain("handle('steamCompatibility:state'")
    expect(main).toContain("handle('steamCompatibility:check'")
    expect(main).toContain('bundledEnvelope: JSON.stringify(bundledSteamCompatibility)')
    expect(main.match(/resolveCompatibility: resolveSteamCompatibility/g)?.length).toBeGreaterThanOrEqual(6)
    expect(main).toContain('steamCompatibility?.shutdown()')
    expect(main).toContain('enableWrites: false')
  })
  it.each([
    { profilePath: 'https://untrusted.example/profile', profileSha256: 'a'.repeat(64) },
    { profilePath: 'relative.json', profileSha256: 'a'.repeat(64) },
    { profilePath: 'D:/profile.json', profileSha256: 'invalid' }
  ])('rejects unbounded helper profile arguments %j', profile => {
    expect(() => steamCompatibilityArguments(profile)).toThrow('COMPATIBILITY_PROFILE_INVALID')
  })
  it('preserves legacy arguments when no approved profile is provided', () => {
    expect(steamCompatibilityArguments()).toEqual([])
  })
})
