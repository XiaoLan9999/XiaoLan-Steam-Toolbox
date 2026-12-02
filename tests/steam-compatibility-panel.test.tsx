import type { ReactElement, ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SteamCompatibilityError, SteamCompatibilityState } from '../src/shared/steam-compatibility'
import type { IpcResult } from '../src/shared/types'
import type { RunAction } from '../src/renderer/src/components/types'

const hooks = vi.hoisted(() => ({ cursor: 0, slots: [] as any[], effects: [] as Array<() => void>, language: 'zh-CN' as 'zh-CN' | 'en', writes: 0 }))
vi.mock('react', async original => {
  const react = await original<typeof import('react')>()
  return { ...react,
    useState: (initial: unknown) => {
      const index = hooks.cursor++
      if (!(index in hooks.slots)) hooks.slots[index] = typeof initial === 'function' ? initial() : initial
      return [hooks.slots[index], (value: unknown) => { hooks.writes++; hooks.slots[index] = typeof value === 'function' ? value(hooks.slots[index]) : value }]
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
vi.mock('../src/renderer/src/i18n', () => ({ useI18n: () => ({ language: hooks.language, t: (zh: string, en: string) => hooks.language === 'en' ? en : zh }) }))
import { SteamCompatibilityPanel } from '../src/renderer/src/components/SteamCompatibilityPanel'

const base = (): SteamCompatibilityState => ({ phase: 'idle', revision: null, checkedAt: null, sourceRouteId: null,
  profiles: [{ sha256: 'a'.repeat(64), fileVersion: '11.23.65.88', capabilities: ['presence', 'identity', 'screenshots'] }], error: null })
const nodes = (value: ReactNode): ReactElement<any>[] => !value || typeof value !== 'object' ? [] : Array.isArray(value)
  ? value.flatMap(nodes) : [value as ReactElement<any>, ...nodes((value as ReactElement<any>).props.children)]
const deferred = <T,>() => { let resolve!: (value: T) => void; let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }

afterEach(() => {
  for (const entry of hooks.slots) entry?.cleanup?.()
  hooks.cursor = 0; hooks.slots = []; hooks.effects = []; hooks.language = 'zh-CN'; hooks.writes = 0
  vi.unstubAllGlobals()
})

async function fixture(options: { language?: 'zh-CN' | 'en'; state?: SteamCompatibilityState; missingBridge?: boolean; runAction?: RunAction } = {}) {
  hooks.language = options.language ?? 'zh-CN'
  const state = options.state ?? base()
  const bridge = { state: vi.fn(async (): Promise<IpcResult<SteamCompatibilityState>> => ({ ok: true, data: state })),
    check: vi.fn(async (): Promise<IpcResult<SteamCompatibilityState>> => ({ ok: true, data: { ...state, phase: 'ready', revision: 1, checkedAt: '2026-11-15T01:02:03Z' } })) }
  vi.stubGlobal('window', { steamCommenter: options.missingBridge ? {} : { steamCompatibility: bridge } })
  const props = { state: options.state, runAction: options.runAction ?? (async (_label, action) => action()) as RunAction }
  let root: ReactElement<any>
  const render = () => { hooks.cursor = 0; root = SteamCompatibilityPanel(props); hooks.effects.splice(0).forEach(effect => effect()); return root }
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); render() }
  const button = () => nodes(root).find(node => node.type === 'button')!.props
  render(); await settle()
  return { bridge, props, render, settle, button, root: () => root, html: () => renderToStaticMarkup(root),
    click: async () => { button().onClick(); await settle() },
    unmount: () => { for (const entry of hooks.slots) entry?.cleanup?.() } }
}

describe('Steam compatibility configuration UI', () => {
  it.each(['zh-CN', 'en'] as const)('explains automatic, bounded data updates without starting work in %s', async language => {
    const f = await fixture({ language, state: base() }), html = f.html()
    expect(html).toContain(language === 'en' ? 'Steam component compatibility profiles' : 'Steam 组件兼容配置')
    expect(html).toContain(language === 'en' ? 'Built-in profiles' : '内置配置')
    expect(html).toContain(language === 'en' ? 'every 30 minutes without UI polling' : '每 30 分钟检查一次已发布配置')
    expect(html).toContain(language === 'en' ? 'without account cookies or system proxy changes' : '不携带账号 Cookie，不修改系统代理')
    expect(html).toContain(language === 'en' ? 'do not block Steam updates, restart Steam, start simulation or resume writes' : '不会禁止 Steam 更新、重启 Steam、自动开始模拟或恢复写入')
    expect(html).toContain(language === 'en' ? 'does not confirm a Steam connection or writable status' : '不表示 Steam 已连接或状态可写')
    expect(f.bridge.state).not.toHaveBeenCalled(); expect(f.bridge.check).not.toHaveBeenCalled()
    expect(html).toContain('<details class="steam-compatibility-profiles">')
    expect(html).not.toMatch(/<details[^>]*\sopen(?:\s|=|>)/)
    if (language === 'en') expect(html).not.toMatch(/\p{Script=Han}/u)
  })

  it('only displays public profile metadata, not unrelated cache paths or account fields', async () => {
    const state = { ...base(), cachePath: 'C:\\SecretCache\\private.json', accountName: 'PRIVATE_ACCOUNT_LABEL' }
    const f = await fixture({ state }), html = f.html()
    expect(html).toContain('11.23.65.88'); expect(html).toContain('SHA-256 aaaaaaaaaaaa')
    expect(html).toContain('免重启截图导入'); expect(html).not.toContain('SecretCache'); expect(html).not.toContain('PRIVATE_ACCOUNT_LABEL')
  })

  it('fetches manually only after a click and uses the returned verified catalog state', async () => {
    const f = await fixture({ state: base() })
    await f.click()
    expect(f.bridge.check).toHaveBeenCalledExactlyOnceWith()
    expect(f.html()).toContain('#1'); expect(f.html()).toContain('兼容配置已就绪')
    expect(f.bridge.state).not.toHaveBeenCalled()
  })

  it('serializes double clicks until the manual operation settles', async () => {
    const f = await fixture({ state: base() }), wait = deferred<IpcResult<SteamCompatibilityState>>()
    f.bridge.check.mockReturnValueOnce(wait.promise)
    f.button().onClick(); f.button().onClick(); await f.settle()
    expect(f.bridge.check).toHaveBeenCalledOnce(); expect(f.button().disabled).toBe(true)
    wait.resolve({ ok: true, data: { ...base(), phase: 'ready', revision: 2 } }); await f.settle()
    expect(f.button().disabled).toBe(false); expect(f.html()).toContain('#2')
  })

  it('does not dispatch when the Main snapshot is already checking', async () => {
    const f = await fixture({ state: { ...base(), phase: 'checking' } })
    expect(f.button().disabled).toBe(true); await f.click(); expect(f.bridge.check).not.toHaveBeenCalled()
  })

  it('disables manual checks honestly when the optional bridge is absent', async () => {
    const f = await fixture({ missingBridge: true })
    expect(f.button().disabled).toBe(true); expect(f.html()).toContain('连接未就绪')
    await f.click(); expect(f.bridge.check).not.toHaveBeenCalled()
  })

  it('handles a null or cancelled action without claiming success or changing its catalog', async () => {
    const runAction: RunAction = async () => null
    const f = await fixture({ state: { ...base(), revision: 3 }, runAction })
    await f.click(); expect(f.html()).toContain('#3'); expect(f.html()).toContain('本次检查未确认完成')
    expect(f.html()).not.toContain('兼容配置已就绪'); expect(f.bridge.check).not.toHaveBeenCalled()
  })

  it('ignores manual completion after unmount rather than mutating a new view', async () => {
    const f = await fixture({ state: base() }), wait = deferred<IpcResult<SteamCompatibilityState>>()
    f.bridge.check.mockReturnValueOnce(wait.promise); f.button().onClick(); await f.settle()
    f.unmount(); const before = hooks.writes
    wait.resolve({ ok: true, data: { ...base(), revision: 99, phase: 'ready' } })
    for (let i = 0; i < 20; i++) await Promise.resolve()
    expect(hooks.writes).toBe(before)
  })

  it('does not let an older manual reply overwrite a newer Main snapshot', async () => {
    const f = await fixture({ state: base() }), wait = deferred<IpcResult<SteamCompatibilityState>>()
    f.bridge.check.mockReturnValueOnce(wait.promise); f.button().onClick(); await f.settle()
    f.props.state = { ...base(), phase: 'ready', revision: 4, checkedAt: '2026-11-15T01:03:00Z' }; f.render(); await f.settle()
    wait.resolve({ ok: true, data: { ...base(), phase: 'error', revision: 2, checkedAt: '2026-11-15T01:02:00Z', error: 'compat.network' } }); await f.settle()
    expect(f.html()).toContain('#4'); expect(f.html()).not.toContain('暂时无法获取兼容配置')
  })

  it('does not expose rejected error messages or stacks', async () => {
    const f = await fixture({ state: base() })
    f.bridge.check.mockRejectedValueOnce(new Error('SECRET_COOKIE C:\\PrivateCache\\account.json'))
    await f.click(); expect(f.html()).toContain('兼容配置检查未完成')
    expect(f.html()).not.toContain('SECRET_COOKIE'); expect(f.html()).not.toContain('PrivateCache')
  })

  it.each(['compat.invalid', 'compat.signature', 'compat.network', 'compat.stale', 'compat.conflict', 'compat.tooNew', 'compat.cache', 'compat.cacheFull', 'compat.unavailable', 'compat.cancelled'] as SteamCompatibilityError[])(
    'localizes %s while retaining profile metadata and qualified cached-use explanation', async error => {
      const f = await fixture({ state: { ...base(), phase: 'error', revision: 2, error } })
      expect(f.html()).toContain('11.23.65.88'); expect(f.html()).toContain('已有配置只在核验通过且匹配时使用')
      expect(f.html()).toContain(error === 'compat.cancelled' ? 'role="status"' : 'role="alert"')
      expect(f.html()).not.toContain('Steam 已验证可写')
    })

  it('uses existing theme tokens without animations or UI polling', () => {
    const css = readFileSync(new URL('../src/renderer/src/components/steam-compatibility-panel.css', import.meta.url), 'utf8')
    expect(css).toContain('var(--text)'); expect(css).toContain('var(--panel-2)')
    expect(css).not.toMatch(/animation:|backdrop-filter:|filter:/)
    const source = readFileSync(new URL('../src/renderer/src/components/SteamCompatibilityPanel.tsx', import.meta.url), 'utf8')
    expect(source).not.toMatch(/setInterval|setTimeout|requestAnimationFrame|\.state\(\)/)
  })
})
