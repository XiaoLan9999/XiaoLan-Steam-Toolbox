import { useEffect, useRef, useState } from 'react'
import {
  isSteamCachedAccountQuickAction, type SteamCachedAccountAction, type SteamCachedAccountsApi, type SteamCachedAccountsError, type SteamCachedAccountsSnapshot
} from '../../../shared/steam-cached-accounts'
import { inspectStaticArtwork } from '../../../shared/artwork'
import { isEnergySavingActive, subscribeEnergySaving } from '../energy-saving'
import { useI18n, type Translate } from '../i18n'
import './game-status.css'
import './steam-account-tools.css'

export function steamCachedAccountsError(code: unknown, t: Translate): string {
  switch (code) {
    case 'STEAM_CACHE_INVALID': return t('Steam 缓存文件无法识别，未修改账号信息', 'The Steam cache could not be read; account information was not changed')
    case 'STEAM_CACHE_CHANGED': return t('所选账号或客户端配置已变化，请核对列表后重新选择账号', 'The selected account or client configuration changed; check the list and choose the account again')
    case 'STEAM_CACHE_BUSY': return t('上一项客户端操作尚未结束，请稍候', 'The previous client operation is still running')
    case 'STEAM_CACHE_EXIT_UNCONFIRMED': return t('尚未确认 Steam 已退出，请手动退出 Steam 后重试', 'Steam may still be running. Exit Steam manually and try again')
    case 'STEAM_CACHE_LAUNCH_FAILED': return t('未能启动 Steam，请手动打开 Steam 并核对登录账号', 'Steam could not be launched. Open Steam manually and check the selected account')
    case 'STEAM_CACHE_WRITE_FAILED': return t('未能安全保存客户端切换设置，已尝试更新列表，请核对后重试', 'The client switch settings could not be saved safely. The list was refreshed where possible; check it before retrying')
    case 'STEAM_CACHE_CLIENT_CHANGED': return t('Steam 进程或安装位置已变化，请确认只运行了一个 Steam 客户端，刷新列表后重试', 'The Steam process or installation changed. Check that only one client is running, refresh the list and retry')
    case 'STEAM_CACHE_RECOVERY_REQUIRED': return t('上次切换设置未完整恢复，已停止继续切换，请保留恢复记录并在 Steam 核对或人工处理', 'The previous switch settings were not fully restored; further switching has stopped. Keep the recovery record and check Steam or resolve it manually')
    case 'STEAM_CACHE_ACTION_UNAVAILABLE': return t('无法打开所选位置或完成操作', 'Could not open the selected location or complete the action')
    default: return t('无法读取本机 Steam 信息，请确认已安装 Steam 并在客户端登录后刷新列表', 'Steam information is unavailable. Check that Steam is installed, sign in through the client and refresh the list')
  }
}

export function staticCachedAvatarDataUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 350_000 || !/^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/.test(value)) return null
  try {
    const bytes = Uint8Array.from(atob(value.slice(value.indexOf(',') + 1)), character => character.charCodeAt(0))
    const info = inspectStaticArtwork(bytes)
    return info.width <= 512 && info.height <= 512 && value.startsWith(`data:image/${info.format === 'png' ? 'png' : 'jpeg'};`) ? value : null
  } catch { return null }
}

const AVATAR_CACHE_TTL_MS = 60_000
const AVATAR_CACHE_LIMIT = 32
const AVATAR_CACHE_ENTRY_LIMIT = 128 * 1024
type AvatarCache = Map<string, { url: string; expiresAt: number }>

