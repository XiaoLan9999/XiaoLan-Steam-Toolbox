import { useCallback, useEffect, useRef, useState } from 'react'
import type { AccountView, IpcResult, SteamFriendCommenterApi } from '../../../shared/types'
import type { CloudAccountState, CloudPreview, CloudProfileStatus, CloudSteamLinks, CloudTarget } from '../../../shared/toolbox-cloud'
import { useI18n, type Translate } from '../i18n'
import type { RunAction } from './types'
import './toolbox-cloud.css'

type CloudApi = NonNullable<SteamFriendCommenterApi['cloud']>
type Request = <T>(label: string, action: () => Promise<IpcResult<T>>) => Promise<IpcResult<T> | null>
type Mode = 'login' | 'register'
type Direction = 'inspect' | 'upload' | 'download'

function message(code: string, t: Translate): string {
  switch (code) {
    case 'PASSWORD_MISMATCH':
      return t('两次输入的密码不一致', 'Passwords do not match')
    case 'CLOUD_LINK_LOGIN_REQUIRED':
    case 'STATUS_CHECK_UNAVAILABLE':
    case 'CLOUD_LINK_UNVERIFIED':
      return t('未能验证当前 Steam 账号，请检查网络或重新登录 Steam 后再试', 'Could not verify Steam. Check the connection or sign in to Steam again.')
    case 'CLOUD_LINK_BUSY':
      return t('正在更新绑定，请稍后重试', 'Links are being updated. Try again shortly.')
    case 'CLOUD_LINK_CHANGED':
    case 'STATUS_CHECK_ACCOUNT_CHANGED':
    case 'listSync.error.unlinked':
      return t('绑定已变化，请重新打开工具箱账号并核对 SteamID', 'The link changed. Reopen Toolbox account and check the SteamID.')
    case 'cloud.error.linkUnconfirmed':
      return t('服务器未确认此次更改，请刷新核对绑定状态', 'The server did not confirm the change. Refresh to check the link.')
    case 'cloud.error.linksUnsupported':
      return t('当前服务器不支持绑定，请先更新同步服务', 'Update the sync server to support Steam links.')
    case 'cloud.error.linkLimit':
      return t('已达绑定上限或请求过于频繁，请检查已绑定账号后重试', 'Check existing links or wait before trying again.')
    case 'CLOUD_PROFILE_PULL_FIRST':
      return t('云端名单已更新。请先预览并下载，核对后再预览并上传本机改动', 'The cloud lists changed. Preview and download first, then preview and upload your local changes')
    case 'listSync.error.tooLarge':
    case 'listSync.error.document':
    case 'LIST_SYNC_INVALID':
      return t('云端数据格式或大小校验失败，请检查所用服务的版本', 'The data format or size was rejected. Check the version of your sync service')
    case 'cloud.error.invalidInput':
      return t('用户名需为 3–32 个字母、数字或 . _ -，密码需为 12–128 个字符', 'Use 3–32 letters, numbers or . _ - for the username and 12–128 characters for the password')
    case 'cloud.error.credentials':
      return t('用户名或工具箱密码不正确，请重新输入', 'The toolbox username or password is incorrect. Try again')
    case 'cloud.error.usernameTaken':
      return t('该工具箱用户名已被使用，请更换用户名或登录', 'This username is taken. Choose another username or sign in')
    case 'cloud.error.registrationClosed':
      return t('此服务器暂未开放注册，请联系服务器管理员', 'Registration is closed on this server. Contact its administrator')
    case 'cloud.error.rateLimited':
      return t('操作过于频繁，请稍后重试', 'Too many attempts. Wait before trying again')
    case 'cloud.error.session':
    case 'cloud.error.sessionChanged':
      return t('工具箱登录已失效或已更换，请重新登录并预览', 'Your toolbox session expired or changed. Sign in and preview again')
    case 'cloud.error.persistence':
      return t('无法保存本机登录状态，请关闭记住登录后重试', 'Could not save this login on the device. Clear Remember and retry')
    case 'cloud.error.logoutUnconfirmed':
      return t('本机已退出，服务器暂未确认撤销会话', 'Signed out locally. The server did not confirm session revocation')
    case 'cloud.error.registerUnconfirmed':
      return t('服务器可能已创建账号，请先尝试登录', 'The account may have been created. Try signing in')
    case 'cloud.error.server':
    case 'listSync.error.server':
      return t('服务响应异常，请核对服务器地址及版本', 'Unexpected server response. Check the sync address and service version')
    case 'listSync.error.origin':
      return t('请填写服务器的 HTTPS 根地址，或已建立的本机隧道地址', 'Enter the HTTPS origin of your server or the address of your local tunnel')
    case 'cloud.error.connection':
    case 'listSync.error.connection':
      return t('无法连接服务器，请检查地址、网络或 SSH 隧道', 'Could not reach the server. Check the address, network or SSH tunnel')
    case 'listSync.error.uncertainWrite':
      return t('服务器可能已保存数据，请重新预览并核对', 'The server may have saved the data. Preview again and check')
    case 'CLOUD_PROFILE_PREVIEW':
    case 'CLOUD_PROFILE_CHANGED':
    case 'CLOUD_PROFILE_UNLINKED':
    case 'listSync.error.conflict':
      return t('云端版本已变化，请重新预览并选择同步方向', 'Preview the current cloud version and choose a sync direction again')
    case 'cloud.error.busy':
    case 'CLOUD_PROFILE_BUSY':
      return t('正在同步，请等待完成后重试', 'A sync is running. Wait for it to finish and retry')
    case 'ACCOUNT_NOT_ACTIVE':
    case 'LIST_SYNC_OWNER_MISMATCH':
      return t('当前 Steam 账号已改变，请重新选择名单所属账号', 'Select the Steam account that owns the lists again')
    default: return t('操作未完成，请检查连接和账号后重试', 'The operation did not finish. Check your connection and account, then retry')
  }
}

