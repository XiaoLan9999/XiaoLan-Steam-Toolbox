import type { IpcResult } from './types'
import type { CloudSettings, CloudProfileStatus, CloudProfileResult } from './toolbox-cloud-profile'
export type { CloudProfileStatus } from './toolbox-cloud-profile'

export interface CloudAccountState {
  origin: string | null
  defaultOrigin: string
  username: string | null
  expiresAt: string | null
  remembered: boolean
  sessionId: string | null
  settingsIssue?: string | null
}

export interface CloudCredentials {
  origin: string
  username: string
  password: string
  remember?: boolean
  useCloudSettings?: boolean
}

export interface CloudSteamLinks {
  links: { steamId: string; linkedAt: string }[]
}

export interface CloudTarget {
  sessionId: string
  kind: 'settings' | 'lists'
  accountId?: string
}

export type CloudPreferences = CloudSettings

export interface CloudPreview extends CloudProfileResult {
  auto: boolean
  issue?: string | null
}

export interface ToolboxCloudApi {
  state(): Promise<IpcResult<CloudAccountState>>
  authenticate(mode: 'register' | 'login', input: CloudCredentials): Promise<IpcResult<CloudAccountState>>
  logout(sessionId: string): Promise<IpcResult<CloudAccountState>>
  steamLinks(sessionId: string): Promise<IpcResult<CloudSteamLinks>>
  bindSteam(sessionId: string, accountId: string): Promise<IpcResult<CloudSteamLinks>>
  unbindSteam(sessionId: string, steamId: string): Promise<IpcResult<CloudSteamLinks>>
  inspect(target: CloudTarget): Promise<IpcResult<CloudPreview>>
  upload(target: CloudTarget, revision: string | null): Promise<IpcResult<CloudPreview>>
  download(target: CloudTarget, revision: string | null): Promise<IpcResult<CloudPreview>>
  status(target: CloudTarget): Promise<IpcResult<CloudProfileStatus>>
  auto(target: CloudTarget, enabled: boolean, revision: string | null): Promise<IpcResult<CloudPreview>>
}
