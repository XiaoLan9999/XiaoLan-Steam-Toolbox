export type { CloudSettingsDocument as CloudSettings } from '../../services/list-sync/schema'
import type { CloudSettingsDocument } from '../../services/list-sync/schema'

export type CloudProfileResource = 'settings' | 'lists'
export type CloudProfileAction = 'inspect' | 'upload' | 'download'

export interface CloudProfileResult {
  revision: string | null
  settings?: CloudSettingsDocument
  blacklist?: number
  groups?: number
  members?: number
  skipped?: number
  removedBlacklist?: number
  removedGroups?: number
  removedMembers?: number
}

export interface CloudProfileStatus {
  linked: boolean
  auto: boolean
  saving: boolean
  error: string | null
}