function previewText(kind: CloudTarget['kind'], data: CloudPreview, operation: Direction, t: Translate): string {
  if (data.revision === null) return t('云端还没有这份数据。可以保存本机的第一份副本', 'No cloud copy yet. You can save the first copy from this computer')
  if (kind === 'settings') {
    if (operation === 'download') return t('已应用云端设置', 'Cloud settings applied')
    if (operation === 'upload') return t('本机设置已保存到云端', 'Local settings saved to cloud')
    const settings = data.settings
    if (!settings) return t('未能读取设置，请重新预览', 'Could not read these settings. Preview again')
    const close = settings.windowCloseMode === 'ask' ? t('每次询问', 'ask') : settings.windowCloseMode === 'tray' ? t('托盘', 'tray') : t('退出', 'quit')
    return t('云端设置', 'Cloud settings') + ' · ' + (settings.language === 'en' ? 'English' : t('中文', 'Chinese'))
      + ' · ' + (settings.theme === 'dark' ? t('暗夜', 'dark') : t('浅色', 'light'))
      + ' · ' + (settings.energySavingEnabled ? t('已启用节能', 'energy saving on') : t('已关闭节能', 'energy saving off'))
      + ' · ' + t('关窗时', 'on close') + ' ' + close
  }
  const counts = t(`黑名单 ${data.blacklist ?? 0} 人，分组 ${data.groups ?? 0} 个，分组成员关系 ${data.members ?? 0} 条`,
    `Blacklist entries: ${data.blacklist ?? 0}, groups: ${data.groups ?? 0}, memberships: ${data.members ?? 0}`)
  let result = (operation === 'download' ? t('本机已添加', 'Added locally') : t('云端名单', 'Cloud lists')) + ' · ' + counts
  if (data.removedBlacklist || data.removedGroups || data.removedMembers) {
    result += (operation === 'download' ? t('。已从本机移除', '. Removed locally') : t('。下载将从本机移除', '. A download will remove locally'))
      + t(`：黑名单 ${data.removedBlacklist ?? 0} 人，分组 ${data.removedGroups ?? 0} 个，成员关系 ${data.removedMembers ?? 0} 条`,
        `: ${data.removedBlacklist ?? 0} blacklist entries, ${data.removedGroups ?? 0} groups, ${data.removedMembers ?? 0} memberships`)
  }
  if (data.skipped) result += t(`。另有 ${data.skipped} 位好友尚未保存在本机，刷新好友后可再合并`, `. ${data.skipped} friends are missing locally. Refresh friends and merge again`)
  return result
}

