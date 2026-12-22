import type { ReactElement, ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SteamCachedAccountActionResult, SteamCachedAccountsApi, SteamCachedAccountsSnapshot } from '../src/shared/steam-cached-accounts'

const hooks = vi.hoisted(() => ({ cursor: 0, slots: [] as any[], effects: [] as Array<() => void>, language: 'en' as 'zh-CN' | 'en' }))
vi.mock('react', async original => {
  const react = await original<typeof import('react')>()
  return { ...react,
    useState: (initial: unknown) => {
      const index = hooks.cursor++
      if (!(index in hooks.slots)) hooks.slots[index] = typeof initial === 'function' ? initial() : initial
      return [hooks.slots[index], (value: unknown) => { hooks.slots[index] = typeof value === 'function' ? value(hooks.slots[index]) : value }]
    },
    useRef: (initial: unknown) => { const index = hooks.cursor++; return hooks.slots[index] ??= { current: initial } },
    useEffect: (effect: () => void | (() => void), dependencies: unknown[]) => {
      const index = hooks.cursor++, previous = hooks.slots[index]
      if (!previous || dependencies.some((value, item) => !Object.is(previous.dependencies[item], value))) {
        previous?.cleanup?.()
        const entry = { dependencies, cleanup: undefined as void | (() => void) }
        hooks.slots[index] = entry; hooks.effects.push(() => { entry.cleanup = effect() })
      }
    }
  }
})
vi.mock('../src/renderer/src/i18n', () => ({ useI18n: () => ({ language: hooks.language,
  t: (zh: string, en: string) => hooks.language === 'en' ? en : zh }) }))
import { SteamCachedAccountsPanel, SteamCachedAccountAvatar, staticCachedAvatarDataUrl, steamCachedAccountsError } from '../src/renderer/src/components/SteamCachedAccountsPanel'