export function SteamCachedAccountAvatar({ api, steamId, revision, fallback, name, active, cache }: {
  api: SteamCachedAccountsApi; steamId: string; revision: string; fallback?: string | null; name: string; active: boolean
  cache?: AvatarCache
}): React.JSX.Element {
  const [avatar, setAvatar] = useState<string | null>(null)
  const target = useRef<HTMLSpanElement | null>(null)
  const key = `${revision}:${steamId}`
  useEffect(() => {
    setAvatar(null)
    if (!active || !target.current) return
    const fallbackAvatar = staticCachedAvatarDataUrl(fallback)
    if (!api.avatar || typeof IntersectionObserver === 'undefined') { setAvatar(fallbackAvatar); return }
    let stopped = false
    let pending = false
    let attempted = false
    let inView = false
    const canLoad = () => !stopped && !isEnergySavingActive() && (typeof document === 'undefined' || document.visibilityState !== 'hidden')
    const observer = new IntersectionObserver(records => {
      if (stopped) return
      inView = records.some(record => record.isIntersecting)
      if (!inView) { attempted = false; setAvatar(null); return }
      if (!canLoad()) return
      const cached = cache?.get(key)
      if (cache && cached) {
        cache.delete(key)
        if (cached.expiresAt > Date.now()) { cache.set(key, cached); setAvatar(cached.url); return }
      }
      if (pending || attempted) return
      attempted = pending = true
      setAvatar(fallbackAvatar)
      void api.avatar!({ steamId, revision }).then(value => {
        if (!canLoad()) return
        const url = staticCachedAvatarDataUrl(value)
        if (url && cache && url.length <= AVATAR_CACHE_ENTRY_LIMIT) {
          cache.set(key, { url, expiresAt: Date.now() + AVATAR_CACHE_TTL_MS })
          if (cache.size > AVATAR_CACHE_LIMIT) cache.delete(cache.keys().next().value!)
        }
        if (inView) setAvatar(url ?? fallbackAvatar)
      }, () => undefined).finally(() => { pending = false })
    }, { rootMargin: '0px', threshold: 0 })
    observer.observe(target.current)
    return () => { stopped = true; observer.disconnect() }
  }, [api, steamId, revision, fallback, active, cache, key])
  return <span className="steam-account-avatar" ref={target}>{active && avatar
    ? <img src={avatar} alt="" loading="lazy" decoding="async" draggable={false} referrerPolicy="no-referrer" onError={() => {
      if (cache?.get(key)?.url === avatar) cache.delete(key)
      setAvatar(null)
    }} />
    : <span aria-hidden="true">{Array.from(name.trim())[0]?.toUpperCase() || 'S'}</span>}</span>
}