function CloudResource({ api, target, busy, request }: {
  api: CloudApi; target: CloudTarget; busy: boolean; request: Request
}): React.JSX.Element {
  const { t } = useI18n()
  const [preview, setPreview] = useState<CloudPreview | null>(null)
  const [result, setResult] = useState<{ data: CloudPreview; operation: Direction } | null>(null)
  const [error, setError] = useState('')
  const [status, setStatus] = useState<CloudProfileStatus | null>(null)
  const { sessionId, kind, accountId } = target
  const settings = kind === 'settings'
  const readStatus = useCallback(async () => {
    const response = await api.status({ sessionId, kind, accountId }).catch(() => null)
    return response?.ok ? response.data : null
  }, [api, sessionId, kind, accountId])
  const watchStatus = status?.auto === true || status?.saving === true
  useEffect(() => {
    let live = true
    const update = async (): Promise<void> => {
      const next = await readStatus()
      if (live) setStatus(next)
    }
    void update()
    const timer = watchStatus ? window.setInterval(() => void update(), 3000) : undefined
    return () => { live = false; window.clearInterval(timer) }
  }, [readStatus, watchStatus])

  const sync = async (action: Direction): Promise<void> => {
    if (busy || action !== 'inspect' && !preview) return
    const revision = preview?.revision ?? null
    setError(''); setPreview(null); setResult(null)
    const response = await request(t('正在同步工具箱数据', 'Syncing toolbox data'), () =>
      action === 'inspect' ? api.inspect(target) : api[action](target, revision))
    if (response?.ok) {
      setResult({ data: response.data, operation: action })
      if (action === 'inspect') setPreview(response.data)
    } else setError(response?.error.code ?? 'CLOUD_UNAVAILABLE')
    setStatus(await readStatus())
  }
  const changeAuto = async (enabled: boolean): Promise<void> => {
    setError('')
    const revision = result?.data.revision ?? null
    const response = await request(t('正在保存同步选项', 'Saving sync preference'), () => api.auto(target, enabled, revision))
    if (!response?.ok) setError(response?.error.code ?? 'CLOUD_UNAVAILABLE')
    setStatus(await readStatus())
  }
  return <fieldset className="list-sync-source" data-cloud-kind={kind} disabled={busy}>
    <legend>{settings ? t('个人设置', 'Personal settings') : t('好友分类与黑名单', 'Friend groups and blacklist')}</legend>
    {settings ? <p>{t('同步语言、主题、后台节能和关闭窗口方式', 'Sync the language, theme, energy saving and window close behavior')}</p>
      : <p>{t('首次合并保留已有条目，后续同步包含删除操作。', 'The first merge keeps existing entries. Later syncs include deletions.')}</p>}
    <div className="settings-transfer-actions">
      <button type="button" onClick={() => void sync('inspect')}>{settings ? t('预览云端设置', 'Preview cloud settings') : t('预览云端名单', 'Preview cloud lists')}</button>
      {preview && <button type="button" onClick={() => void sync('upload')}>{settings ? t('将本机设置保存到云端', 'Save settings to cloud') : t('将名单合并到云端', 'Merge lists into cloud')}</button>}
      {preview?.revision && <button type="button" onClick={() => void sync('download')}>{settings ? t('应用云端设置', 'Apply cloud settings') : t('将云端名单合并到本机', 'Merge lists into this computer')}</button>}
    </div>
    {error ? <p role="alert">{message(error, t)}</p> : result && <p role="status">{previewText(kind, result.data, result.operation, t)}</p>}
    {status?.error && !error && <p role="alert">{t('上次同步未完成', 'Last sync did not finish')} · {message(status.error, t)}</p>}
    {(status?.linked || status?.auto) && <label className="cloud-check"><input type="checkbox" checked={status.auto}
      disabled={!status.auto && !result} onChange={event => void changeAuto(event.target.checked)} />
      {settings ? t('自动保存后续设置更改', 'Automatically save future settings changes') : t('自动合并此 Steam 账号后续名单更改', 'Automatically merge future list changes for this Steam account')}</label>}
    {status?.saving && <small role="status">{t('正在保存至云端…', 'Saving to cloud…')}</small>}
  </fieldset>
}

