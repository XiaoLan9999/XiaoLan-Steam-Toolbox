import { useEffect, useRef, useState } from 'react'
import type { SteamAuthenticatorApi, SteamAuthenticatorEntry, SteamAuthenticatorSnapshot } from '../../../shared/steam-authenticator'
import type { SteamAuthenticatorConfirmationsApi } from '../../../shared/steam-authenticator-confirmations'
import type { SteamAuthenticatorEnrollmentApi } from '../../../shared/steam-authenticator-enrollment'
import { isEnergySavingActive, subscribeEnergySaving } from '../energy-saving'
import { useI18n, type Translate } from '../i18n'
import { SteamAuthenticatorConfirmationsPanel, type SteamAuthenticatorConfirmationEntry } from './SteamAuthenticatorConfirmationsPanel'
import { SteamAuthenticatorSetupPanel } from './SteamAuthenticatorSetupPanel'
import './game-status.css'
import './steam-account-tools.css'

export function steamAuthenticatorError(code: unknown, t: Translate): string {
  switch (code) {
    case 'AUTHENTICATOR_STORAGE_UNAVAILABLE': return t('本机安全存储不可用，未读取或导入令牌密钥', 'Local secure storage is unavailable; authenticator secrets were not read or imported')
    case 'AUTHENTICATOR_LOCAL_PERMISSIONS': return t('无法将令牌目录的访问权限限制为当前用户。请检查本地目录权限，再刷新验证码', 'Cannot restrict access to the authenticator folder to your Windows account. Check the folder permissions, then refresh codes')
    case 'AUTHENTICATOR_LOCAL_INVALID': return t('本地令牌文件无法读取，未覆盖原件。请保留原文件，核对备份后刷新验证码', 'Cannot read the local authenticator file. The original was not overwritten. Keep it, check your backup, then refresh codes')
    case 'AUTHENTICATOR_LOCAL_MISSING': return t('找不到本地令牌文件，未自动新建。请将原文件放回原处，再刷新验证码', 'The local authenticator file is missing. No new file was created. Restore the original to its previous location, then refresh codes')
    case 'AUTHENTICATOR_ENCRYPTED_UNSUPPORTED': return t('暂不支持加密的 .maFile，请在已有验证器中准备可导入的文件并妥善保管', 'Encrypted .maFile files are not supported; prepare an importable file in your existing authenticator and keep it private')
    case 'AUTHENTICATOR_SECRET_INVALID': case 'AUTHENTICATOR_NAME_INVALID': case 'AUTHENTICATOR_IDENTITY_INVALID':
    case 'AUTHENTICATOR_JSON_INVALID': case 'AUTHENTICATOR_FILE_INVALID': return t('无法识别这个 .maFile，请选择已有验证器导出的有效文件', 'This .maFile could not be read; choose a valid export from your existing authenticator')
    case 'AUTHENTICATOR_PATH_INVALID': case 'AUTHENTICATOR_FILE_UNAVAILABLE': case 'AUTHENTICATOR_FILE_CHANGED': return t('所选文件暂时无法安全读取，请重新选择文件', 'The selected file could not be read safely; select it again')
    case 'AUTHENTICATOR_FILE_TOO_LARGE': return t('文件大小异常，未导入令牌', 'The file size is unexpected; no authenticator was imported')
    case 'AUTHENTICATOR_VAULT_DECRYPT_FAILED': return t('系统无法解密令牌库，原文件未改动。请在原设备的原 Windows 用户下重试。仍无法读取时，请使用已有 .maFile 备份或通过 Steam 客服恢复', 'The system could not decrypt the vault. The original is unchanged. Retry with the original Windows user on the original device. Otherwise use your existing .maFile backup or contact Steam Support')
    case 'AUTHENTICATOR_VAULT_INVALID': return t('令牌库格式或账号信息异常，原文件未改动。请保留原件并核对备份', 'The vault format or account details are invalid. The original is unchanged. Keep it and check your backup')
    case 'AUTHENTICATOR_VAULT_NO_USABLE_ENTRIES': return t('令牌库已解密，但没有可用的验证码密钥。请保留原件，使用已有 .maFile 备份或通过 Steam 客服恢复', 'The vault was decrypted but has no usable code keys. Keep the original and use your existing .maFile backup or contact Steam Support')
    case 'AUTHENTICATOR_VAULT_READ_ONLY': return t('部分令牌资料异常，已暂停写入。请保留原件，核对备份后刷新', 'Some authenticator data could not be read. Writes are paused. Keep the original, check your backup and refresh')
    case 'AUTHENTICATOR_RECOVERY_EXISTS': return t('恢复库已存在，未覆盖。请刷新后核对', 'A recovery vault already exists. Nothing was overwritten. Refresh and check it')
    case 'AUTHENTICATOR_RECOVERY_VAULT_INVALID': return t('已有恢复库无法读取。请保留恢复库与原件，在创建恢复库的 Windows 用户下重试', 'The existing recovery vault could not be read. Keep both files and retry with the Windows account that created the recovery vault')
    case 'AUTHENTICATOR_RECOVERY_ID_REQUIRED': return t('无法核对备份账号，请选择包含 SteamID 的 .maFile', 'Choose a .maFile containing the SteamID so you can confirm the account')
    case 'AUTHENTICATOR_BACKUP_INVALID': return t('所选 .maFile 的备份资料格式异常，未导入。请核对原始备份', 'The selected .maFile contains invalid backup data. Check the original backup and retry')
    case 'AUTHENTICATOR_VAULT_CHANGED': case 'AUTHENTICATOR_ENTRY_NOT_FOUND': return t('这个令牌记录已变化，请刷新列表后重试', 'This authenticator entry changed; refresh the list and try again')
    case 'AUTHENTICATOR_VAULT_FULL': return t('本机令牌记录已达到上限，请整理后再导入', 'The local authenticator limit was reached; remove unused entries before importing')
    case 'AUTHENTICATOR_STORAGE_FAILED': return t('未能保存令牌，请检查本地存储空间和权限后重试', 'Could not save the authenticator. Check disk space and folder permissions and try again')
    case 'AUTHENTICATOR_IMPORT_EXPIRED': case 'AUTHENTICATOR_REPLACE_REQUIRED': return t('导入确认已失效，请重新选择文件并确认', 'The import confirmation expired; select the file and confirm again')
    case 'AUTHENTICATOR_BUSY': return t('上一项令牌操作尚未完成，请稍候', 'The previous authenticator operation is still running')
    case 'AUTHENTICATOR_TIME_INVALID': case 'AUTHENTICATOR_TIME_UNAVAILABLE': return t('暂时无法同步 Steam 时间，请核对系统时间后重试', 'Steam time could not be synchronized; check the system clock and try again')
    case 'AUTHENTICATOR_CLIPBOARD_FAILED': return t('未能复制验证码，请重新尝试', 'The code could not be copied; try again')
    case 'AUTHENTICATOR_RECOVERY_UNAVAILABLE': case 'AUTHENTICATOR_MATERIAL_UNAVAILABLE': return t('本地存档没有可用的急救码，请重新导入包含原始恢复资料的 maFile，不会补造急救码', 'This local record has no available recovery code; re-import a maFile containing the original recovery material. Recovery codes are never invented')
    default: return t('令牌操作未完成，请重试；不会显示文件原文或密钥', 'The authenticator operation did not complete; try again. File contents and secrets are never displayed')
  }
}