export function SteamCachedAccountsPanel({ api, visible = true }: {
  api: SteamCachedAccountsApi
  visible?: boolean
}): React.JSX.Element {
  const { t, language } = useI18n()
  const [snapshot, setSnapshot] = useState<SteamCachedAccountsSnapshot | null>(null)
  const [operation, setOperation] = useState<'loading' | 'refresh' | 'switch' | 'action' | 'open-client' | null>(null)
  const [addingAccount, setAddingAccount] = useState(false)
  const [waitingForExit, setWaitingForExit] = useState(false)
  const [error, setError] = useState<SteamCachedAccountsError | 'unavailable' | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [menu, setMenu] = useState<{ steamId: string; x: number; y: number } | null>(null)
  const [noteEditor, setNoteEditor] = useState<{ steamId: string; value: string } | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [avatarsActive, setAvatarsActive] = useState(() => !isEnergySavingActive() && (typeof document === 'undefined' || document.visibilityState !== 'hidden'))
  const generation = useRef(0)
  const pending = useRef(false)
  const quickPending = useRef(new Set<string>())
  const quickRequest = useRef(0)
  const avatarCache = useRef<AvatarCache>(new Map())
  const apply = (value: SteamCachedAccountsSnapshot): void => {
    setSnapshot(value)
    setSelectedId(previous => value.accounts.some(account => account.steamId === previous) ? previous : value.accounts.find(account => account.mostRecent)?.steamId ?? value.accounts[0]?.steamId ?? null)
    setMenu(null)
  }
  useEffect(() => {
    const update = (): void => setAvatarsActive(!isEnergySavingActive() && document.visibilityState !== 'hidden')
    const unsubscribe = subscribeEnergySaving(() => { if (typeof document !== 'undefined') update() })
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', update)
    return () => { unsubscribe(); if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', update) }
  }, [])
  useEffect(() => {
    if (!menu || typeof document === 'undefined') return
    const close = (event: Event): void => {
      const element = event.target as HTMLElement | null
      if (!element?.closest?.('.steam-account-context-menu')) setMenu(null)
    }
    const key = (event: KeyboardEvent): void => { if (event.key === 'Escape') setMenu(null) }
    document.addEventListener('pointerdown', close); document.addEventListener('keydown', key)
    return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', key) }
  }, [menu])
  useEffect(() => {
    const epoch = ++generation.current
    setSnapshot(null); setError(null); setOperation(null); setMenu(null); setNoteEditor(null); setNotice(null); setAddingAccount(false); pending.current = false
    quickPending.current.clear()
    if (visible) {
      setOperation('loading')
      void api.state().then(value => {
        if (epoch === generation.current) apply(value)
      }, () => { if (epoch === generation.current) setError('unavailable') })
        .finally(() => { if (epoch === generation.current) setOperation(null) })
    }
    return () => { generation.current++ }
  }, [api, visible])
  useEffect(() => {
    if (!visible || operation !== null || (error !== null && error !== 'STEAM_CACHE_BUSY') || !(snapshot?.busy || snapshot?.status === 'switching')) return
    const epoch = generation.current
    const timer = setTimeout(() => {
      if (epoch !== generation.current || pending.current) return
      pending.current = true; setOperation('refresh')
      void api.state().then(value => {
        if (epoch === generation.current) {
          apply(value)
          if (!value.busy && value.status !== 'switching') setError(previous => previous === 'STEAM_CACHE_BUSY' ? null : previous)
        }
      }, () => { if (epoch === generation.current) setError('unavailable') })
        .finally(() => { if (epoch === generation.current) { pending.current = false; setOperation(null) } })
    }, 1000)
    return () => clearTimeout(timer)
  }, [api, visible, operation, error, snapshot?.busy, snapshot?.status])
  const restarting = operation === 'switch' || operation === 'open-client'
  useEffect(() => {
    setWaitingForExit(false)
    if (!visible || !restarting || snapshot?.steamRunning === false) return
    const timer = setTimeout(() => setWaitingForExit(true), 1500)
    return () => clearTimeout(timer)
  }, [visible, restarting, snapshot?.steamRunning])
  const addBusy = (operation !== null && operation !== 'loading') || snapshot?.busy === true || snapshot?.status === 'switching' ||
    snapshot?.error === 'STEAM_CACHE_RECOVERY_REQUIRED' || error === 'STEAM_CACHE_RECOVERY_REQUIRED'
  const busy = addBusy || operation === 'loading'
  const addAccount = async (): Promise<void> => {
    if (!visible || addBusy || pending.current || !api.openClient) return
    // The chooser needs no cached identity. Discard any in-flight initial list read.
    if (operation === 'loading') generation.current++
    const epoch = generation.current
    pending.current = true
    quickRequest.current++
    setOperation('open-client'); setAddingAccount(false); setMenu(null); setError(null); setNotice(null)
    try {
      await api.openClient()
      if (epoch === generation.current) {
        setAddingAccount(true)
        setSnapshot(previous => previous && { ...previous, status: 'idle', error: null })
      }
    } catch (failure) {
      if (epoch !== generation.current) return
      const code = failure && typeof failure === 'object' && 'code' in failure ? failure.code : null
      // A failed launch can still have stopped the previous client. Refresh without repeating the restart.
      try { const current = await api.state(); if (epoch === generation.current) apply(current) } catch { /* Keep the restart error visible. */ }
      if (epoch === generation.current) setError(typeof code === 'string' && code.startsWith('STEAM_CACHE_')
        ? code as SteamCachedAccountsError : 'STEAM_CACHE_LAUNCH_FAILED')
    } finally {
      if (epoch === generation.current) { pending.current = false; setOperation(null) }
    }
  }
  const run = async (steamId?: string, mode?: 'online' | 'offline'): Promise<void> => {
    if (!visible || pending.current || steamId && (busy || !snapshot?.revision || !snapshot.accounts.some(account => account.steamId === steamId))) return
    const epoch = generation.current
    pending.current = true; setOperation(steamId ? 'switch' : 'refresh'); setError(null); setNotice(null); setMenu(null)
    if (steamId) { setSelectedId(steamId); setAddingAccount(false) }
    let refreshed = false
    try {
      const value = steamId ? await api.switchAccount({ steamId, revision: snapshot!.revision, ...(mode ? { mode } : {}) }) : await api.state()
      if (epoch === generation.current) {
        if (steamId && (value.busy || value.status === 'switching' || !value.revision)) {
          refreshed = true
          // A list refresh must not hide why the switch failed.
          if (value.error) setError(value.error)
          const current = await api.state()
          if (epoch === generation.current) apply(current)
        } else {
          apply(value)
          if (addingAccount && !value.error && value.accounts.some(account => !snapshot?.accounts.some(old => old.steamId === account.steamId))) setAddingAccount(false)
        }
      }
    } catch (failure) {
      const code = failure && typeof failure === 'object' && 'code' in failure ? failure.code : null
      if (epoch === generation.current) {
        if (steamId && !refreshed) {
          try { const value = await api.state(); if (epoch === generation.current) apply(value) } catch { /* A refresh failure must not hide the original switch error. */ }
        }
        if (epoch === generation.current) setError(previous => previous ?? (typeof code === 'string' ? code as SteamCachedAccountsError : 'unavailable'))
      }
    } finally {
      if (epoch === generation.current) { pending.current = false; setOperation(null) }
    }
  }
  const action = async (kind: SteamCachedAccountAction['action'], steamId: string, note?: string): Promise<void> => {
    if (!visible || !api.action || !snapshot?.revision || !snapshot.accounts.some(account => account.steamId === steamId)) return
    const epoch = generation.current
    if (isSteamCachedAccountQuickAction(kind)) {
      const key = `${kind}:${steamId}`
      if (quickPending.current.has(key)) return
      const request = ++quickRequest.current
      quickPending.current.add(key)
      setMenu(null); setError(null); setNotice(null)
      try {
        const result = await api.action({ steamId, revision: snapshot.revision, action: kind })
        if (epoch !== generation.current || request !== quickRequest.current || !result.performed) return
        setNotice(kind === 'userdata' ? t('已打开 userdata 文件夹', 'Opened the userdata folder')
          : kind === 'profile' ? t('已请求打开 Steam 个人资料', 'Requested to open the Steam profile')
            : t('已复制所选账号资料', 'Selected account information copied'))
      } catch (failure) {
        if (epoch !== generation.current || request !== quickRequest.current) return
        const code = failure && typeof failure === 'object' && 'code' in failure ? failure.code : null
        setError(typeof code === 'string' ? code as SteamCachedAccountsError : 'unavailable')
      } finally { if (epoch === generation.current) quickPending.current.delete(key) }
      return
    }
    if (pending.current || busy) return
    pending.current = true; setOperation('action'); setError(null); setNotice(null); setMenu(null)
    try {
      const result = await api.action({ steamId, revision: snapshot.revision, action: kind, ...(kind === 'note' ? { note: note ?? '' } : {}) })
      if (epoch === generation.current) {
        if (result.state) apply(result.state)
        if (result.performed) {
          setNotice(kind === 'hide' ? t('已从工具箱列表隐藏，未删除 Steam 登录缓存或 userdata', 'Hidden from the toolbox list; Steam login cache and userdata were not deleted')
            : kind === 'note' ? t('本地备注已保存', 'Local note saved') : t('快捷方式已创建', 'Shortcut created'))
          if (kind === 'note') setNoteEditor(null)
        }
      }
    } catch (failure) {
      const code = failure && typeof failure === 'object' && 'code' in failure ? failure.code : null
      if (epoch === generation.current) setError(typeof code === 'string' ? code as SteamCachedAccountsError : 'unavailable')
    } finally { if (epoch === generation.current) { pending.current = false; setOperation(null) } }
  }
  const restore = async (): Promise<void> => {
    if (!visible || pending.current || !api.restoreHidden) return
    const epoch = generation.current
    pending.current = true; setOperation('action'); setError(null); setNotice(null)
    try { const state = await api.restoreHidden(); if (epoch === generation.current) apply(state) }
    catch { if (epoch === generation.current) setError('unavailable') }
    finally { if (epoch === generation.current) { pending.current = false; setOperation(null) } }
  }
  const showMenu = (steamId: string, x: number, y: number): void => {
    if (busy || !visible) return
    setSelectedId(steamId)
    const width = typeof window === 'undefined' ? 1320 : window.innerWidth
    const height = typeof window === 'undefined' ? 860 : window.innerHeight
    setMenu({ steamId, x: Math.max(8, Math.min(x, width - 250)), y: Math.max(8, Math.min(y, height - 430)) })
  }
  const menuAccount = snapshot?.accounts.find(account => account.steamId === menu?.steamId)
  const shownError = restarting ? null : snapshot?.error === 'STEAM_CACHE_RECOVERY_REQUIRED' ? snapshot.error : error ?? snapshot?.error
  const showClientState = !restarting && !addingAccount && !shownError
  return <section className="game-status-panel steam-cached-accounts-panel" hidden={!visible} aria-label={t('Steam 客户端缓存账号', 'Steam client cached accounts')}>
    <section className="game-status-card">
      <div className="game-status-section-title"><div><h2>{t('Steam 记住的账号', 'Accounts remembered by Steam')}</h2>
        <p>{t('本机缓存，不是工具箱账号', 'Local cache, not toolbox accounts')}</p></div>
        <div className="game-status-actions">
          <button type="button" className="primary" aria-describedby="steam-restart-warning" disabled={addBusy || !visible || !api.openClient} onClick={() => void addAccount()}>{t('新增账号', 'Add account')}</button>
          <button type="button" disabled={operation !== null || !visible} onClick={() => void run()}>{operation === 'refresh' || operation === 'loading' ? t('正在读取…', 'Reading…') : t('刷新列表', 'Refresh list')}</button>
        </div>
      </div>
      <div className="game-status-notice steam-account-switch-help">
        <strong id="steam-restart-warning">{t('新增或切换账号时，工具箱会请求 Steam 正常退出，再自动打开。请先保存游戏进度', 'Save your game first. When you add or switch accounts, the toolbox asks Steam to exit normally and then restarts it')}</strong>
        <p>{t('双击账号卡片可直接切换。若 Steam 弹出提示，请在客户端确认', 'Double-click a card to switch. Confirm any prompts in Steam')}</p>
      </div>
      {restarting && <p className="game-status-notice info" role="status">{waitingForExit
        ? t('正在等待 Steam 退出，请检查客户端是否有待确认的提示…', 'Waiting for Steam to exit. Check Steam for any prompts…')
        : operation === 'open-client' ? t('正在打开 Steam 登录界面…', 'Opening Steam sign-in…') : t('正在切换 Steam 账号…', 'Switching Steam accounts…')}</p>}
      {addingAccount && <p className="game-status-notice info" role="status">{t(
        '若 Steam 显示账号选择页，请点「添加账号」。在 Steam 中亲自登录新账号并勾选「记住我」，完成后回到这里点「刷新列表」',
        'If Steam shows the account chooser, select “Add account”. Sign in to your new account in Steam, select “Remember me”, then return here and select “Refresh list”'
      )}</p>}
      {showClientState && snapshot && <p className="game-status-live-meta">{snapshot.steamRunning ? t('检测到 Steam 正在运行', 'Steam is currently running') : t('未检测到运行中的 Steam', 'No running Steam client detected')}{' · '}{t(`${snapshot.accounts.length} 个本机账号`, `${snapshot.accounts.length} local accounts`)}</p>}
      {showClientState && snapshot?.status === 'awaiting-login' && <p className="game-status-notice info" role="status">{t('已请求启动 Steam，请在客户端核对账号并完成可能出现的验证；这不代表已登录成功', 'Steam was asked to launch; check the account and complete any verification in the client. This does not confirm a successful sign-in')}</p>}
      {showClientState && snapshot?.status === 'cancelled' && <p className="game-status-notice info" role="status">{t('已取消本次切换', 'This switch was cancelled')}</p>}
      {shownError && <p className="game-status-notice error" role="alert">{steamCachedAccountsError(shownError, t)}</p>}
      {notice && <p className="game-status-notice success" role="status">{notice}</p>}
      {Boolean(snapshot?.hiddenCount) && api.restoreHidden && <div className="game-status-actions"><button disabled={operation !== null || !visible} onClick={() => void restore()}>{t(`显示已隐藏账号（${snapshot!.hiddenCount}）`, `Show hidden accounts (${snapshot!.hiddenCount})`)}</button></div>}
      {snapshot && snapshot.accounts.length > 0 ? <div className="steam-account-grid" aria-label={t('本机账号卡片', 'Local account cards')}>
        {snapshot.accounts.map(account => <article key={account.steamId} className={`steam-account-card${selectedId === account.steamId ? ' selected' : ''}`}
          onContextMenu={event => { event.preventDefault(); showMenu(account.steamId, event.clientX, event.clientY) }}>
          <button className="steam-account-select" aria-pressed={selectedId === account.steamId} aria-label={t(`选择账号 ${account.accountName || account.displayName}`, `Select account ${account.accountName || account.displayName}`)}
            onClick={() => { setSelectedId(account.steamId); setMenu(null) }} onDoubleClick={event => { if (event.button === 0) void run(account.steamId) }}>
            <SteamCachedAccountAvatar key={snapshot.revision} api={api} steamId={account.steamId} revision={snapshot.revision} fallback={account.avatarDataUrl} name={account.displayName || account.accountName} active={visible && avatarsActive} cache={avatarCache.current} />
            <span className="steam-account-name" title={account.note || account.displayName || account.accountName}>{account.note || account.displayName || account.accountName}</span>
            <small className="steam-account-login">{account.accountName}</small>
          </button>
          <div className="steam-account-card-details"><div className="steam-account-quick-actions">
            {api.action ? <>
              <button type="button" className="steam-account-quick" aria-label={t(`复制 ${account.accountName} 的 SteamID64`, `Copy SteamID64 for ${account.accountName}`)}
                title={t('点击复制 SteamID64', 'Click to copy SteamID64')} disabled={!visible || !snapshot.revision} onClick={() => void action('copy-id', account.steamId)}><code className="steam-account-id">{account.steamId}</code></button>
              <button type="button" className="steam-account-quick" aria-label={t(`打开 ${account.accountName} 的 userdata`, `Open userdata for ${account.accountName}`)}
                disabled={!visible || !snapshot.revision} onClick={() => void action('userdata', account.steamId)}>userdata</button>
            </> : <code className="steam-account-id">{account.steamId}</code>}
          </div>
            <span>{account.remembered ? t('已记住账号', 'Account remembered') : t('可能需要验证', 'Verification may be needed')}</span>
            {account.lastLoginAt && Number.isFinite(Date.parse(account.lastLoginAt)) && <time dateTime={account.lastLoginAt}>{new Date(account.lastLoginAt).toLocaleString(language === 'en' ? 'en-US' : 'zh-CN')}</time>}
            {account.mostRecent && <strong>{t('上次使用', 'Most recently used')}</strong>}</div>
          <div className="steam-account-card-actions"><button className="primary" disabled={busy || !visible || !snapshot.revision} aria-label={t(`切换 Steam 到 ${account.accountName || account.displayName}`, `Switch Steam to ${account.accountName || account.displayName}`)}
            aria-describedby="steam-restart-warning" onClick={() => void run(account.steamId)}>{operation === 'switch' ? t('切换中…', 'Switching…') : t('切换', 'Switch')}</button>
            <button className="ghost steam-account-more" disabled={busy || !visible} aria-label={t(`${account.accountName || account.displayName} 的更多操作`, `More actions for ${account.accountName || account.displayName}`)} aria-haspopup="menu"
              onClick={event => { const box = event.currentTarget.getBoundingClientRect(); showMenu(account.steamId, box.right, box.bottom) }}>…</button></div>
        </article>)}
      </div> : !busy && showClientState && <div className="game-status-empty"><h3>{t('暂无可读取的客户端账号', 'No cached client accounts found')}</h3>
      </div>}
    </section>
    {menu && menuAccount && <div className="steam-account-context-menu" role="menu" aria-label={t('账号操作菜单', 'Account actions menu')} style={{ left: menu.x, top: menu.y }}>
      <strong>{menuAccount.note || menuAccount.displayName || menuAccount.accountName}</strong>
      {api.action && <>
        <button role="menuitem" onClick={() => void action('copy-id', menuAccount.steamId)}>{t('复制 SteamID64', 'Copy SteamID64')}</button>
        <button role="menuitem" onClick={() => void action('userdata', menuAccount.steamId)}>{t('打开 userdata', 'Open userdata')}</button>
      </>}
      <details><summary>{t('启动方式', 'Launch mode')}</summary><button role="menuitem" aria-describedby="steam-restart-warning" onClick={() => void run(menuAccount.steamId, 'online')}>{t('在线方式启动', 'Start in online mode')}</button>
        <button role="menuitem" aria-describedby="steam-restart-warning" onClick={() => void run(menuAccount.steamId, 'offline')}>{t('离线方式启动', 'Start in offline mode')}</button></details>
      {api.action && <><details><summary>{t('复制账号资料', 'Copy account information')}</summary>
        <button role="menuitem" onClick={() => void action('copy-login', menuAccount.steamId)}>{t('复制登录账号', 'Copy login name')}</button>
        <button role="menuitem" onClick={() => void action('copy-name', menuAccount.steamId)}>{t('复制显示名称', 'Copy display name')}</button></details>
        <button role="menuitem" onClick={() => void action('profile', menuAccount.steamId)}>{t('打开 Steam 个人资料', 'Open Steam profile')}</button>
        <button role="menuitem" onClick={() => { setNoteEditor({ steamId: menuAccount.steamId, value: menuAccount.note || '' }); setMenu(null) }}>{t('修改本地备注', 'Edit local note')}</button>
        <button role="menuitem" onClick={() => void action('shortcut', menuAccount.steamId)}>{t('创建切换快捷方式', 'Create switch shortcut')}</button>
        <button className="danger-text" role="menuitem" onClick={() => void action('hide', menuAccount.steamId)}>{t('从工具箱隐藏', 'Hide from toolbox')}</button></>}
    </div>}
    {noteEditor && <div className="modal-backdrop"><section className="modal steam-account-note-dialog" role="dialog" aria-modal="true" aria-label={t('修改本地备注', 'Edit local note')}>
      <h3>{t('本地备注', 'Local note')}</h3><p>{t('仅在工具箱中显示，不修改 Steam 昵称', 'Shown only in the toolbox; the Steam display name is unchanged')}</p>
      <textarea aria-label={t('账号本地备注', 'Local account note')} maxLength={80} value={noteEditor.value} disabled={busy} onChange={event => setNoteEditor({ ...noteEditor, value: event.target.value })} />
      <div className="game-status-actions"><button disabled={busy} onClick={() => setNoteEditor(null)}>{t('取消', 'Cancel')}</button><button className="primary" disabled={busy || noteEditor.value.length > 80} onClick={() => void action('note', noteEditor.steamId, noteEditor.value)}>{t('保存备注', 'Save note')}</button></div>
    </section></div>}
  </section>
}
