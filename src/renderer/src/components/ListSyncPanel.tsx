import { useRef, useState } from 'react'
import type { AccountView, IpcResult } from '../../../shared/types'
import type { ListSyncSummary as Summary } from '../../../shared/list-sync'
import { useI18n, type Translate } from '../i18n'
import type { RunAction } from './types'
import './list-sync-panel.css'

type Operation = 'inspect' | 'upload' | 'download' | 'inspectReview' | 'importReview'
type Status = { operation: Operation; summary: Summary } | { operation: Operation; error: string }

function errorMessage(code: string, t: Translate): string {
  switch (code) {
    case 'listSync.error.origin': return t('请输入自建服务的 HTTPS 地址，本机测试可填回环地址', 'Enter the HTTPS origin of your server, or a loopback address for local testing')
    case 'listSync.error.token':
    case 'listSync.error.auth': return t('请核对服务器地址和访问密钥，再检查服务器', 'Check the server address and access key, then check the server again')
    case 'listSync.error.owner':
    case 'LIST_SYNC_OWNER_MISMATCH':
    case 'ACCOUNT_NOT_FOUND':
    case 'ACCOUNT_NOT_ACTIVE': return t('请选中名单所属的工具箱账号，再重新检查', 'Select the toolbox account that owns these lists and check again')
    case 'listSync.error.conflict':
    case 'listSync.error.revision':
    case 'LIST_SYNC_CHANGED': return t('服务器名单已变化，请重新检查后再合并', 'The server lists changed. Check the server again before merging')
    case 'LIST_SYNC_REVIEW_CHANGED':
    case 'LIST_SYNC_REVIEW_BUSY': return t('请从托盘彻底退出旧审阅版，再重新检查该目录', 'Exit the old review build from its tray menu, then check its directory again')
    case 'LIST_SYNC_REVIEW_INVALID': return t('无法核验审阅版数据库。请保留该目录及原来的备份', 'The review database could not be validated. Keep its directory and your original backup')
    case 'listSync.error.uncertainWrite': return t('服务器可能已收到上传，请先重新检查名单', 'The server may have received the upload. Check the lists again')
    case 'listSync.error.connection':
    case 'listSync.error.server': return t('无法连接同步服务，请检查地址、网络和服务状态', 'Could not reach the sync service. Check the address, network and server status')
    case 'listSync.error.tooLarge':
    case 'listSync.error.document':
    case 'listSync.error.contentType':
    case 'LIST_SYNC_INVALID': return t('名单大小或格式校验失败，请检查数据或服务端版本', 'List size or format validation failed. Check the data and the server version')
    case 'LIST_SYNC_BUSY': return t('另一个名单操作正在进行，请稍后重新检查', 'Another list operation is in progress. Check again when it finishes')
    default: return t('名单操作未完成，请重新检查来源后重试', 'The list operation did not finish. Check the source and try again')
  }
}

function listCounts(summary: Summary, t: Translate): string {
  return t(`黑名单 ${summary.blacklist} 人，分组 ${summary.groups} 个，分组成员关系 ${summary.members} 条`,
    `Blacklist entries: ${summary.blacklist}, groups: ${summary.groups}, memberships: ${summary.members}`)
}

function Result({ status }: { status: Status | null }): React.JSX.Element | null {
  const { t } = useI18n()
  if (!status) return null
  if ('error' in status) return <p className="diagnostic-export-error" role="alert">{errorMessage(status.error, t)}</p>
  const { operation, summary } = status
  let message: string
  switch (operation) {
    case 'inspectReview':
      message = summary.revision === null ? t('审阅版目录中未找到此账号的名单', 'No lists for this account were found in the review directory')
        : t('审阅版名单：', 'Review lists: ') + listCounts(summary, t)
      break
    case 'inspect':
      message = summary.revision === null ? t('服务器尚无此账号的名单，可以上传第一份', 'The server has no lists for this account yet. You can upload the first copy')
        : t('服务器名单：', 'Server lists: ') + listCounts(summary, t)
      break
    case 'upload':
      message = t('已合并到服务器，现有', 'Merged into the server. Current totals: ') + listCounts(summary, t)
      break
    default:
      message = t('本机已添加：', 'Added on this computer: ') + listCounts(summary, t)
      if (summary.skipped) message += t(`。另有 ${summary.skipped} 位好友未出现在本机好友列表，刷新好友后可再次合并`,
        `. Missing from the local friend list: ${summary.skipped}. Refresh friends and merge again`)
  }
  return <p className="diagnostic-export-result" role="status">{message}</p>
}

