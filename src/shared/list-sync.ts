import type { IpcResult } from './types'

export interface ListSyncTarget {
  accountId: string
  origin: string
  token: string
}

export interface ListSyncSummary {
  revision: string | null
  blacklist: number
  groups: number
  members: number
  skipped?: number
}

export interface ListSyncApi {
  inspect(target: ListSyncTarget): Promise<IpcResult<ListSyncSummary>>
  upload(target: ListSyncTarget, revision: string | null): Promise<IpcResult<ListSyncSummary>>
  download(target: ListSyncTarget, revision: string | null): Promise<IpcResult<ListSyncSummary>>
  inspectReview(accountId: string): Promise<IpcResult<ListSyncSummary>>
  importReview(accountId: string, revision: string): Promise<IpcResult<ListSyncSummary>>
}