interface DialogProps {
  api: CloudApi
  account?: AccountView
  runAction: RunAction
  onSteamLogin?(target?: AccountView): void
}

export function ToolboxCloudDialog({ onClose, ...props }: DialogProps & { onClose(): void }): React.JSX.Element {
  const { t } = useI18n()
  const dialog = useRef<HTMLDialogElement>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])
  return <dialog className="modal cloud-dialog" ref={dialog} aria-labelledby="toolbox-cloud-heading"
    onCancel={event => { event.preventDefault(); if (!busy) onClose() }}>
    <button className="modal-close" type="button" onClick={onClose} disabled={busy} aria-label={t('关闭', 'Close')}>×</button>
    <ToolboxCloudPanel {...props} onBusy={setBusy} disabled={false} />
    {busy && <div role="status" className="cloud-progress">{t('正在处理…', 'Working…')}</div>}
  </dialog>
}

function SteamLinks({ api, account, onSteamLogin, sessionId, username, busy, request, onExpired }: Pick<DialogProps, 'api' | 'account' | 'onSteamLogin'> & {
  sessionId: string; username: string; busy: boolean; request: Request; onExpired(code: string): void
}): React.JSX.Element {
  const { t } = useI18n()
  const [links, setLinks] = useState<CloudSteamLinks['links'] | null>(null)
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const [confirm, setConfirm] = useState<{ bind: boolean; steamId: string } | null>(null)
  const steamId = account?.steamId
  const linked = links?.some(link => link.steamId === steamId)
  const others = links?.filter(link => link.steamId !== steamId)
  const authenticated = account?.sessionState === 'authenticated'
  useEffect(() => {
    let live = true
    void api.steamLinks(sessionId).then(response => {
      if (!live) return
      if (response.ok) setLinks(response.data.links)
      else if (['cloud.error.session', 'cloud.error.sessionChanged'].includes(response.error.code)) onExpired(response.error.code)
      else setError(response.error.code)
    }).catch(() => { if (live) setError('cloud.error.connection') })
    return () => { live = false }
  }, [api, sessionId, reload, onExpired])

  function refresh(): void {
    setConfirm(null); setLinks(null); setError(''); setReload(value => value + 1)
  }
  async function change(): Promise<void> {
    if (!confirm || busy) return
    const { bind, steamId: target } = confirm
    if (bind && (!account || !authenticated || steamId !== target)) return
    setError(''); setConfirm(null)
    const response = await request(bind ? t('正在核验 Steam 账号', 'Verifying Steam account') : t('正在解除绑定', 'Unlinking Steam account'),
      () => bind ? api.bindSteam(sessionId, account!.id) : api.unbindSteam(sessionId, target))
    if (response?.ok) setLinks(response.data.links)
    else {
      const code = response?.error.code ?? 'cloud.error.linkUnconfirmed'
      if (code === 'cloud.error.linkUnconfirmed') setLinks(null)
      setError(code)
    }
  }
  function unlinkButton(id: string): React.JSX.Element {
    return <button type="button" disabled={busy || !!confirm} data-action="unbind-steam"
      onClick={() => setConfirm({ bind: false, steamId: id })}>{t('解除绑定', 'Unlink')}</button>
  }
  return <>
    <section className="cloud-steam" aria-label={t('Steam 账号绑定', 'Steam account links')}>
      <div className="cloud-row">
        <div className="cloud-identity">
          {account?.avatarUrl ? <img className="cloud-icon" src={account.avatarUrl} alt="" referrerPolicy="no-referrer" />
            : <span className="cloud-icon" aria-hidden="true">{account?.displayName?.slice(0, 1) || '+'}</span>}
          <div><strong>{account?.displayName || t('登录 Steam', 'Sign in to Steam')}</strong>
            {steamId ? <small>SteamID · {steamId}</small>
              : <small>{t('登录后可绑定并同步好友分类', 'Sign in to link and sync friend groups')}</small>}</div>
        </div>
        {linked && <span className="cloud-linked">{t('已绑定', 'Linked')}</span>}
        {linked && steamId && unlinkButton(steamId)}
        {!authenticated ? <button className="primary" type="button" data-action="login-steam" disabled={busy || !!confirm || !onSteamLogin || account?.sessionState === 'restoring'}
              onClick={() => onSteamLogin?.(account)}>{account?.sessionState === 'restoring' ? t('正在恢复…', 'Restoring…')
                : account ? t('重新登录 Steam', 'Sign in again') : t('登录 Steam', 'Sign in to Steam')}</button>
            : links && !linked && <button className="primary" type="button" data-action="bind-steam" disabled={busy || !!confirm}
              onClick={() => setConfirm({ bind: true, steamId: account.steamId })}>{t('绑定当前 Steam 账号', 'Link Steam account')}</button>}
      </div>
      {!links && !error && <small role="status">{t('正在读取绑定状态…', 'Checking links…')}</small>}
      {error && <p role="alert">{message(error, t)} <button type="button" disabled={busy} onClick={refresh}>{t('刷新', 'Refresh')}</button></p>}
      {confirm && <div className="cloud-confirm" role="group" aria-label={t('核对账号', 'Check account')}>
        <strong>{confirm.bind ? t(`将 Steam 账号 ${confirm.steamId} 绑定到「${username}」？`, `Link Steam account ${confirm.steamId} to ${username}?`)
          : t(`从「${username}」解绑 ${confirm.steamId}？`, `Unlink ${confirm.steamId} from ${username}?`)}</strong>
        <p>{confirm.bind ? t('只记录 SteamID 和绑定时间。好友名单需另行确认同步。', 'Only your SteamID and link date are recorded. Sync lists separately.')
          : t('停止此账号的名单同步，保留本机和云端名单。', 'List sync will stop. Local and cloud lists will be kept.')}</p>
        <div className="cloud-row">
          <button type="button" disabled={busy} data-action="cancel-link" onClick={() => setConfirm(null)}>{t('取消', 'Cancel')}</button>
          <button type="button" className="primary" disabled={busy} data-action={confirm.bind ? 'confirm-bind' : 'confirm-unbind'}
            onClick={() => void change()}>{confirm.bind ? t('确认绑定', 'Confirm link') : t('确认解绑', 'Confirm unlink')}</button>
        </div>
      </div>}
      {!!others?.length && <details><summary>{t('其他已绑定账号', 'Other linked accounts')} ({others.length})</summary>
        {others.map(link => <div key={link.steamId} className="cloud-row">
          <code>{link.steamId}</code><small>{link.linkedAt.slice(0, 10)}</small>{unlinkButton(link.steamId)}
        </div>)}</details>}
    </section>
    {linked && account && <CloudResource api={api} busy={busy || !!confirm} request={request}
      target={{ sessionId, kind: 'lists', accountId: account.id }} />}
  </>
}

