import { useEffect, useRef, useState } from 'react'
import type { SteamCompatibilityCapability, SteamCompatibilityError, SteamCompatibilityState } from '../../../shared/steam-compatibility'
import { useI18n, type Translate } from '../i18n'
import { UiError, unwrap } from '../ui'
import type { RunAction } from './types'
import './steam-compatibility-panel.css'

const messages: Record<SteamCompatibilityError, [string, string]> = {
  'compat.invalid': ['兼容配置格式无法核验，未加载新配置', 'The compatibility data could not be validated; no new profile was loaded'],
  'compat.signature': ['兼容配置签名校验失败，未加载新配置', 'The compatibility signature could not be verified; no new profile was loaded'],
  'compat.network': ['暂时无法获取兼容配置，请稍后重试', 'Compatibility profiles could not be fetched; try again later'],
  'compat.stale': ['收到的兼容配置版本较旧，未替换现有配置', 'An older compatibility catalog was rejected; the existing catalog was not replaced'],
  'compat.conflict': ['兼容配置内容冲突，未加载新配置', 'Conflicting compatibility data was rejected; no new profile was loaded'],
  'compat.tooNew': ['该兼容配置需要更高版本工具箱，请先更新软件', 'This compatibility catalog requires a newer toolbox version; update the app first'],
  'compat.cache': ['本地兼容配置无法安全读取或保存，请稍后重试', 'The local compatibility cache could not be read or saved safely; try again later'],
  'compat.cacheFull': ['兼容配置缓存空间不足，未加载新配置', 'The compatibility cache is full; no new profile was loaded'],
  'compat.unavailable': ['尚无可用的匹配配置，请等待适配后再检查', 'No matching profile is available yet; check again after support is published'],
  'compat.cancelled': ['本次兼容配置检查已取消', 'The compatibility check was cancelled']
}

export function steamCompatibilityMessage(code: unknown, t: Translate): string {
  return typeof code === 'string' && Object.hasOwn(messages, code)
    ? t(...messages[code as SteamCompatibilityError])
    : t('兼容配置检查未完成，请稍后重试', 'The compatibility check did not complete; try again later')
}

function capabilityLabel(capability: SteamCompatibilityCapability, t: Translate): string {
  switch (capability) {
    case 'presence': return t('游戏状态与模拟', 'Game presence and simulation')
    case 'identity': return t('本机身份读取', 'Local identity reads')
    case 'screenshots': return t('免重启截图导入', 'Live screenshot import')
    default: return t('未支持的能力', 'Unsupported capability')
  }
}

function notOlder(candidate: SteamCompatibilityState, current: SteamCompatibilityState | undefined): boolean {
  if (!current) return true
  const incoming = candidate.revision ?? -1, existing = current.revision ?? -1
  if (incoming !== existing) return incoming > existing
  return (Date.parse(candidate.checkedAt ?? '') || 0) >= (Date.parse(current.checkedAt ?? '') || 0)
}

