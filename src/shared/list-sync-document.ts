import { parseListSnapshot, type ListSnapshot } from '../../services/list-sync/schema'
import { DomainError } from './domain'

export { listGroupKey, MAX_LIST_BYTES } from '../../services/list-sync/schema'
export type ListSyncDocument = ListSnapshot

export interface ListSyncMergeResult {
  addedBlacklist: number
  addedGroups: number
  addedMemberships: number
  missingFriends: number
}

export function parseListSyncDocument(value: unknown, expectedOwnerSteamId?: string): ListSyncDocument {
  let doc: ListSyncDocument
  try { doc = parseListSnapshot(value) } catch {
    throw new DomainError('LIST_SYNC_INVALID', 'The list data is invalid or exceeds the supported size.')
  }
  if (expectedOwnerSteamId !== undefined && doc.ownerSteamId !== expectedOwnerSteamId) {
    throw new DomainError('LIST_SYNC_OWNER_MISMATCH', 'These lists belong to a different Steam account.')
  }
  return doc
}