export function ToolboxCloudPanel({ api, account, disabled, onBusy, runAction, onSteamLogin }: DialogProps & {
  disabled: boolean; onBusy(value: boolean): void
}): React.JSX.Element {
  const { t } = useI18n()
  const [session, setSession] = useState<CloudAccountState | null>(null)
  const [mode, setMode] = useState<Mode>('login')
  const [origin, setOrigin] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [remember, setRemember] = useState(false)
  const [useCloudSettings, setUseCloudSettings] = useState(true)
  const [error, setError] = useState('')
  const [working, setWorking] = useState(false)
  const [rememberUnavailable, setRememberUnavailable] = useState(false)
  const [reload, setReload] = useState(0)
  const active = useRef(false)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    let live = true
    void api.state().then(response => {
      if (!live) return
      if (response.ok) { setSession(response.data); setOrigin(response.data.origin ?? response.data.defaultOrigin); setError(prev => prev.startsWith('cloud.error.session') ? prev : '') }
      else setError(response.error.code)
    }).catch(() => { if (live) setError('CLOUD_UNAVAILABLE') })
    return () => { live = false; mounted.current = false }
  }, [api, reload])
  const expired = useCallback((code: string) => {
    setSession(null); setError(code); setReload(value => value + 1)
  }, [])
  const busy = disabled || working
  const request: Request = async (label, action) => {
    if (active.current || busy) return null
    active.current = true
    setWorking(true); onBusy(true)
    try {
      const response = await runAction(label, async () => {
        try { return await action() } catch { return null }
      })
      if (response && !response.ok && mounted.current) {
        const state = await api.state().catch(() => null)
        if (mounted.current && state?.ok) {
          setSession(state.data)
          if (session?.sessionId && !state.data.sessionId) setError(response.error.code)
        }
      }
      return response
    } finally {
      active.current = false
      if (mounted.current) { setWorking(false); onBusy(false) }
    }
  }
  const signIn = async (): Promise<void> => {
    if (!username.trim() || !password || active.current || busy) return
    if (!origin.trim()) { setError('listSync.error.origin'); return }
    if (mode === 'register' && password !== confirmPassword) { setError('PASSWORD_MISMATCH'); return }
    const input = { origin: origin.trim(), username: username.trim(), password, remember, useCloudSettings }
    setPassword(''); setConfirmPassword(''); setError('')
    const response = await request(t('正在连接工具箱账号', 'Connecting to your toolbox account'), () => api.authenticate(mode, input))
    if (response?.ok) { setSession(response.data); setUsername(''); setRememberUnavailable(remember && !response.data.remembered) }
    else setError(response?.error.code ?? 'CLOUD_UNAVAILABLE')
  }
  const signOut = async (): Promise<void> => {
    if (!session?.sessionId) return
    const id = session.sessionId
    setError('')
    const response = await request(t('正在退出工具箱账号', 'Signing out of toolbox'), () => api.logout(id))
    if (response?.ok) { setSession(response.data); setMode('login'); setPassword(''); setRemember(false); setRememberUnavailable(false) }
    else setError(response?.error.code ?? 'CLOUD_UNAVAILABLE')
  }
  const register = mode === 'register'
  return <section className="toolbox-cloud" aria-labelledby="toolbox-cloud-heading">
    {!session ? <div className="cloud-content"><h2 id="toolbox-cloud-heading">{t('工具箱账号', 'Toolbox account')}</h2>
      {error ? <><p role="alert">{message(error, t)}</p><button type="button" onClick={() => setReload(value => value + 1)}>{t('重试', 'Retry')}</button></>
        : <p role="status">{t('正在读取工具箱账号…', 'Loading toolbox account…')}</p>}</div>
      : session.sessionId ? <div className="cloud-content">
        <div className="cloud-row cloud-session">
          <div className="cloud-identity">
            <span className="cloud-icon" aria-hidden="true">{session.username?.slice(0, 1).toUpperCase()}</span>
            <div><small id="toolbox-cloud-heading">{t('工具箱账号', 'Toolbox account')}</small>
              <strong className="cloud-account-name">{session.username}</strong></div>
          </div>
          <button type="button" disabled={busy} onClick={() => void signOut()}>{t('退出工具箱账号', 'Sign out')}</button>
        </div>
        {error && <p role="alert">{message(error, t)}</p>}
        {rememberUnavailable && <p role="status">{t('此设备未能记住登录，关闭工具箱后需要重新登录', 'Sign in again after closing the toolbox. This device could not save your login.')}</p>}
        {session.settingsIssue && <p role="status">{session.settingsIssue === 'CLOUD_PROFILE_EMPTY'
          ? t('云端暂无设置，已保留本机设置', 'No cloud settings yet. Local settings were kept.')
          : message(session.settingsIssue, t)}</p>}
        <SteamLinks key={[session.sessionId, account?.id, account?.steamId, account?.sessionState].join('/')} api={api} onExpired={expired}
          account={account} sessionId={session.sessionId} username={session.username ?? ''} onSteamLogin={onSteamLogin} busy={busy} request={request} />
        <CloudResource key={session.sessionId} api={api} target={{ sessionId: session.sessionId, kind: 'settings' }} busy={busy} request={request} />
        <details><summary>{t('同步服务器', 'Sync server')}</summary><small>{session.origin}</small></details>
      </div> : <div className="cloud-auth">
        <div className="cloud-intro">
          <svg viewBox="0 0 240 158" aria-hidden="true" fill="none" strokeLinecap="round" strokeLinejoin="round">
            <ellipse cx="117" cy="87" rx="107" ry="36" transform="rotate(-21 117 87)" stroke="#a8e4ff" strokeOpacity=".46" strokeDasharray="3 6" />
            <path d="M52 109h119a26 26 0 0 0 1-52 48 48 0 0 0-90-5 30 30 0 0 0-30 57Z" fill="#9ae2fa" fillOpacity=".18" stroke="#bbebff" strokeWidth="2.7" />
            <path d="M92 81a22 22 0 0 1 40-17l1 3m0-14v14h-14m20 6a22 22 0 0 1-40 15l-1-3m0 14V85h14" stroke="#edffff" strokeWidth="4" />
            <circle cx="51" cy="131" r="5" fill="#7ce3ce" /><circle cx="197" cy="40" r="4" fill="#ffd39f" />
            <path d="M42 30v14m-7-7h14m131 84v10m-5-5h10" stroke="#e1f4ff" strokeWidth="2" />
          </svg>
          <h2 id="toolbox-cloud-heading">{t('工具箱账号', 'Toolbox account')}</h2>
          <p>{t('跨设备同步个人设置。绑定 Steam 后，还能同步好友分类和黑名单。', 'Sync preferences across devices. Link Steam to sync friend groups and your blacklist.')}</p>
        </div>
        <form onSubmit={event => { event.preventDefault(); void signIn() }}>
          <fieldset disabled={busy} className="cloud-auth-fields">
            <div className="segmented">
              {(['login', 'register'] as const).map(option => <button type="button" key={option} aria-pressed={mode === option}
                className={mode === option ? 'active' : ''} onClick={() => {
                  if (option !== mode) { setMode(option); setPassword(''); setConfirmPassword(''); setError('') }
                }}>{option === 'login' ? t('登录', 'Login') : t('注册', 'Register')}</button>)}
            </div>
            <label htmlFor="cloud-username">{t('工具箱用户名', 'Toolbox username')}<input id="cloud-username" autoComplete="off" required
              placeholder={register ? t('3–32 位，支持字母、数字和 . _ -', '3–32 letters, numbers or . _ -') : undefined}
              value={username} maxLength={32} onChange={event => { setUsername(event.target.value); setError('') }} /></label>
            <label htmlFor="cloud-password">{t('工具箱密码', 'Toolbox password')}<input id="cloud-password" type="password"
              autoComplete={register ? 'new-password' : 'current-password'} minLength={register ? 12 : undefined} required
              placeholder={register ? t('至少 12 位，请勿使用 Steam 密码', '12+ characters, distinct from Steam') : t('请勿输入 Steam 密码', 'Do not enter your Steam password')}
              value={password} onChange={event => { setPassword(event.target.value); setError('') }} /></label>
            {register && <label htmlFor="cloud-confirm">{t('确认密码', 'Confirm password')}<input id="cloud-confirm" type="password"
              autoComplete="new-password" required value={confirmPassword} onChange={event => { setConfirmPassword(event.target.value); setError('') }} /></label>}
            <label className="cloud-check"><input id="cloud-remember" type="checkbox" checked={remember}
              onChange={event => setRemember(event.target.checked)} />{t('在此设备记住登录', 'Remember me on this device')}</label>
            <label className="cloud-check"><input id="cloud-use-settings" type="checkbox" checked={useCloudSettings}
              onChange={event => setUseCloudSettings(event.target.checked)} />{register
                ? t('保存本机个人设置并自动同步后续更改', 'Save my settings and sync future changes')
                : t('应用云端个人设置并自动同步后续更改', 'Apply cloud settings and sync future changes')}</label>
            {error && <p role="alert">{message(error, t)}</p>}
            <button className="primary cloud-submit" type="submit">{register ? t('创建工具箱账号', 'Create toolbox account') : t('登录工具箱', 'Sign in')}</button>
            <details><summary>{t('同步服务器', 'Sync server')}{origin !== session.defaultOrigin && <b> · {t('自定义', 'Custom')}</b>}</summary>
              <label htmlFor="cloud-origin">{t('仅使用你信任的服务器', 'Use only a trusted server')}<input id="cloud-origin" type="url" autoComplete="off"
                value={origin} onChange={event => { setOrigin(event.target.value); setPassword(''); setConfirmPassword(''); setError('') }} /></label>
            </details>
          </fieldset>
        </form>
      </div>}
  </section>
}