function errorIdentifier(failure: unknown): string {
  return failure && typeof failure === 'object' && 'code' in failure && typeof failure.code === 'string' ? failure.code : 'unavailable'
}

function canRecover(code: string | null): boolean {
  return code === 'AUTHENTICATOR_VAULT_DECRYPT_FAILED' || code === 'AUTHENTICATOR_VAULT_INVALID' || code === 'AUTHENTICATOR_VAULT_NO_USABLE_ENTRIES'
}

export function authenticatorSecondsRemaining(expiresAt: number, now: number): number {
  if (!Number.isFinite(expiresAt) || !Number.isFinite(now)) return 0
  const seconds = Math.ceil((expiresAt - now) / 1_000)
  return seconds > 0 && seconds <= 30 ? seconds : 0
}

function displayCode(entry: SteamAuthenticatorEntry, now: number): string | null {
  return /^[A-Z0-9]{5}$/.test(entry.code) && authenticatorSecondsRemaining(entry.expiresAt, now) > 0 ? entry.code : null
}

function pageVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden'
}

function confirmationMetadata(snapshot: SteamAuthenticatorSnapshot): SteamAuthenticatorConfirmationEntry[] {
  return snapshot.secretStorageAvailable ? snapshot.entries.map(entry => ({ id: entry.id, name: entry.name, steamId: entry.steamId,
    capabilities: { hasConfirmations: entry.capabilities?.hasConfirmations === true, fullBackup: entry.capabilities?.fullBackup === true } })) : []
}

