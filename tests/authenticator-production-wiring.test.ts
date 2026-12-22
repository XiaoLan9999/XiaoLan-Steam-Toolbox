import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
const source = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8')
describe('security-sensitive authenticator production boundaries', () => {
  it('keeps local keys outside database and diagnostic exports and confirms plaintext imports in main', () => {
    expect(source).toContain('localDirectory: authenticatorDirectory()')
    expect(source).toContain("const isolatedProfile = app.commandLine.hasSwitch('user-data-dir')")
    expect(source).toContain("assertStorageExportPath(selected.filePath, app.getPath('userData'), authenticatorDirectory())")
    expect(source.match(/assertStorageExportPath\(destination, profile, authenticatorDirectory\(\)\)/g)).toHaveLength(3)
    const handler = source.slice(source.indexOf("handle('authenticator:import'"), source.indexOf("handle('authenticator:remove'"))
    expect(handler).toContain('明文导入')
    expect(handler).toContain('preview.legacyUnavailable')
    expect(handler).toContain('if (consent.response !== 1) return null')
    expect(handler.indexOf('if (consent.response !== 1)')).toBeLessThan(handler.indexOf('confirmImport('))
  })
  it('cancels confirmation leases on true hiding, never merely on native-dialog focus loss', () => {
    expect(source).toContain("artworkWindow.on('hide', invalidateConfirmationView)")
    expect(source).toContain("artworkWindow.on('minimize', invalidateConfirmationView)")
    expect(source).not.toContain("artworkWindow.on('blur', invalidateConfirmationView)")
    expect(source).toContain('confirmationVisibility.signal')
    expect(source).toContain('SteamAuthenticatorConfirmationSafetyJournal')
  })
  it('blocks ordinary exit when newly issued secrets exist only in memory', () => {
    expect(source).toContain('hasUnpersistedIssuedMaterial()')
    expect(source).toContain('unsafeAuthenticatorExitApproved')
    expect(source).toContain('choice.response === 1 && choice.checkboxChecked')
    expect(source).toContain('await authenticatorEnrollment?.shutdown()')
  })
  it('keeps secret exports and recovery views in main-only native dialogs', () => {
    expect(source).toContain("handle('authenticator:export'")
    expect(source).toContain('authenticator!.exportTo(entry.id, selected.filePath)')
    expect(source).toContain('authenticatorEnrollment!.exportPendingBackup(input.id, selected.filePath)')
    expect(source).toContain('state.hasRescueMaterials')
    const shared = readFileSync(new URL('../src/shared/steam-authenticator-enrollment.ts', import.meta.url), 'utf8')
    const dto = shared.slice(shared.indexOf('export interface SteamAuthenticatorEnrollmentSnapshot'), shared.indexOf('export interface SteamAuthenticatorEnrollmentAction'))
    expect(dto).not.toMatch(/(?:sharedSecret|identitySecret|revocationCode|accessToken|refreshToken|password)/)
  })
})
