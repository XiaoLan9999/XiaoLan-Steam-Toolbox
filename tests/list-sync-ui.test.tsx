import React, { type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ListSyncPanel } from '../src/renderer/src/components/ListSyncPanel'
import type { ListSyncApi, ListSyncSummary } from '../src/shared/list-sync'
import type { AccountView } from '../src/shared/types'

const hooks = vi.hoisted(() => ({ cursor: 0, slots: [] as unknown[] }))
vi.mock('react', async load => {
  const actual = await load<typeof import('react')>()
  return { ...actual,
    useState: (initial: unknown) => {
      const index = hooks.cursor++
      if (!(index in hooks.slots)) hooks.slots[index] = initial
      return [hooks.slots[index], (value: unknown) => { hooks.slots[index] = value }]
    },
    useRef: (value: unknown) => hooks.slots[hooks.cursor++] ??= { current: value }
  }
})
vi.mock('../src/renderer/src/i18n', () => ({ useI18n: () => ({ t: (_zh: string, en: string) => en }) }))

const account = { id: 'fixture-account', displayName: 'Fixture', steamId: '76561198000000001' } as AccountView
const success = (revision: string | null, skipped = 0) => ({
  ok: true as const, data: { revision, blacklist: 1, groups: 2, members: 3, skipped } satisfies ListSyncSummary
})
const revision = '"two"'
function elements(node: ReactNode): ReactElement<any>[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!React.isValidElement<{ children?: ReactNode }>(node)) return []
  return [node, ...elements(node.props.children)]
}

function fixture() {
  const api = {
    inspect: vi.fn<ListSyncApi['inspect']>().mockResolvedValue(success(revision)),
    upload: vi.fn<ListSyncApi['upload']>().mockResolvedValue(success('"three"')),
    download: vi.fn<ListSyncApi['download']>().mockResolvedValue(success(revision, 1)),
    inspectReview: vi.fn<ListSyncApi['inspectReview']>().mockResolvedValue(success('local-revision')),
    importReview: vi.fn<ListSyncApi['importReview']>().mockResolvedValue(success('local-revision'))
  }
  vi.stubGlobal('window', { steamCommenter: { listSync: api } })
  const onBusy = vi.fn()
  const render = (selected: AccountView | undefined = account) => {
    hooks.cursor = 0
    return ListSyncPanel({ account: selected, disabled: false, onBusy, runAction: async (_label, action) => action() })
  }
  const button = (label: string) => elements(render()).find(node => node.type === 'button' && node.props.children === label)
  const click = async (label: string) => {
    const node = button(label)
    if (!node || node.props.disabled) throw Error('Missing enabled button: ' + label)
    node.props.onClick()
    await vi.waitFor(() => expect(onBusy).toHaveBeenLastCalledWith(false))
  }
  const input = (type: string, value: string) => {
    const node = elements(render()).find(node => node.type === 'input' && node.props.type === type)
    node!.props.onChange({ target: { value } })
  }
  return { api, onBusy, render, button, click, input, html: () => renderToStaticMarkup(render()) }
}

beforeEach(() => { hooks.cursor = 0; hooks.slots = []; vi.stubGlobal('React', React) })
afterEach(() => vi.unstubAllGlobals())

describe('list sync through Settings controls', () => {
  it('waits for a manual preview and invalidates it when either destination field changes', async () => {
    const f = fixture()
    expect(f.html()).toContain('type="password"')
    expect(f.button('Check server lists')?.props.disabled).toBe(true)
    expect(f.api.inspectReview).not.toHaveBeenCalled()
    f.input('url', 'https://a.example.test')
    f.input('password', 'fixture-key')
    expect(f.api.inspect).not.toHaveBeenCalled()
    expect(f.button('Upload and merge into server')).toBeUndefined()
    await f.click('Check server lists')
    expect(f.api.inspect).toHaveBeenCalledWith({ accountId: account.id, origin: 'https://a.example.test', token: 'fixture-key' })
    expect(f.api.upload).not.toHaveBeenCalled()
    expect(f.html()).toContain('Blacklist entries: 1, groups: 2, memberships: 3')
    f.input('url', 'https://b.example.test')
    expect(f.button('Upload and merge into server')).toBeUndefined()
    expect(f.button('Check server lists')?.props.disabled).toBe(true)
    f.input('password', 'new-server-key')
    await f.click('Check server lists')
    f.input('password', 'second-fixture-key')
    expect(f.button('Download and merge into this computer')).toBeUndefined()
  })

  it('allows explicit creation for an empty server and binds each operation to the inspected revision', async () => {
    const f = fixture()
    f.api.inspect.mockResolvedValueOnce(success(null))
    f.input('url', 'https://a.example.test')
    f.input('password', 'fixture-key')
    await f.click('Check server lists')
    expect(f.button('Download and merge into this computer')).toBeUndefined()
    await f.click('Upload and merge into server')
    expect(f.api.upload).toHaveBeenCalledWith(expect.objectContaining({ accountId: account.id }), null)
    await f.click('Check server lists')
    await f.click('Download and merge into this computer')
    expect(f.api.download).toHaveBeenCalledWith(expect.objectContaining({ accountId: account.id }), revision)
    expect(f.html()).toContain('Refresh friends and merge again')
  })

  it('requires a separate review-directory preview and hides stale or arbitrary remote error details', async () => {
    const f = fixture()
    const remoteError = { code: 'LIST_SYNC_REVIEW_CHANGED', message: 'PRIVATE_SERVER_MESSAGE' }
    f.api.importReview.mockResolvedValueOnce({ ok: false, error: remoteError })
    expect(f.button('Merge review lists into this computer')).toBeUndefined()
    await f.click('Check review lists')
    expect(f.api.importReview).not.toHaveBeenCalled()
    await f.click('Merge review lists into this computer')
    expect(f.api.importReview).toHaveBeenCalledWith(account.id, 'local-revision')
    expect(f.api.inspect).not.toHaveBeenCalled()
    expect(f.html()).toContain('check its directory again')
    expect(f.html()).not.toContain('PRIVATE_SERVER_MESSAGE')
    expect(f.button('Merge review lists into this computer')).toBeUndefined()
  })

  it('coalesces a repeated click and keeps import hidden when the review account is missing', async () => {
    const f = fixture()
    let complete!: (value: ReturnType<typeof success>) => void
    f.api.inspectReview.mockImplementationOnce(() => new Promise(resolve => { complete = resolve }))
    const inspect = f.button('Check review lists')!
    inspect.props.onClick()
    inspect.props.onClick()
    expect(f.api.inspectReview).toHaveBeenCalledOnce()
    expect(f.onBusy).toHaveBeenLastCalledWith(true)
    complete(success(null))
    await vi.waitFor(() => expect(f.onBusy).toHaveBeenLastCalledWith(false))
    expect(f.html()).toContain('No lists for this account')
    expect(f.button('Merge review lists into this computer')).toBeUndefined()
  })
})