const base: SteamCachedAccountsSnapshot = {
  revision: 'cache-revision-A', steamPath: 'C:\\Steam-private-fixture', steamRunning: true, busy: false, status: 'idle', error: null,
  accounts: [
    { steamId: '76561198000000001', accountName: 'small-blue', displayName: 'Blue account', remembered: true, mostRecent: true, lastLoginAt: '2026-11-10T01:00:00.000Z' },
    { steamId: '76561198000000002', accountName: 'small-second', displayName: 'Second account', remembered: false, mostRecent: false, lastLoginAt: null }
  ]
}
const deferred = <T,>() => { let resolve!: (value: T) => void; let reject!: (value: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
const nodes = (value: ReactNode): ReactElement<any>[] => !value || typeof value !== 'object' ? [] : Array.isArray(value)
  ? value.flatMap(nodes) : [value as ReactElement<any>, ...nodes((value as ReactElement<any>).props.children)]
const text = (value: ReactNode): string => typeof value === 'string' || typeof value === 'number' ? String(value)
  : Array.isArray(value) ? value.map(text).join('') : value && typeof value === 'object' ? text((value as ReactElement<any>).props.children) : ''

afterEach(() => {
  for (const entry of hooks.slots) entry?.cleanup?.()
  hooks.cursor = 0; hooks.slots = []; hooks.effects = []; hooks.language = 'en'
  vi.useRealTimers(); vi.unstubAllGlobals()
})

async function fixture(options: { initial?: SteamCachedAccountsSnapshot; visible?: boolean; language?: 'zh-CN' | 'en'; initialPromise?: Promise<SteamCachedAccountsSnapshot> } = {}) {
  hooks.language = options.language ?? 'en'
  const api = {
    state: vi.fn(async () => options.initial ?? base),
    openClient: vi.fn(async (): Promise<void> => undefined),
    switchAccount: vi.fn(async (): Promise<SteamCachedAccountsSnapshot> => ({ ...base, status: 'awaiting-login' })),
    action: vi.fn(async (): Promise<SteamCachedAccountActionResult> => ({ performed: true, state: base })),
    restoreHidden: vi.fn(async (): Promise<SteamCachedAccountsSnapshot> => base)
  } satisfies SteamCachedAccountsApi
  if (options.initialPromise) api.state.mockReturnValueOnce(options.initialPromise)
  const props: { api: SteamCachedAccountsApi; visible: boolean } = { api, visible: options.visible ?? true }
  let root: ReactElement<any>
  const render = () => { hooks.cursor = 0; root = SteamCachedAccountsPanel(props); hooks.effects.splice(0).forEach(effect => effect()); return root }
  const settle = async () => { for (let index = 0; index < 20; index++) await Promise.resolve(); render() }
  const button = (label: string) => {
    const found = nodes(root).find(node => node.type === 'button' && (text(node.props.children) === label || node.props['aria-label'] === label))
    if (!found) throw new Error(`Missing ${label}`)
    return found.props
  }
  const click = async (label: string) => { button(label).onClick(); await settle() }
  render(); await settle()
  return { api, props, render, settle, button, click, root: () => root }
}

describe('Steam cached account panel', () => {
  it.each([
    { name: 'empty cache', initial: { ...base, accounts: [] } },
    { name: 'cache not created by Steam yet', initial: { ...base, accounts: [], steamPath: null, revision: '', status: 'error' as const, error: 'STEAM_CACHE_UNAVAILABLE' as const } },
    { name: 'existing accounts', initial: base }
  ])('offers Add account without a cached account or selected SteamID: $name', async ({ initial }) => {
    const f = await fixture({ initial })
    expect(f.button('Add account').disabled).toBeFalsy()
    expect(f.api.openClient).not.toHaveBeenCalled()
    await f.click('Add account')
    expect(f.api.openClient).toHaveBeenCalledExactlyOnceWith()
    expect(f.api.state).toHaveBeenCalledOnce()
    expect(text(f.root())).toContain('Remember me')
    expect(text(f.root())).toContain('account chooser')
    expect(nodes(f.root()).some(node => node.props.role === 'alert')).toBe(false)
    expect(f.api.switchAccount).not.toHaveBeenCalled()
    expect(f.api.action).not.toHaveBeenCalled()
    expect(nodes(f.root()).filter(node => node.type === 'input' && node.props.type === 'password')).toHaveLength(0)
  })

  it('makes one client-open request for repeated clicks and remains usable after a launch failure', async () => {
    const f = await fixture()
    const launch = deferred<void>()
    f.api.openClient.mockReturnValueOnce(launch.promise)
    const add = f.button('Add account').onClick
    add()
    expect(f.api.openClient).toHaveBeenCalledExactlyOnceWith()
    expect(f.api.state).toHaveBeenCalledOnce()
    add(); await f.settle()
    expect(f.api.openClient).toHaveBeenCalledExactlyOnceWith()
    expect(f.button('Add account').disabled).toBe(true)
    expect(f.button('Switch Steam to small-blue').disabled).toBe(true)
    expect(text(f.root())).toContain('Opening Steam sign-in')
    expect(text(f.root())).not.toContain('Remember me')
    launch.reject(new Error('sensitive fixture path'))
    await f.settle()
    expect(text(f.root())).not.toContain('sensitive fixture path')
    expect(text(f.root())).toContain('Steam could not be launched')
    expect(text(f.root())).not.toContain('Remember me')
    expect(f.button('Refresh list').disabled).toBe(false)
    await f.click('Add account')
    expect(f.api.openClient).toHaveBeenCalledTimes(2)
    expect(f.api.switchAccount).not.toHaveBeenCalled()
    expect(text(f.root())).toContain('Remember me')
    expect(text(f.root())).not.toContain('Steam could not be launched')
  })

  it.each(['STEAM_CACHE_CLIENT_CHANGED',
    'STEAM_CACHE_EXIT_UNCONFIRMED', 'STEAM_CACHE_BUSY', 'STEAM_CACHE_UNAVAILABLE', 'STEAM_CACHE_RECOVERY_REQUIRED',
    'STEAM_CACHE_LAUNCH_FAILED', 'STEAM_CACHE_INVALID', 'STEAM_CACHE_WRITE_FAILED', 'STEAM_CACHE_CHANGED',
    'STEAM_CACHE_ACTION_UNAVAILABLE'])('keeps the original %s add error through a read-only refresh', async code => {
    const f = await fixture({ initial: { ...base, status: 'awaiting-login' } })
    f.api.openClient.mockRejectedValueOnce({ code, message: 'fixture-private-path' })
    f.api.state.mockResolvedValueOnce({ ...base, steamRunning: false })
    await f.click('Add account')
    expect(f.api.state).toHaveBeenCalledTimes(2)
    expect(f.api.openClient).toHaveBeenCalledOnce()
    const alert = nodes(f.root()).find(node => node.props.role === 'alert')
    expect(text(alert)).toBe(steamCachedAccountsError(code, (_zh, en) => en))
    expect(text(f.root())).not.toMatch(/fixture-private-path|Remember me|Steam was asked to launch/)
    expect(f.button('Add account').disabled).toBe(code === 'STEAM_CACHE_RECOVERY_REQUIRED')
    expect(f.button('Refresh list').disabled).toBe(false)
  })

  it.each(['resolve', 'reject'] as const)('ignores late client open %s after leaving and returning', async result => {
    const f = await fixture()
    const launch = deferred<void>()
    f.api.openClient.mockReturnValueOnce(launch.promise)
    await f.click('Add account')
    f.props.visible = false; f.render(); await f.settle()
    f.props.visible = true; f.render(); await f.settle()
    if (result === 'resolve') launch.resolve()
    else launch.reject({ code: 'STEAM_CACHE_EXIT_UNCONFIRMED' })
    await f.settle()
    expect(f.api.state).toHaveBeenCalledTimes(2)
    expect(text(f.root())).not.toMatch(/Remember me|Opening Steam sign-in|Exit Steam manually/)
    expect(f.button('Add account').disabled).toBe(false)
  })

  it('keeps the sign-in guidance until a new Steam account appears or switching starts', async () => {
    const f = await fixture({ initial: { ...base, steamRunning: false } })
    await f.click('Add account')
    expect(text(f.root())).not.toContain('No running Steam client detected')
    await f.click('Refresh list')
    expect(text(f.root())).toContain('Remember me')
    f.api.state.mockResolvedValueOnce({ ...base, revision: 'new', accounts: [...base.accounts, {
      ...base.accounts[0]!, accountName: 'added-fixture', steamId: '76561198000000003'
    }] })
    await f.click('Refresh list')
    expect(text(f.root())).toContain('added-fixture')
    expect(text(f.root())).not.toContain('Remember me')
    await f.click('Add account')
    await f.click('Switch Steam to small-blue')
    expect(text(f.root())).not.toContain('Remember me')
    expect(f.api.switchAccount).toHaveBeenCalledExactlyOnceWith({ steamId: base.accounts[0]!.steamId, revision: 'new' })
  })

  it.each(['zh-CN', 'en'] as const)('reads only the local list on entry and explains the account boundary in %s', async language => {
    const f = await fixture({ language })
    expect(f.api.state).toHaveBeenCalledOnce()
    expect(f.api.switchAccount).not.toHaveBeenCalled()
    const content = text(f.root())
    expect(content).toContain(language === 'en' ? 'Local cache, not toolbox accounts' : '本机缓存，不是工具箱账号')
    expect(content).toContain(language === 'en' ? 'exit normally' : '正常退出')
    expect(content).toContain(language === 'en' ? 'Save your game' : '保存游戏进度')
    expect(content).toContain(language === 'en' ? 'Confirm any prompts in Steam' : '请在客户端确认')
    expect(content).not.toMatch(/forces Steam|强制重启/)
    expect(content).not.toContain(base.steamPath)
    expect(nodes(f.root()).filter(node => node.type === 'input')).toHaveLength(0)
  })

  it('shows remembered and recent markers without claiming they prove current sign-in', async () => {
    const f = await fixture()
    expect(text(f.root())).toContain('Account remembered')
    expect(text(f.root())).toContain('Most recently used')
    expect(text(f.root())).toContain('Verification may be needed')
    expect(text(f.root())).not.toContain('Signed in successfully')
  })

  it('renders selectable account cards with scoped long-name and SteamID wrapping', async () => {
    const f = await fixture()
    expect(f.root().props.className).toContain('steam-cached-accounts-panel')
    expect(nodes(f.root()).filter(node => node.type === 'article' && node.props.className.includes('steam-account-card'))).toHaveLength(2)
    expect(nodes(f.root()).filter(node => node.type === 'span' && node.props.className === 'steam-account-name')).toHaveLength(2)
    expect(nodes(f.root()).filter(node => node.type === 'code' && text(node.props.children).startsWith('7656119'))
      .every(node => node.props.className === 'steam-account-id')).toBe(true)
  })

  it('sends only the explicitly selected SteamID and current list revision to the native switch', async () => {
    const f = await fixture()
    await f.click('Switch Steam to small-second')
    expect(f.api.switchAccount).toHaveBeenCalledExactlyOnceWith({ steamId: base.accounts[1]!.steamId, revision: base.revision })
    expect(text(f.root())).toContain('This does not confirm a successful sign-in')
    expect(f.api.state).toHaveBeenCalledOnce()
  })

  it('refreshes the list without initiating a switch and uses its new revision later', async () => {
    const f = await fixture()
    f.api.state.mockResolvedValueOnce({ ...base, revision: 'cache-revision-B' })
    await f.click('Refresh list')
    expect(f.api.switchAccount).not.toHaveBeenCalled()
    await f.click('Switch Steam to small-blue')
    expect(f.api.switchAccount).toHaveBeenLastCalledWith({ steamId: base.accounts[0]!.steamId, revision: 'cache-revision-B' })
  })

  it('blocks duplicate clicks while switching is pending', async () => {
    const f = await fixture()
    const native = deferred<SteamCachedAccountsSnapshot>()
    f.api.switchAccount.mockReturnValueOnce(native.promise)
    const click = f.button('Switch Steam to small-second').onClick
    click()
    expect(f.api.switchAccount).toHaveBeenCalledExactlyOnceWith({ steamId: base.accounts[1]!.steamId, revision: base.revision })
    expect(f.api.state).toHaveBeenCalledOnce()
    click(); await f.settle()
    expect(f.api.switchAccount).toHaveBeenCalledOnce()
    expect(f.button('Switch Steam to small-blue').disabled).toBe(true)
    native.resolve({ ...base, status: 'cancelled' }); await f.settle()
    expect(text(f.root())).toContain('This switch was cancelled')
  })

  it.each(['add', 'switch'] as const)('shows exit guidance only for a prolonged %s, then clears it on success', async action => {
    vi.useFakeTimers()
    const f = await fixture({ initial: { ...base, status: 'awaiting-login' } })
    const chooser = deferred<void>(), switching = deferred<SteamCachedAccountsSnapshot>()
    f.api.openClient.mockReturnValueOnce(chooser.promise)
    f.api.switchAccount.mockReturnValueOnce(switching.promise)
    await f.click(action === 'add' ? 'Add account' : 'Switch Steam to small-second')
    const request = action === 'add' ? f.api.openClient : f.api.switchAccount
    expect(request).toHaveBeenCalledOnce()
    expect(text(f.root())).not.toContain('Steam was asked to launch')
    await vi.advanceTimersByTimeAsync(1499); await f.settle()
    expect(text(f.root())).not.toContain('Waiting for Steam to exit')
    await vi.advanceTimersByTimeAsync(1); await f.settle()
    expect(text(f.root())).toContain('Waiting for Steam to exit')
    expect(request).toHaveBeenCalledOnce()
    expect(f.api.state).toHaveBeenCalledOnce()
    if (action === 'add') chooser.resolve()
    else switching.resolve({ ...base, status: 'awaiting-login' })
    await f.settle()
    expect(text(f.root())).not.toContain('Waiting for Steam to exit')
    expect(text(f.root())).toContain(action === 'add' ? 'Remember me' : 'Steam was asked to launch')
  })

  it('does not prompt for Steam exit while launching a stopped client', async () => {
    vi.useFakeTimers()
    const f = await fixture({ initial: { ...base, steamRunning: false } })
    const chooser = deferred<void>()
    f.api.openClient.mockReturnValueOnce(chooser.promise)
    await f.click('Add account')
    await vi.advanceTimersByTimeAsync(3000); await f.settle()
    expect(text(f.root())).toContain('Opening Steam sign-in')
    expect(text(f.root())).not.toContain('Waiting for Steam to exit')
    chooser.resolve(); await f.settle()
  })

  it('retains exit guidance if the switch times out without a usable revision and refresh succeeds', async () => {
    const f = await fixture()
    f.api.switchAccount.mockResolvedValueOnce({ ...base, revision: '', status: 'error', error: 'STEAM_CACHE_EXIT_UNCONFIRMED' })
    await f.click('Switch Steam to small-second')
    expect(f.api.state).toHaveBeenCalledTimes(2)
    expect(f.api.switchAccount).toHaveBeenCalledOnce()
    expect(text(f.root())).toContain('Exit Steam manually')
    expect(f.button('Switch Steam to small-second').disabled).toBe(false)
  })

  it('keeps a read-only refresh possible when a previous view observed a busy backend', async () => {
    const f = await fixture({ initial: { ...base, busy: true, status: 'switching' } })
    expect(f.button('Switch Steam to small-blue').disabled).toBe(true)
    expect(f.button('Refresh list').disabled).toBe(false)
    f.api.state.mockResolvedValueOnce(base)
    await f.click('Refresh list')
    expect(f.button('Switch Steam to small-blue').disabled).toBe(false)
  })

  it('observes an already-running switch only while visible and stops after completion', async () => {
    vi.useFakeTimers()
    const f = await fixture({ initial: { ...base, busy: true, status: 'switching' } })
    f.api.state.mockResolvedValueOnce({ ...base, revision: 'revision-from-other-view', status: 'awaiting-login' })
    await vi.advanceTimersByTimeAsync(1000); await f.settle()
    expect(f.api.state).toHaveBeenCalledTimes(2)
    expect(f.button('Switch Steam to small-blue').disabled).toBe(false)
    await vi.advanceTimersByTimeAsync(5000); await f.settle()
    expect(f.api.state).toHaveBeenCalledTimes(2)
    await f.click('Switch Steam to small-blue')
    expect(f.api.switchAccount).toHaveBeenLastCalledWith({ steamId: base.accounts[0]!.steamId, revision: 'revision-from-other-view' })
  })

  it('cancels a busy observation when its page hides without polling in the background', async () => {
    vi.useFakeTimers()
    const f = await fixture({ initial: { ...base, busy: true, status: 'switching' } })
    f.props.visible = false; f.render(); await f.settle()
    await vi.advanceTimersByTimeAsync(5000); await f.settle()
    expect(f.api.state).toHaveBeenCalledOnce()
    expect(f.api.switchAccount).not.toHaveBeenCalled()
  })

  it('observes a concurrent backend switch after a busy rejection rather than leaving stale disabled controls', async () => {
    vi.useFakeTimers()
    const f = await fixture()
    f.api.switchAccount.mockRejectedValueOnce({ code: 'STEAM_CACHE_BUSY' })
    f.api.state.mockResolvedValueOnce({ ...base, busy: true, status: 'switching' })
    await f.click('Switch Steam to small-second')
    f.api.state.mockResolvedValueOnce({ ...base, revision: 'revision-after-concurrent-switch', status: 'awaiting-login' })
    await vi.advanceTimersByTimeAsync(1000); await f.settle()
    expect(f.api.state).toHaveBeenCalledTimes(3)
    expect(f.button('Switch Steam to small-blue').disabled).toBe(false)
    expect(text(f.root())).not.toContain('The previous client operation is still running')
    await f.click('Switch Steam to small-blue')
    expect(f.api.switchAccount).toHaveBeenLastCalledWith({ steamId: base.accounts[0]!.steamId, revision: 'revision-after-concurrent-switch' })
  })

  it('does not poll repeatedly when a visible busy observation fails', async () => {
    vi.useFakeTimers()
    const f = await fixture({ initial: { ...base, busy: true, status: 'switching' } })
    f.api.state.mockRejectedValueOnce(new Error('synthetic unavailable observer'))
    await vi.advanceTimersByTimeAsync(1000); await f.settle()
    await vi.advanceTimersByTimeAsync(5000); await f.settle()
    expect(f.api.state).toHaveBeenCalledTimes(2)
    expect(f.api.switchAccount).not.toHaveBeenCalled()
  })

  it('opens the chooser immediately while the initial list is pending and ignores its stale response', async () => {
    const pending = deferred<SteamCachedAccountsSnapshot>()
    const f = await fixture({ initialPromise: pending.promise })
    const launch = deferred<void>()
    f.api.openClient.mockReturnValueOnce(launch.promise)
    const add = f.button('Add account')
    expect(add.disabled).toBe(false)
    add.onClick()
    expect(f.api.openClient).toHaveBeenCalledExactlyOnceWith()
    add.onClick()
    pending.resolve(base); await f.settle()
    expect(f.api.openClient).toHaveBeenCalledOnce()
    expect(f.button('Add account').disabled).toBe(true)
    expect(text(f.root())).not.toContain('Blue account')
    launch.resolve(); await f.settle()
    expect(text(f.root())).toContain('Remember me')
    expect(f.api.state).toHaveBeenCalledOnce()
    await f.click('Refresh list')
    expect(f.button('Switch Steam to small-blue').disabled).toBe(false)
  })

  it('does not initiate switch actions before the initial list is available', async () => {
    const pending = deferred<SteamCachedAccountsSnapshot>()
    const f = await fixture({ initialPromise: pending.promise })
    expect(nodes(f.root()).some(node => node.props['aria-label'] === 'Switch Steam to small-blue')).toBe(false)
    pending.resolve(base); await f.settle()
    expect(f.button('Switch Steam to small-blue').disabled).toBe(false)
  })

  it('does not fetch while its page is hidden and discards a late initial result', async () => {
    const pending = deferred<SteamCachedAccountsSnapshot>()
    const f = await fixture({ visible: false, initialPromise: pending.promise })
    expect(f.api.state).not.toHaveBeenCalled()
    f.props.visible = true; f.render(); await f.settle()
    expect(f.api.state).toHaveBeenCalledOnce()
    f.props.visible = false; f.render(); await f.settle()
    pending.resolve(base); await f.settle()
    expect(text(f.root())).not.toContain('Blue account')
    expect(f.root().props.hidden).toBe(true)
  })

  it('ignores late switch results after leaving and reopening the page', async () => {
    const f = await fixture()
    const pending = deferred<SteamCachedAccountsSnapshot>()
    f.api.switchAccount.mockReturnValueOnce(pending.promise)
    await f.click('Switch Steam to small-second')
    f.props.visible = false; f.render(); await f.settle()
    f.props.visible = true; f.render(); await f.settle()
    pending.resolve({ ...base, status: 'awaiting-login' }); await f.settle()
    expect(text(f.root())).not.toContain('This does not confirm a successful sign-in')
  })

  it('maps stable errors without printing arbitrary failed messages or credentials', async () => {
    const f = await fixture()
    f.api.switchAccount.mockRejectedValueOnce({ code: 'STEAM_CACHE_CLIENT_CHANGED', message: 'password=private-secret-fixture' })
    await f.click('Switch Steam to small-blue')
    expect(text(f.root())).toContain('The Steam process or installation changed')
    expect(text(f.root())).not.toContain('private-secret-fixture')
    expect(text(f.root())).not.toContain('STEAM_CACHE_CLIENT_CHANGED')
  })

  it('shows the list actions in the empty state without requesting credentials', async () => {
    const f = await fixture({ initial: { ...base, accounts: [] } })
    expect(text(f.root())).toContain('No cached client accounts found')
    expect(nodes(f.root()).filter(node => node.type === 'button').map(node => text(node.props.children))).toEqual(['Add account', 'Refresh list'])
    expect(nodes(f.root()).filter(node => node.type === 'input')).toHaveLength(0)
  })

  it('selects a card without switching Steam and opens a more-actions menu explicitly', async () => {
    const f = await fixture()
    await f.click('Select account small-second')
    expect(f.api.switchAccount).not.toHaveBeenCalled()
    expect(f.api.action).not.toHaveBeenCalled()
    expect(f.button('Select account small-second')['aria-pressed']).toBe(true)
    f.button('More actions for small-second').onClick({ currentTarget: { getBoundingClientRect: () => ({ right: 600, bottom: 400 }) } })
    await f.settle()
    expect(nodes(f.root()).some(node => node.props.role === 'menu')).toBe(true)
    expect(text(f.root())).toContain('Hide from toolbox')
    expect(text(f.root())).not.toContain('Delete Steam account')
  })

  it('switches on a card double-click only once while preserving single-click selection', async () => {
    const confirm = vi.fn(), f = await fixture(), result = deferred<SteamCachedAccountsSnapshot>()
    vi.stubGlobal('confirm', confirm)
    f.api.switchAccount.mockReturnValueOnce(result.promise)
    const card = f.button('Select account small-second')
    card.onClick(); card.onClick()
    expect(f.api.switchAccount).not.toHaveBeenCalled()
    card.onDoubleClick({ button: 2 })
    expect(f.api.switchAccount).not.toHaveBeenCalled()
    card.onDoubleClick({ button: 0 }); card.onDoubleClick({ button: 0 })
    await f.settle()
    expect(f.api.switchAccount).toHaveBeenCalledExactlyOnceWith({ steamId: base.accounts[1]!.steamId, revision: base.revision })
    expect(confirm).not.toHaveBeenCalled()
    result.resolve({ ...base, revision: 'revision-after-double-click', status: 'awaiting-login' })
    await f.settle()
    expect(f.button('Switch Steam to small-blue').disabled).toBe(false)
  })

  it('uses the returned revision for the next switch without requesting another list', async () => {
    const f = await fixture()
    f.api.switchAccount.mockResolvedValueOnce({ ...base, revision: 'revision-after-switch', status: 'awaiting-login' })
    await f.click('Switch Steam to small-second')
    await f.click('Switch Steam to small-blue')
    expect(f.api.switchAccount).toHaveBeenLastCalledWith({ steamId: base.accounts[0]!.steamId, revision: 'revision-after-switch' })
    expect(f.api.state).toHaveBeenCalledOnce()
  })

  it('refreshes a legacy busy result once so the next switch does not require a manual refresh', async () => {
    const f = await fixture()
    f.api.switchAccount.mockResolvedValueOnce({ ...base, status: 'switching', busy: true })
    f.api.state.mockResolvedValueOnce({ ...base, revision: 'revision-after-busy', status: 'awaiting-login', busy: false })
    await f.click('Switch Steam to small-second')
    expect(f.api.state).toHaveBeenCalledTimes(2)
    expect(f.button('Switch Steam to small-blue').disabled).toBe(false)
    await f.click('Switch Steam to small-blue')
    expect(f.api.switchAccount).toHaveBeenLastCalledWith({ steamId: base.accounts[0]!.steamId, revision: 'revision-after-busy' })
  })

  it('refreshes once after a switch failure without automatically retrying the destructive operation', async () => {
    const f = await fixture()
    f.api.switchAccount.mockRejectedValueOnce({ code: 'STEAM_CACHE_CHANGED', message: 'synthetic-private-raw-error' })
    f.api.state.mockResolvedValueOnce({ ...base, revision: 'revision-after-failure' })
    await f.click('Switch Steam to small-second')
    expect(f.api.switchAccount).toHaveBeenCalledOnce()
    expect(f.api.state).toHaveBeenCalledTimes(2)
    expect(text(f.root())).toContain('choose the account again')
    expect(text(f.root())).not.toContain('synthetic-private')
    await f.click('Switch Steam to small-blue')
    expect(f.api.switchAccount).toHaveBeenLastCalledWith({ steamId: base.accounts[0]!.steamId, revision: 'revision-after-failure' })
  })

  it('does not let a late post-switch refresh revive a hidden page', async () => {
    const f = await fixture(), refreshed = deferred<SteamCachedAccountsSnapshot>()
    f.api.switchAccount.mockResolvedValueOnce({ ...base, status: 'switching', busy: true })
    f.api.state.mockReturnValueOnce(refreshed.promise)
    await f.click('Switch Steam to small-second')
    f.props.visible = false; f.render(); await f.settle()
    refreshed.resolve({ ...base, revision: 'late-refresh', status: 'awaiting-login' }); await f.settle()
    expect(text(f.root())).not.toContain('Blue account')
    expect(f.root().props.hidden).toBe(true)
  })

  it('keeps the original error if the automatic recovery refresh also fails', async () => {
    const f = await fixture()
    f.api.switchAccount.mockRejectedValueOnce({ code: 'STEAM_CACHE_RECOVERY_REQUIRED' })
    f.api.state.mockRejectedValueOnce(new Error('synthetic-refresh-private-error'))
    await f.click('Switch Steam to small-second')
    expect(f.api.state).toHaveBeenCalledTimes(2)
    expect(f.api.switchAccount).toHaveBeenCalledOnce()
    expect(text(f.root())).toContain('further switching has stopped')
    expect(text(f.root())).not.toContain('synthetic-refresh-private-error')
  })

  it('prioritizes an incomplete-recovery snapshot over a retryable switch error', async () => {
    const f = await fixture()
    f.api.switchAccount.mockRejectedValueOnce({ code: 'STEAM_CACHE_CHANGED' })
    f.api.state.mockResolvedValueOnce({ ...base, status: 'error', error: 'STEAM_CACHE_RECOVERY_REQUIRED' })
    await f.click('Switch Steam to small-second')
    expect(text(f.root())).toContain('Keep the recovery record')
    expect(text(f.root())).not.toContain('choose the account again')
    expect(f.button('Switch Steam to small-blue').disabled).toBe(true)
    expect(f.button('Refresh list').disabled).toBe(false)
  })

  it('uses the same guarded menu for right-click without launching an account', async () => {
    const f = await fixture()
    const event = { preventDefault: vi.fn(), clientX: 500, clientY: 300 }
    nodes(f.root()).find(node => node.type === 'article')!.props.onContextMenu(event)
    await f.settle()
    expect(event.preventDefault).toHaveBeenCalledOnce()
    expect(nodes(f.root()).some(node => node.props.role === 'menu')).toBe(true)
    expect(f.api.switchAccount).not.toHaveBeenCalled()
  })

  it('sends only selected ID, revision and the chosen safe copy action', async () => {
    const f = await fixture()
    f.button('More actions for small-second').onClick({ currentTarget: { getBoundingClientRect: () => ({ right: 600, bottom: 400 }) } }); await f.settle()
    await f.click('Copy SteamID64')
    expect(f.api.action).toHaveBeenCalledExactlyOnceWith({ steamId: base.accounts[1]!.steamId, revision: base.revision, action: 'copy-id' })
    expect(text(f.root())).toContain('Selected account information copied')
  })

  it('opens the selected userdata and copies the displayed SteamID64 directly without queuing a list refresh', async () => {
    const f = await fixture(), folder = deferred<SteamCachedAccountActionResult>()
    f.api.action.mockReturnValueOnce(folder.promise).mockResolvedValueOnce({ performed: true })
    const open = f.button('Open userdata for small-second').onClick
    open(); open(); await f.settle()
    expect(f.api.action).toHaveBeenCalledExactlyOnceWith({ steamId: base.accounts[1]!.steamId, revision: base.revision, action: 'userdata' })
    expect(f.button('Refresh list').disabled).toBe(false)
    expect(f.button('Switch Steam to small-blue').disabled).toBe(false)
    await f.click('Copy SteamID64 for small-blue')
    expect(f.api.action).toHaveBeenLastCalledWith({ steamId: base.accounts[0]!.steamId, revision: base.revision, action: 'copy-id' })
    folder.resolve({ performed: true, state: { ...base, accounts: [] } }); await f.settle()
    expect(f.api.state).toHaveBeenCalledOnce()
    expect(f.api.switchAccount).not.toHaveBeenCalled()
    expect(f.button('Copy SteamID64 for small-blue').disabled).toBe(false)
    expect(text(f.root())).toContain('Selected account information copied')
    expect(text(f.root())).not.toContain('Opened the userdata folder')
  })

  it('reports a missing userdata location without retrying or replacing the displayed list', async () => {
    const f = await fixture()
    f.api.action.mockRejectedValueOnce({ code: 'STEAM_CACHE_ACTION_UNAVAILABLE', message: 'synthetic-private-location' })
    await f.click('Open userdata for small-second')
    expect(text(f.root())).toContain('Could not open the selected location')
    expect(text(f.root())).not.toContain('synthetic-private-location')
    expect(f.api.state).toHaveBeenCalledOnce()
    expect(f.api.action).toHaveBeenCalledOnce()
  })

  it('routes offline launch through the same immediate account switch', async () => {
    const f = await fixture()
    f.button('More actions for small-second').onClick({ currentTarget: { getBoundingClientRect: () => ({ right: 600, bottom: 400 }) } }); await f.settle()
    await f.click('Start in offline mode')
    expect(f.api.switchAccount).toHaveBeenCalledExactlyOnceWith({ steamId: base.accounts[1]!.steamId, revision: base.revision, mode: 'offline' })
    expect(f.api.action).not.toHaveBeenCalled()
  })

  it('opens a non-blocking local-note editor without calling prompt or changing Steam names', async () => {
    const prompt = vi.fn()
    vi.stubGlobal('prompt', prompt)
    const f = await fixture()
    f.button('More actions for small-second').onClick({ currentTarget: { getBoundingClientRect: () => ({ right: 600, bottom: 400 }) } }); await f.settle()
    await f.click('Edit local note')
    expect(nodes(f.root()).some(node => node.props.role === 'dialog')).toBe(true)
    expect(text(f.root())).toContain('the Steam display name is unchanged')
    nodes(f.root()).find(node => node.type === 'textarea')!.props.onChange({ target: { value: 'Synthetic local note' } }); await f.settle()
    await f.click('Save note')
    expect(f.api.action).toHaveBeenCalledWith({ steamId: base.accounts[1]!.steamId, revision: base.revision, action: 'note', note: 'Synthetic local note' })
    expect(prompt).not.toHaveBeenCalled()
  })

  it('labels hiding as a toolbox-list action and does not claim that Steam credentials or userdata were deleted', async () => {
    const f = await fixture()
    f.button('More actions for small-second').onClick({ currentTarget: { getBoundingClientRect: () => ({ right: 600, bottom: 400 }) } }); await f.settle()
    await f.click('Hide from toolbox')
    expect(f.api.action).toHaveBeenCalledWith({ steamId: base.accounts[1]!.steamId, revision: base.revision, action: 'hide' })
    expect(text(f.root())).toContain('Steam login cache and userdata were not deleted')
  })

  it('does not report a native-cancelled action as completed', async () => {
    const f = await fixture()
    f.api.action.mockResolvedValueOnce({ performed: false, state: base })
    f.button('More actions for small-second').onClick({ currentTarget: { getBoundingClientRect: () => ({ right: 600, bottom: 400 }) } }); await f.settle()
    await f.click('Create switch shortcut')
    expect(text(f.root())).not.toContain('Shortcut created')
  })

  it('restores the toolbox hidden list only on an explicit click', async () => {
    const f = await fixture({ initial: { ...base, hiddenCount: 2 } })
    expect(f.api.restoreHidden).not.toHaveBeenCalled()
    await f.click('Show hidden accounts (2)')
    expect(f.api.restoreHidden).toHaveBeenCalledOnce()
  })

  it.each(['STEAM_CACHE_UNAVAILABLE', 'STEAM_CACHE_INVALID', 'STEAM_CACHE_CHANGED', 'STEAM_CACHE_BUSY',
    'STEAM_CACHE_EXIT_UNCONFIRMED', 'STEAM_CACHE_LAUNCH_FAILED',
    'STEAM_CACHE_WRITE_FAILED', 'STEAM_CACHE_CLIENT_CHANGED', 'STEAM_CACHE_RECOVERY_REQUIRED',
    'secret-fixture-unknown'])('translates error %s without exposing the raw identifier', code => {
    const en = steamCachedAccountsError(code, (_zh, english) => english)
    const zh = steamCachedAccountsError(code, chinese => chinese)
    expect(en).not.toMatch(/\p{Script=Han}/u)
    expect(en).not.toContain(code)
    expect(zh).not.toContain(code)
    expect(en.endsWith('.')).toBe(false)
    expect(zh.endsWith('。')).toBe(false)
  })

  it('requires manual recovery instead of suggesting refresh resolves incomplete switch restoration', () => {
    const message = steamCachedAccountsError('STEAM_CACHE_RECOVERY_REQUIRED', (_zh, english) => english)
    expect(message).toContain('further switching has stopped')
    expect(message).toContain('Keep the recovery record')
    expect(message.toLowerCase()).not.toContain('refresh')
  })

  it('asks for manual Steam exit when the previous process cannot be confirmed stopped', () => {
    const message = steamCachedAccountsError('STEAM_CACHE_EXIT_UNCONFIRMED', (_zh, english) => english)
    expect(message).toContain('Steam may still be running')
    expect(message).toContain('Exit Steam manually')
  })
})

describe('static local cache avatars', () => {
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jA5sAAAAASUVORK5CYII='
  it('accepts a small static data URL but never a remote image, GIF, SVG, frame or animation URL', () => {
    expect(staticCachedAvatarDataUrl(png)).toBe(png)
    for (const value of ['https://avatars.steamstatic.com/avatar.jpg', 'file:///C:/private/avatar.png',
      'data:image/gif;base64,R0lGODlh', 'data:image/svg+xml,<svg/>', 'https://cdn.example/frame.webm']) {
      expect(staticCachedAvatarDataUrl(value)).toBeNull()
    }
  })

  it('requests an avatar only after its own card enters the viewport and never retries in the background', async () => {
    let callback!: IntersectionObserverCallback
    const disconnect = vi.fn(), observe = vi.fn()
    vi.stubGlobal('IntersectionObserver', class { constructor(value: IntersectionObserverCallback) { callback = value } disconnect = disconnect; observe = observe })
    const avatar = vi.fn(async () => png)
    const api: SteamCachedAccountsApi = { state: async () => base, openClient: async () => {}, switchAccount: async () => base, avatar }
    const props = { api, steamId: base.accounts[0]!.steamId, revision: base.revision, name: 'Synthetic', active: true, cache: new Map() }
    let root: ReactElement<any>
    const render = () => {
      hooks.cursor = 0; root = SteamCachedAccountAvatar(props)
      root.props.ref.current = {}
      hooks.effects.splice(0).forEach(effect => effect())
    }
    render()
    expect(avatar).not.toHaveBeenCalled()
    callback([{ isIntersecting: false } as IntersectionObserverEntry], {} as IntersectionObserver)
    expect(avatar).not.toHaveBeenCalled()
    callback([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver)
    for (let index = 0; index < 10; index++) await Promise.resolve()
    render()
    expect(avatar).toHaveBeenCalledExactlyOnceWith({ steamId: props.steamId, revision: base.revision })
    expect(nodes(root!).find(node => node.type === 'img')!.props.src).toBe(png)
    callback([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver)
    expect(avatar).toHaveBeenCalledOnce()
    callback([{ isIntersecting: false } as IntersectionObserverEntry], {} as IntersectionObserver)
    render()
    expect(nodes(root!).find(node => node.type === 'img')).toBeUndefined()
    for (let i = 0; i < 5; i++) {
      callback([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver)
      render()
      expect(nodes(root!).find(node => node.type === 'img')!.props.src).toBe(png)
      callback([{ isIntersecting: false } as IntersectionObserverEntry], {} as IntersectionObserver)
    }
    expect(avatar).toHaveBeenCalledOnce()
    props.active = false; render()
    expect(disconnect).toHaveBeenCalled()
    expect(nodes(root!).find(node => node.type === 'img')).toBeUndefined()
  })

  it('reuses an in-flight avatar lookup after re-entering view and reloads expired or different revisions', async () => {
    vi.useFakeTimers()
    let callback!: IntersectionObserverCallback
    vi.stubGlobal('IntersectionObserver', class { constructor(value: IntersectionObserverCallback) { callback = value } disconnect() {} observe() {} })
    const first = deferred<string | null>(), avatar = vi.fn(async (): Promise<string | null> => png).mockReturnValueOnce(first.promise)
    const api: SteamCachedAccountsApi = { state: async () => base, openClient: async () => {}, switchAccount: async () => base, avatar }
    const props = { api, steamId: base.accounts[0]!.steamId, revision: base.revision, name: 'Synthetic', active: true, cache: new Map() }
    const render = () => {
      hooks.cursor = 0
      const root = SteamCachedAccountAvatar(props)
      root.props.ref.current = {}
      hooks.effects.splice(0).forEach(effect => effect())
      return root
    }
    const show = (inView: boolean) => callback([{ isIntersecting: inView } as IntersectionObserverEntry], {} as IntersectionObserver)
    render(); show(true); show(false); show(true)
    expect(avatar).toHaveBeenCalledOnce()
    first.resolve(png); await vi.advanceTimersByTimeAsync(0)
    expect(nodes(render()).find(node => node.type === 'img')!.props.src).toBe(png)
    show(false); await vi.advanceTimersByTimeAsync(60_001); show(true)
    expect(avatar).toHaveBeenCalledTimes(2)
    props.revision = 'new-list-revision'; render(); show(true)
    expect(avatar).toHaveBeenCalledTimes(3)
    expect(avatar).toHaveBeenLastCalledWith({ steamId: props.steamId, revision: props.revision })
  })

  it('does not create a lazy-load observer when the page is inactive', () => {
    const observer = vi.fn()
    vi.stubGlobal('IntersectionObserver', observer)
    const avatar = vi.fn(async () => png)
    const api: SteamCachedAccountsApi = { state: async () => base, openClient: async () => {}, switchAccount: async () => base, avatar }
    hooks.cursor = 0
    const root = SteamCachedAccountAvatar({ api, steamId: base.accounts[0]!.steamId, revision: base.revision, name: 'Synthetic', active: false })
    ;(root.props as any).ref.current = {}
    hooks.effects.splice(0).forEach(effect => effect())
    expect(observer).not.toHaveBeenCalled()
    expect(avatar).not.toHaveBeenCalled()
  })
})
