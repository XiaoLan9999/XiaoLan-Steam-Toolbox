import { DomainError } from '../shared/domain'
import type { CloudCredentials, CloudTarget } from '../shared/toolbox-cloud'
import type { ToolboxCloudClient } from './toolbox-cloud-client'
import type { ToolboxCloudProfile } from './toolbox-cloud-profile'
import { toolboxDeployment } from './toolbox-cloud-deployment'

type Register = <A extends unknown[], T>(name: string, fn: (...args: A) => T | Promise<T>) => void

export function registerToolboxCloud(register: Register, client: ToolboxCloudClient, profile: ToolboxCloudProfile): void {
  let settingsIssue: string | null = null
  const state = () => ({ ...client.state(), defaultOrigin: toolboxDeployment.origin, settingsIssue })
  const openSettings = async (sessionId: string, newlyRegistered: boolean): Promise<void> => {
    try {
      if (!client.wantsCloudSettings(sessionId)) return
      const preview = await profile.run(sessionId, 'settings', 'inspect', null)
      if (!preview.revision && !newlyRegistered) {
        settingsIssue = 'CLOUD_PROFILE_EMPTY'
        return
      }
      const saved = await profile.run(sessionId, 'settings', preview.revision ? 'download' : 'upload', null, preview.revision)
      profile.setAuto(sessionId, 'settings', null, true, saved.revision)
      settingsIssue = null
    } catch (error) {
      // Signing in still succeeds when synchronization goes offline or another device wins a write.
      if (client.state().sessionId === sessionId)
        settingsIssue = error instanceof DomainError ? error.code : 'CLOUD_PROFILE_FAILED'
    }
  }
  register('cloud:state', state)
  register('cloud:authenticate', async (mode: 'register' | 'login', input: CloudCredentials) => {
    const signedIn = await client.authenticate(mode, input)
    profile.reset()
    settingsIssue = null
    if (signedIn.sessionId) {
      await openSettings(signedIn.sessionId, mode === 'register')
      client.assertSession(signedIn.sessionId)
    }
    return state()
  })
  register('cloud:logout', async (session: string) => {
    client.assertSession(session)
    profile.reset()
    settingsIssue = null
    await client.logout(session)
    return state()
  })
  const accountFor = (target: CloudTarget): string | null => {
    if (!target || typeof target.sessionId !== 'string' ||
      !(target.kind === 'settings' || (target.kind === 'lists' && typeof target.accountId === 'string'))) {
      throw new DomainError('CLOUD_PROFILE_CHANGED', '请重新选择要同步的账号和资料')
    }
    return target.kind === 'lists' ? target.accountId! : null
  }
  for (const action of ['inspect', 'upload', 'download'] as const) {
    register('cloud:' + action, async (target: CloudTarget, revision?: string | null) => {
      const accountId = accountFor(target)
      const result = await profile.run(target.sessionId, target.kind, action, accountId, revision)
      if (target.kind === 'settings' && action !== 'inspect') settingsIssue = null
      const current = profile.status(target.sessionId, target.kind, accountId)
      return { ...result, auto: current.auto, issue: current.error }
    })
  }
  register('cloud:status', (target: CloudTarget) => {
    const accountId = accountFor(target)
    return profile.status(target.sessionId, target.kind, accountId)
  })
  register('cloud:auto', (target: CloudTarget, enabled: boolean, revision: string | null) => {
    const accountId = accountFor(target)
    const status = profile.setAuto(target.sessionId, target.kind, accountId, enabled, revision)
    if (target.kind === 'settings') {
      try { client.setCloudSettingsPreference(target.sessionId, enabled) }
      catch (error) {
        profile.setAuto(target.sessionId, target.kind, accountId, false)
        throw error
      }
    }
    return { auto: status.auto, issue: status.error, revision }
  })
  const restored = client.state().sessionId
  if (restored) void openSettings(restored, false)
}
