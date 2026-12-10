import { useCallback, useEffect, useRef, useState } from 'react'
import type { AccountView, IpcResult, SteamFriendCommenterApi } from '../../../shared/types'
import type { CloudAccountState, CloudPreview, CloudProfileStatus, CloudTarget } from '../../../shared/toolbox-cloud'
import { useI18n, type Translate } from '../i18n'
import type { RunAction } from './types'
import './toolbox-cloud.css'

type CloudApi = NonNullable<SteamFriendCommenterApi['cloud']>
type Request = <T>(label: string, action: () => Promise<IpcResult<T>>) => Promise<IpcResult<T> | null>
type Mode = 'login' | 'register'
type Direction = 'inspect' | 'upload' | 'download'

function message(code: string, t: Translate): string {
  switch (code) {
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

function CloudResource({ api, target, account, busy, request }: {
  api: CloudApi; target: CloudTarget; account?: AccountView; busy: boolean; request: Request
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
      : <p>{t('当前 Steam 账号', 'Steam account')} <strong>{account?.displayName}</strong> · <code>{account?.steamId}</code>
        <br />{t('首次合并保留已有条目。关联后同步此账号的分类和名单改动，包括删除',
          'The first merge keeps existing entries. After linking, sync includes edits and deletions for this Steam account')}</p>}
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

export function ToolboxCloudPanel({ api, account, disabled, onBusy, runAction }: {
  api: CloudApi; account?: AccountView; disabled: boolean; onBusy(value: boolean): void; runAction: RunAction
}): React.JSX.Element {
  const { t } = useI18n()
  const [session, setSession] = useState<CloudAccountState | null>(null)
  const [mode, setMode] = useState<Mode>('login')
  const [origin, setOrigin] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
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
      if (response.ok) { setSession(response.data); setOrigin(response.data.origin ?? response.data.defaultOrigin); setError('') }
      else setError(response.error.code)
    }).catch(() => { if (live) setError('CLOUD_UNAVAILABLE') })
    return () => { live = false; mounted.current = false }
  }, [api, reload])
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
    if (!origin.trim() || !username.trim() || !password || active.current || busy) return
    const input = { origin: origin.trim(), username: username.trim(), password, remember, useCloudSettings }
    setPassword(''); setError('')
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
  return <section className="toolbox-cloud" aria-labelledby="toolbox-cloud-heading">
    <h3 id="toolbox-cloud-heading">{t('工具箱账号', 'Toolbox account')}</h3>
    {error && <p role="alert">{message(error, t)}</p>}
    {!session ? error ? <button type="button" onClick={() => setReload(value => value + 1)}>{t('重试', 'Retry')}</button>
      : <p role="status">{t('正在读取工具箱账号…', 'Loading toolbox account…')}</p>
      : session.sessionId ? <>
        <div className="cloud-session"><div><strong className="cloud-account-name">{session.username}</strong><small>{session.origin}</small></div>
          <button type="button" disabled={busy} onClick={() => void signOut()}>{t('退出工具箱账号', 'Sign out')}</button></div>
        {rememberUnavailable && <p role="status">{t('此设备未能记住登录，关闭工具箱后需要重新登录', 'This device could not remember the login. Sign in again after closing the toolbox')}</p>}
        {session.settingsIssue && <p role="status">{t('已登录，个人设置仍可在下方手动同步', 'Signed in. You can sync your personal settings below')}
          {' · '}{session.settingsIssue === 'CLOUD_PROFILE_EMPTY'
            ? t('此账号暂无云端设置，已保留本机设置', 'This account has no cloud settings yet. Local settings were kept')
            : message(session.settingsIssue, t)}</p>}
        <CloudResource key={session.sessionId} api={api} target={{ sessionId: session.sessionId, kind: 'settings' }} busy={busy} request={request} />
        {account ? <CloudResource key={session.sessionId + '/' + account.id + '/' + account.steamId} api={api} account={account}
          target={{ sessionId: session.sessionId, kind: 'lists', accountId: account.id }} busy={busy} request={request} />
          : <p>{t('需要同步好友分类时，请先在侧栏添加或选择对应的 Steam 账号', 'To sync friend groups, add or select their Steam account in the sidebar')}</p>}
      </> : <form onSubmit={event => { event.preventDefault(); void signIn() }}>
        <p>{t('使用独立的工具箱账号同步个人设置和好友分类。请勿输入 Steam 密码', 'Use a separate toolbox account to sync settings and friend groups. Keep your Steam password private')}</p>
        <fieldset disabled={busy} className="cloud-auth-fields">
          <label htmlFor="cloud-origin">{t('同步服务器', 'Sync server')}<input id="cloud-origin" type="url" autoComplete="off" required
            value={origin} onChange={event => { setOrigin(event.target.value); setPassword(''); setError('') }} /></label>
          <label htmlFor="cloud-username">{t('工具箱用户名', 'Toolbox username')}<input id="cloud-username" autoComplete="off" required
            value={username} maxLength={32} onChange={event => { setUsername(event.target.value); setError('') }} /></label>
          <label htmlFor="cloud-password">{t('工具箱密码', 'Toolbox password')}<input id="cloud-password" type="password"
            autoComplete={mode === 'register' ? 'new-password' : 'current-password'} minLength={mode === 'register' ? 12 : undefined} required
            placeholder={mode === 'register' ? t('至少 12 个字符', 'At least 12 characters') : undefined}
            value={password} onChange={event => setPassword(event.target.value)} /></label>
          <label className="cloud-check"><input id="cloud-remember" type="checkbox" checked={remember}
            onChange={event => setRemember(event.target.checked)} />{t('在此设备记住工具箱登录', 'Remember the toolbox login on this device')}</label>
          <label className="cloud-check"><input id="cloud-use-settings" type="checkbox" checked={useCloudSettings}
            onChange={event => setUseCloudSettings(event.target.checked)} />{mode === 'register'
              ? t('注册时保存本机个人设置，并自动保存后续更改', 'Save personal settings from this device on registration and automatically save later changes')
              : t('登录时应用已有云端个人设置，并自动保存后续更改', 'Apply existing cloud settings on sign-in and automatically save later changes')}</label>
          <div className="settings-transfer-actions">
            <button className="primary" type="submit">{mode === 'login' ? t('登录工具箱', 'Sign in') : t('创建工具箱账号', 'Create toolbox account')}</button>
            <button type="button" onClick={() => { setMode(mode === 'login' ? 'register' : 'login'); setPassword(''); setError('') }}>
              {mode === 'login' ? t('注册工具箱账号', 'Register') : t('已有账号，去登录', 'Sign in instead')}</button>
          </div>
        </fieldset>
      </form>}
  </section>
}