export function SteamAuthenticatorPanel({ api, confirmationsApi, enrollmentApi, selectedSteamId, visible = true }: {
  api: SteamAuthenticatorApi
  confirmationsApi?: SteamAuthenticatorConfirmationsApi
  enrollmentApi?: SteamAuthenticatorEnrollmentApi
  selectedSteamId?: string | null
  visible?: boolean
}): React.JSX.Element {
  const { t } = useI18n()
  const [tab, setTab] = useState<'codes' | 'confirmations' | 'setup'>('codes')
  const [pageActive, setPageActive] = useState(pageVisible)
  const [saving, setSaving] = useState(isEnergySavingActive)
  const [visibilityEpoch, setVisibilityEpoch] = useState(0)
  const [snapshot, setSnapshot] = useState<SteamAuthenticatorSnapshot | null>(null)
  const [metadata, setMetadata] = useState<SteamAuthenticatorConfirmationEntry[]>([])
  const [now, setNow] = useState(Date.now)
  const [operation, setOperation] = useState<'read' | 'import' | 'restore' | 'remove' | 'sync' | 'copy' | 'export' | 'recovery' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [restoreError, setRestoreError] = useState<string | null>(null)
  const [notice, setNotice] = useState<'imported' | 'imported-local' | 'removed' | 'removed-list' | 'copied' | 'exported' | 'exported-codes' | 'recovery-viewed' | null>(null)
  const generation = useRef(0)
  const pending = useRef(false)
  const current = useRef<SteamAuthenticatorSnapshot | null>(null)
  const boundary = useRef('')
  const readRequested = useRef(false)
  const refresh = useRef<(() => Promise<void>) | null>(null)
  const active = visible && pageActive && tab === 'codes'
  const activeRef = useRef(active)
  activeRef.current = active
  useEffect(() => {
    const update = (): void => {
      const next = pageVisible()
      if (!next) { activeRef.current = false; generation.current++; current.current = null; pending.current = false; setSnapshot(null); setOperation(null); setVisibilityEpoch(value => value + 1) }
      setPageActive(next)
    }
    const unsubscribe = subscribeEnergySaving(setSaving)
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', update)
    update()
    return () => {
      unsubscribe()
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', update)
    }
  }, [])
  useEffect(() => {
    const epoch = ++generation.current
    current.current = null; pending.current = false; boundary.current = ''; readRequested.current = false; refresh.current = null
    setSnapshot(null); setOperation(null); setError(null); setRestoreError(null); setNotice(null); setNow(Date.now())
    if (!active) return () => { generation.current++ }
    const read = async (): Promise<void> => {
      if (pending.current || !activeRef.current || epoch !== generation.current) return
      readRequested.current = true
      pending.current = true; setOperation('read'); setError(null)
      try {
        const value = await api.state()
        if (activeRef.current && epoch === generation.current) {
          current.current = value; setSnapshot(value); setMetadata(confirmationMetadata(value)); setNow(Date.now())
        }
      } catch (failure) {
        if (activeRef.current && epoch === generation.current) {
          current.current = null; setSnapshot(null); setMetadata([]); setNotice(null); setError(errorIdentifier(failure))
        }
      } finally {
        if (epoch === generation.current) { pending.current = false; setOperation(null) }
      }
    }
    refresh.current = read
    if (!isEnergySavingActive()) void read()
    return () => { generation.current++; current.current = null; refresh.current = null }
  }, [api, active, visibilityEpoch])
  useEffect(() => {
    if (!active || saving) return
    const tick = (): void => {
      if (!activeRef.current || isEnergySavingActive()) return
      const time = Date.now()
      setNow(time)
      if (!readRequested.current && !pending.current) { void refresh.current?.(); return }
      const expired = current.current?.entries.filter(entry => Number.isFinite(entry.expiresAt) && entry.expiresAt <= time)
        .map(entry => `${entry.id}:${entry.expiresAt}`).join('|')
      if (expired && boundary.current !== expired && !pending.current) {
        // One read per expired code window; failures require manual refresh rather than an IPC retry loop.
        boundary.current = expired
        void refresh.current?.()
      }
    }
    tick()
    const timer = setInterval(tick, 1_000)
    return () => clearInterval(timer)
  }, [active, saving, visibilityEpoch])
  const perform = async (kind: NonNullable<typeof operation>, id?: string): Promise<void> => {
    if (!activeRef.current || isEnergySavingActive() || pending.current || ['copy', 'remove', 'export', 'recovery'].includes(kind) && !current.current?.entries.some(entry => entry.id === id)) return
    if ((kind === 'import' || kind === 'remove') && (!current.current?.secretStorageAvailable || current.current.readOnly)) return
    if (kind === 'restore' && (current.current || !canRecover(error))) return
    const epoch = generation.current
    pending.current = true; setOperation(kind); setRestoreError(null); setNotice(null)
    if (kind !== 'restore') setError(null)
    try {
      if (kind === 'copy') {
        await api.copyCode({ id: id! })
        if (activeRef.current && epoch === generation.current) setNotice('copied')
      } else if (kind === 'export') {
        const result = await api.exportFile({ id: id! })
        if (result.exported && activeRef.current && epoch === generation.current) setNotice(result.kind === 'codes-only' ? 'exported-codes' : 'exported')
      } else if (kind === 'recovery') {
        const result = await api.showRecoveryCode({ id: id! })
        if (result.viewed && activeRef.current && epoch === generation.current) setNotice('recovery-viewed')
      } else {
        const value = kind === 'restore' ? await api.importFile('recover') : kind === 'import' ? await api.importFile() : kind === 'remove' ? await api.remove({ id: id! })
          : kind === 'sync' ? await api.syncTime() : await api.state()
        if (value && activeRef.current && epoch === generation.current) {
          current.current = value; setSnapshot(value); setMetadata(confirmationMetadata(value)); setNow(Date.now())
          if (kind === 'import' || kind === 'restore') { setError(null); setNotice(value.storage ? 'imported-local' : 'imported') }
          if (kind === 'remove' && !value.entries.some(entry => entry.id === id)) setNotice(value.storage ? 'removed-list' : 'removed')
        }
      }
    } catch (failure) {
      if (activeRef.current && epoch === generation.current) {
        const code = errorIdentifier(failure)
        const localFailure = code.startsWith('AUTHENTICATOR_LOCAL_')
        if (kind === 'read' || kind === 'sync' || canRecover(code) || localFailure || code === 'AUTHENTICATOR_RECOVERY_VAULT_INVALID') {
          current.current = null; setSnapshot(null); setMetadata([])
        }
        if (kind === 'restore' && !localFailure && code !== 'AUTHENTICATOR_RECOVERY_EXISTS' && code !== 'AUTHENTICATOR_RECOVERY_VAULT_INVALID') setRestoreError(code)
        else setError(code)
      }
    } finally {
      if (epoch === generation.current) { pending.current = false; setOperation(null) }
    }
  }
  const busy = operation !== null || saving
  const entries = active && snapshot?.secretStorageAvailable ? snapshot.entries : []
  return <section className="game-status-panel steam-authenticator-panel" hidden={!visible} aria-label={t('本地 Steam 令牌', 'Local Steam authenticator')}>
    <nav className="game-status-tabs steam-authenticator-tabs" aria-label={t('令牌工具', 'Authenticator tools')} role="tablist">
      {([['codes', t('验证码与备份', 'Codes and backups')], ['confirmations', t('交易与市场确认', 'Trade and market')], ['setup', t('新建手机令牌', 'New authenticator')]] as const).map(([value, label]) =>
        <button key={value} role="tab" id={`steam-authenticator-${value}-tab`} aria-controls={`steam-authenticator-${value}-panel`} aria-selected={tab === value}
          className={tab === value ? 'selected' : ''} disabled={!visible || !pageActive || busy} onClick={() => { if (!pending.current) setTab(value) }}>{label}</button>)}
    </nav>
    <section className="game-status-card" role="tabpanel" id="steam-authenticator-codes-panel" aria-labelledby="steam-authenticator-codes-tab" hidden={tab !== 'codes'}>
      <div className="game-status-section-title"><div><h3>{t('已导入的令牌', 'Imported authenticators')}</h3>
        {snapshot?.storage === 'legacy' && <p>{t('当前显示旧加密库中的令牌。导入时会保留旧库原件', 'Showing authenticators from the old encrypted vault. Importing leaves the original vault intact')}</p>}</div>
        {snapshot && <span className="game-status-badge">{snapshot.timeSource === 'steam' ? t('Steam 时间', 'Steam time') : t('本机时间', 'Local time')}</span>}</div>
      {snapshot?.storage && <div className="game-status-notice info">
        <strong>{t('新导入的密钥以明文保存在本机 data 子目录', 'New imports are saved as plain text in the local data folder')}</strong>
        <p>{t('以当前 Windows 用户运行的程序可读取。请单独离线备份，勿云同步或分享', 'Programs running under your Windows account can read the keys. Keep a separate offline backup. Do not share or cloud-sync these files')}</p>
      </div>}
      {snapshot?.legacyUnavailable && <p className="game-status-notice warning" role="status">
        {t('旧加密库无法读取，原文件已保留。如有缺失账号，点击「导入 .maFile」选择自己的备份并核对账号。没有备份时，请联系 Steam 客服恢复账号',
          'The old encrypted vault could not be read. The original file is unchanged. For missing accounts, click “Import .maFile” to select your own backup and verify the account. If you have no backup, contact Steam Support for account recovery')}
      </p>}
      {snapshot?.legacyPartial && <p className="game-status-notice warning" role="status">
        {t(`旧库中有 ${snapshot.legacyPartial.skippedEntries} 个令牌不可用，${snapshot.legacyPartial.limitedBackups} 个令牌的备份资料不完整。其余验证码可用，可重新导入自己的 .maFile 备份`,
          `The old vault has ${snapshot.legacyPartial.skippedEntries} unusable authenticators and ${snapshot.legacyPartial.limitedBackups} incomplete backups. Available codes still work. You can re-import your own .maFile backup`)}
      </p>}
      {snapshot && !snapshot.secretStorageAvailable && <p className="game-status-notice error" role="alert">{t('本机安全存储不可用，令牌导入和验证码读取已停用', 'Local secure storage is unavailable; authenticator import and code access are disabled')}</p>}
      {snapshot?.usingRecoveryVault && <p className="game-status-notice info" role="status">{t('正在使用独立恢复库。原令牌库未改动，其他账号可逐个导入', 'Using a separate recovery vault. The original is unchanged. Import any other accounts individually')}</p>}
      {snapshot?.readOnly && <p className="game-status-notice warning" role="alert">
        {t(`只读模式。已跳过 ${snapshot.readOnly.skippedEntries} 个不可用令牌，${snapshot.readOnly.limitedBackups} 个令牌的部分备份资料无法读取。其余验证码可用，请保留原文件并核对备份`,
          `Read-only mode. Skipped ${snapshot.readOnly.skippedEntries} unusable authenticators. Backup data was partly unreadable for ${snapshot.readOnly.limitedBackups}. Available codes still work. Keep the original file and check your backup`)}
      </p>}
      {snapshot?.clockWarning && (entries.length > 0 || snapshot.clockWarning === 'steam-time-unavailable') && <p className="game-status-notice info" role="status">{snapshot.clockWarning === 'steam-time-unavailable'
        ? t('Steam 时间同步暂不可用，目前使用本机时钟；若验证码被拒绝，请校准系统时间后重试', 'Steam time synchronization is unavailable, so the local clock is used; if codes are rejected, correct the system clock and try again')
        : t('当前使用本机时钟，可手动同步 Steam 时间以减少时钟偏差', 'Codes use the local clock; synchronize Steam time manually to reduce clock differences')}</p>}
      <div className="game-status-actions">
        <button className="primary" disabled={!active || busy || !snapshot?.secretStorageAvailable || !!snapshot.readOnly} onClick={() => void perform('import')}>{operation === 'import' ? t('正在导入…', 'Importing…') : t('导入 .maFile', 'Import .maFile')}</button>
        <button disabled={!active || busy} onClick={() => void perform('read')}>{operation === 'read' ? t('正在读取…', 'Reading…') : t('刷新验证码', 'Refresh codes')}</button>
        <button disabled={!active || busy || !snapshot?.secretStorageAvailable} onClick={() => void perform('sync')}>{operation === 'sync' ? t('正在同步…', 'Synchronizing…') : t('同步 Steam 时间', 'Sync Steam time')}</button>
      </div>
      {error && <p className="game-status-notice error" role="alert">{steamAuthenticatorError(error, t)}</p>}
      {!snapshot && canRecover(error) && <div className="game-status-actions">
        <button className="primary" disabled={!active || busy} onClick={() => void perform('restore')}>{t('从 .maFile 恢复到独立库', 'Restore .maFile to a separate vault')}</button>
      </div>}
      {restoreError && <p className="game-status-notice error" role="alert">{steamAuthenticatorError(restoreError, t)}</p>}
      {notice && active && <p className="game-status-notice success" role="status">{notice === 'imported-local' ? t('令牌已导入并以明文保存在本机', 'Authenticator imported and saved locally as plain text')
        : notice === 'imported' ? t('令牌已导入并加密保存在本机', 'Authenticator imported and encrypted locally')
        : notice === 'removed-list' ? t('已从列表移除令牌，旧加密库和手机验证器不受影响', 'Removed from the list. The old encrypted vault and mobile authenticator are unchanged')
        : notice === 'removed' ? t('已删除工具箱中的本地令牌记录，手机验证器不受影响', 'The local toolbox entry was removed; the mobile authenticator is unchanged')
          : notice === 'exported-codes' ? t('已导出仅验证码备份，不包含交易确认材料或缺失的恢复码', 'A codes-only backup was exported without confirmation material or missing recovery codes')
            : notice === 'exported' ? t('已导出本机保留的令牌资料，不包含登录会话，请单独妥善保管', 'The retained local authenticator material was exported without login sessions; keep it private')
              : notice === 'recovery-viewed' ? t('已在系统窗口显示已有急救码，页面不接收码值；查看不等于已保存备份', 'The saved recovery code was shown in a native window, not returned to this page; viewing it does not mean a backup was saved')
          : t('已复制当前验证码', 'Current code copied')}</p>}
      {!active ? <p className="game-status-help">{t('页面隐藏时暂停验证码刷新与倒计时，重新显示后读取当前验证码', 'Code refresh and countdowns pause while hidden; current codes are read again when the page is visible')}</p>
        : entries.length > 0 ? <div className="game-status-key-table-wrap"><table className="game-status-key-table">
          <thead><tr><th scope="col">{t('账号', 'Account')}</th><th scope="col">{t('验证码', 'Code')}</th><th scope="col">{t('有效时间', 'Time remaining')}</th><th scope="col">{t('操作', 'Actions')}</th></tr></thead>
          <tbody>{entries.map(entry => {
            const code = saving ? null : displayCode(entry, now)
            const seconds = authenticatorSecondsRemaining(entry.expiresAt, now)
            return <tr key={entry.id}><th scope="row" className="steam-account-name"><strong>{entry.name}</strong>{entry.steamId && <div><code className="steam-account-id">{entry.steamId}</code></div>}
              <div className="steam-authenticator-capabilities"><span>{entry.capabilities?.hasConfirmations ? t('本地确认材料齐备', 'Local confirmation material ready') : t('仅验证码', 'Codes only')}</span>
                <span>{entry.capabilities?.fullBackup ? t('完整 SDA 备份材料', 'Full SDA backup material') : t('恢复资料可能不完整', 'Recovery material may be incomplete')}</span></div>
              {!entry.capabilities?.hasConfirmations && <small className="steam-authenticator-capability-note">{t('旧版仅验证码存档需重新导入原 maFile，才能补齐已有确认材料；不会捏造密钥或恢复码', 'Re-import the original maFile to supplement a legacy codes-only record; missing secrets or recovery codes are never invented')}</small>}</th>
              <td><code className="steam-authenticator-code" aria-label={t(`${entry.name} 的验证码`, `Code for ${entry.name}`)}>{code ?? '—'}</code></td>
              <td>{saving ? t('节能暂停显示', 'Display paused for energy saving') : code ? t(`${seconds} 秒后更新`, `Updates in ${seconds}s`) : t('等待刷新', 'Waiting for refresh')}</td>
              <td><div className="game-status-actions"><button disabled={busy || !code || !snapshot?.secretStorageAvailable} aria-label={t(`复制 ${entry.name} 的验证码`, `Copy code for ${entry.name}`)} onClick={() => void perform('copy', entry.id)}>{t('复制', 'Copy')}</button>
                <button disabled={busy || !snapshot?.secretStorageAvailable || typeof api.exportFile !== 'function'} aria-label={t(`导出 ${entry.name} 的敏感令牌备份`, `Export sensitive authenticator backup for ${entry.name}`)} onClick={() => void perform('export', entry.id)}>{operation === 'export' ? t('导出中…', 'Exporting…') : t('导出', 'Export')}</button>
                <button disabled={busy || !snapshot?.secretStorageAvailable || typeof api.showRecoveryCode !== 'function'} aria-label={t(`在系统窗口查看 ${entry.name} 的已有急救码`, `Show saved recovery code for ${entry.name} in native window`)} onClick={() => void perform('recovery', entry.id)}>{t('急救码', 'Recovery code')}</button>
                <button className="ghost danger-text" disabled={busy || !!snapshot?.readOnly} aria-label={t(`删除 ${entry.name} 的本地令牌`, `Remove local authenticator for ${entry.name}`)} onClick={() => void perform('remove', entry.id)}>{t('删除', 'Remove')}</button></div></td></tr>
          })}</tbody>
        </table></div> : !busy && snapshot?.secretStorageAvailable && !snapshot.legacyUnavailable && !snapshot.legacyPartial && <div className="game-status-empty"><h3>{t('尚未导入令牌', 'No authenticators imported')}</h3>
          <p>{t('选择你已有的 .maFile，不会自动扫描其它软件或目录', 'Choose an existing .maFile; no other applications or directories are scanned automatically')}</p></div>}
      <details className="game-status-help">
        <summary>{t('令牌与备份说明', 'About authenticators and backups')}</summary>
        <p>{t('查看验证码不会移除手机验证器，也不会自动确认交易。导入时会丢弃登录会话和 Cookie', 'When viewing codes, no mobile authenticator is removed and no trades are confirmed automatically. Login sessions and cookies are discarded on import')}</p>
        <p>{t('密钥不包含在普通数据导出或诊断日志中。单独导出的 .maFile 含未加密密钥，请妥善保管', 'Secrets are excluded from ordinary data exports and diagnostic logs. An exported .maFile contains unencrypted secrets. Keep it private')}</p>
      </details>
    </section>
    {tab === 'confirmations' && <div role="tabpanel" id="steam-authenticator-confirmations-panel" aria-labelledby="steam-authenticator-confirmations-tab">
      <SteamAuthenticatorConfirmationsPanel api={confirmationsApi} entries={metadata} selectedSteamId={selectedSteamId} visible={visible && pageActive} />
    </div>}
    {tab === 'setup' && <div role="tabpanel" id="steam-authenticator-setup-panel" aria-labelledby="steam-authenticator-setup-tab"><SteamAuthenticatorSetupPanel api={enrollmentApi} visible={visible && pageActive} /></div>}
  </section>
}