export function ListSyncPanel({ account, disabled, onBusy, runAction }: {
  account?: AccountView; disabled: boolean; onBusy(value: boolean): void; runAction: RunAction
}): React.JSX.Element {
  const { t } = useI18n()
  const [origin, setOrigin] = useState('')
  const [token, setToken] = useState('')
  const [remote, setRemote] = useState<Summary | null>(null)
  const [review, setReview] = useState<Summary | null>(null)
  const [remoteStatus, setRemoteStatus] = useState<Status | null>(null)
  const [reviewStatus, setReviewStatus] = useState<Status | null>(null)
  const [working, setWorking] = useState(false)
  const pending = useRef(false)
  const bridge = typeof window !== 'undefined' ? window.steamCommenter?.listSync : undefined
  const busy = disabled || working || !bridge
  const changeTarget = (field: 'origin' | 'token', next: string): void => {
    if (pending.current) return
    if (field === 'origin') {
      // A key entered for one server must not follow an edited destination.
      setOrigin(next)
      setToken('')
    } else setToken(next)
    setRemote(null)
    setRemoteStatus(null)
  }
  const execute = async (operation: Operation): Promise<void> => {
    if (!account || !bridge || busy || pending.current) return
    const localReview = operation === 'inspectReview' || operation === 'importReview'
    if (!localReview && (!origin.trim() || !token)) return
    const target = { accountId: account.id, origin: origin.trim(), token }
    let request: () => Promise<IpcResult<Summary>>
    switch (operation) {
      case 'inspect': request = () => bridge.inspect(target); break
      case 'upload':
        if (!remote) return
        request = () => bridge.upload(target, remote.revision)
        break
      case 'download':
        if (!remote?.revision) return
        request = () => bridge.download(target, remote.revision)
        break
      case 'inspectReview': request = () => bridge.inspectReview(account.id); break
      case 'importReview': {
        const revision = review?.revision
        if (!revision) return
        request = () => bridge.importReview(account.id, revision)
        break
      }
    }
    const setPreview = localReview ? setReview : setRemote
    const setStatus = localReview ? setReviewStatus : setRemoteStatus
    pending.current = true
    setWorking(true)
    onBusy(true)
    setPreview(null)
    setStatus(null)
    try {
      const response = await runAction(t('正在处理名单', 'Processing lists'), async () => {
        try { return await request() }
        catch { return null }
      })
      if (!response?.ok) {
        setStatus({ operation, error: response?.error.code ?? '' })
        return
      }
      if (operation === 'inspectReview' || operation === 'inspect') setPreview(response.data)
      setStatus({ operation, summary: response.data })
    } finally {
      pending.current = false
      setWorking(false)
      onBusy(false)
    }
  }
  return <section className="list-sync-panel" aria-labelledby="list-sync-heading">
    <h3 id="list-sync-heading">{t('名单同步与恢复', 'List sync and recovery')}</h3>
    {!account ? <p>{t('请先在侧栏选择名单所属的账号。如果尚未添加，请先添加同一个 Steam 账号', 'Select the account that owns the lists in the sidebar. If it is missing, add that Steam account first')}</p> : <>
      <p>{t('当前账号', 'Current account')} <strong>{account.displayName}</strong> · <code>{account.steamId}</code></p>
      <fieldset className="list-sync-source" disabled={busy}>
        <legend>{t('从本机审阅版恢复', 'Recover from the local review build')}</legend>
        <p>{t('在旧审阅版中添加过名单？先退出旧版，再检查它的数据目录。确认合并只会向当前账号添加缺少的名单项',
          'If you added entries in the old review build, exit it and check its data directory. Merging adds missing entries to the current account')}</p>
        <div className="settings-transfer-actions">
          <button type="button" onClick={() => void execute('inspectReview')}>{t('检查审阅版名单', 'Check review lists')}</button>
          {review?.revision && <button type="button" onClick={() => void execute('importReview')}>{t('将审阅版名单合并到本机', 'Merge review lists into this computer')}</button>}
        </div>
        <Result status={reviewStatus} />
      </fieldset>
      <fieldset className="list-sync-source" disabled={busy}>
        <legend>{t('自建服务器同步', 'Sync with your server')}</legend>
        <p>{t('手动同步当前账号的黑名单、好友分组及成员。上传会将这些资料发送到下方地址。双向合并均保留已有名单项',
          'Manually sync this account’s blacklist, friend groups and memberships. Upload sends these records to the address below. Both merge directions keep existing entries')}</p>
        <label>{t('服务器地址', 'Server address')}<input type="url" value={origin} placeholder="https://sync.example.com"
          spellCheck={false} autoComplete="off" onChange={e => changeTarget('origin', e.target.value)} /></label>
        <label>{t('服务端访问密钥（关闭设置后清除）', 'Server access key (cleared when settings close)')}
          <input type="password" value={token} autoComplete="off" spellCheck={false}
            onChange={e => changeTarget('token', e.target.value)} /></label>
        <div className="settings-transfer-actions">
          <button type="button" disabled={!origin.trim() || !token} onClick={() => void execute('inspect')}>{t('检查服务器名单', 'Check server lists')}</button>
          {remote && <button type="button" onClick={() => void execute('upload')}>{t('上传并合并到服务器', 'Upload and merge into server')}</button>}
          {remote?.revision && <button type="button" onClick={() => void execute('download')}>{t('下载并合并到本机', 'Download and merge into this computer')}</button>}
        </div>
        <Result status={remoteStatus} />
      </fieldset>
    </>}
  </section>
}