export function SteamCompatibilityPanel({ state, runAction }: {
  state?: SteamCompatibilityState; runAction: RunAction
}): React.JSX.Element {
  const { language, t } = useI18n()
  const [current, setCurrent] = useState(state)
  const [checking, setChecking] = useState(false)
  const [localError, setLocalError] = useState<string | null>(null)
  const [notCompleted, setNotCompleted] = useState(false)
  const currentRef = useRef(state)
  const pending = useRef(false)
  const generation = useRef(0)
  const stateVersion = useRef(0)
  useEffect(() => {
    generation.current++
    return () => { generation.current++; pending.current = false }
  }, [])
  useEffect(() => {
    stateVersion.current++
    currentRef.current = state
    setCurrent(state)
  }, [state])
  const bridge = typeof window === 'undefined' ? undefined : window.steamCommenter?.steamCompatibility
  const connected = typeof bridge?.check === 'function'
  const busy = checking || current?.phase === 'checking'
  const error = localError ?? current?.error
  const checkedDate = current?.checkedAt ? new Date(current.checkedAt) : null
  const checkedAt = checkedDate && Number.isFinite(checkedDate.getTime())
    ? new Intl.DateTimeFormat(language === 'en' ? 'en-US' : 'zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(checkedDate)
    : t('尚未检查', 'Not checked yet')
  const phase = current?.phase ?? 'idle'
  const phaseLabels: Record<SteamCompatibilityState['phase'], string> = {
    idle: t('按需自动获取', 'Fetched automatically when needed'),
    checking: t('正在检查兼容配置…', 'Checking compatibility profiles…'),
    ready: t('兼容配置已就绪', 'Compatibility profiles available'),
    unavailable: t('等待匹配配置', 'Waiting for a matching profile'),
    error: t('兼容配置检查未完成', 'Compatibility check incomplete')
  }
  const check = async (): Promise<void> => {
    if (!connected || busy || pending.current || !bridge) return
    const epoch = generation.current, revision = stateVersion.current
    pending.current = true; setChecking(true); setLocalError(null); setNotCompleted(false)
    try {
      const next = await runAction(t('检查 Steam 兼容配置', 'Checking Steam compatibility profiles'), async () => unwrap(await bridge.check()))
      if (epoch !== generation.current) return
      if (next) {
        if (stateVersion.current === revision || notOlder(next, currentRef.current)) { currentRef.current = next; setCurrent(next) }
      } else setNotCompleted(true)
    } catch (failure) {
      if (epoch === generation.current) setLocalError(failure instanceof UiError && Object.hasOwn(messages, failure.code) ? failure.code : 'failed')
    } finally {
      if (epoch === generation.current) { pending.current = false; setChecking(false) }
    }
  }
  return <section className="steam-compatibility-panel" aria-labelledby="steam-compatibility-heading">
    <header className="steam-compatibility-heading"><h3 id="steam-compatibility-heading">{t('Steam 组件兼容配置', 'Steam component compatibility profiles')}</h3>
      <span className={`steam-compatibility-phase phase-${phase}`} role="status">{phaseLabels[phase]}</span></header>
    <p>{t('默认在本机功能需要时自动获取；用过后每 30 分钟检查一次已发布配置，不进行界面轮询', 'Profiles are fetched automatically when local features need them; after use, published profiles are checked every 30 minutes without UI polling')}</p>
    <dl className="steam-compatibility-meta">
      <div><dt>{t('配置版本', 'Catalog revision')}</dt><dd>{current?.revision === null || current?.revision === undefined ? t('内置配置', 'Built-in profiles') : `#${current.revision}`}</dd></div>
      <div><dt>{t('上次检查', 'Last checked')}</dt><dd>{checkedAt}</dd></div>
    </dl>
    <div className="steam-compatibility-actions"><button type="button" disabled={!connected || busy} onClick={() => void check()}>
      {busy ? t('正在检查…', 'Checking…') : t('检查兼容配置', 'Check compatibility profiles')}</button></div>
    {!connected && <p className="steam-compatibility-notice" role="status">{t('此版本的兼容配置连接未就绪，请使用完整新版工具箱', 'The compatibility bridge is unavailable; reopen the complete new toolbox version')}</p>}
    {error && <p className={`steam-compatibility-notice${error === 'compat.cancelled' ? '' : ' error'}`} role={error === 'compat.cancelled' ? 'status' : 'alert'}>{steamCompatibilityMessage(error, t)}</p>}
    {notCompleted && <p className="steam-compatibility-notice" role="status">{t('本次检查未确认完成，未由界面替换已有配置', 'This check did not confirm completion; the interface did not replace existing profiles')}</p>}
    <details className="steam-compatibility-profiles"><summary>{t('已支持版本', 'Supported versions')} ({current?.profiles.length ?? 0})</summary>
      {current?.profiles.length ? <ul>{current.profiles.map(profile => <li key={profile.sha256}>
        <strong>{profile.fileVersion}</strong><span>{profile.capabilities.map(capability => capabilityLabel(capability, t)).join(' · ')}</span>
        <code title={profile.sha256}>SHA-256 {profile.sha256.slice(0, 12)}…</code>
      </li>)}</ul> : <p>{t('尚无可展示的兼容版本', 'No compatibility versions are available to display')}</p>}
    </details>
    <p className="steam-compatibility-note">{t('下载配置使用固定公钥校验签名，组件还需精确匹配本机 DLL。已有配置只在核验通过且匹配时使用；此列表不表示 Steam 已连接或状态可写', 'Downloaded profiles are verified with a pinned public key and must exactly match the local DLL. Existing profiles are used only when verified and matching; this list does not confirm a Steam connection or writable status')}</p>
    <p className="steam-compatibility-note">{t('检查复用更新设置的内置／自定义线路，不携带账号 Cookie，不修改系统代理。不会禁止 Steam 更新、重启 Steam、自动开始模拟或恢复写入；新配置仅在下次连接时应用', 'Checks reuse the built-in and custom routes from update settings, without account cookies or system proxy changes. They do not block Steam updates, restart Steam, start simulation or resume writes; new profiles apply only on the next connection')}</p>
  </section>
}
