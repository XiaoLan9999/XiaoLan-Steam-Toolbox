import type { AppSnapshot } from '../../../shared/types'
import { useState, type ReactNode } from 'react'
import { useI18n } from '../i18n'
import { avatarFallback } from '../ui'
import './welcome-panel.css'

export type WelcomeDestination = 'friends' | 'history' | 'tools' | 'screenshots' | 'game-status' | 'steam-accounts' | 'authenticator'

const glyphs = {
  friends: 'M6 17H5a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3h14a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3h-7l-6 4z M7 9h10M7 13h6',
  'game-status': 'M9 6h6c3 0 4.6 1.3 5.2 4l1.4 6.3c.6 2.9-2.4 4.3-4.3 2.3L14.8 16H9.2l-2.5 2.6c-1.9 2-4.9.6-4.3-2.3L3.8 10C4.4 7.3 6 6 9 6Z M8 9v4m-2-2h4m5 1h.2m2-2h.2',
  tools: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z M3 17l5-5 4 4 5-6 4 4 M8 8h.1',
  screenshots: 'M5 7h2l2-3h6l2 3h2a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3v-7a3 3 0 0 1 3-3Z M16 13a4 4 0 1 1-8 0 4 4 0 1 1 8 0',
  'steam-accounts': 'M3 11V9a3 3 0 0 1 3-3h14l-3-3m3 3-3 3 M21 13v2a3 3 0 0 1-3 3H4l3-3m-3 3 3 3',
  authenticator: 'M12 2 3.5 5v6c0 5 4.5 9 8.5 11 4-2 8.5-6 8.5-11V5Z M8 12l2.8 2.8L16 9.5',
  person: 'M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0 M4 21v-1a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v1',
  add: 'M5 12h14M12 5v14',
  cloud: 'M6 19a4.5 4.5 0 0 1-.7-8.95A7 7 0 0 1 19 9.5 4.8 4.8 0 0 1 18 19Z',
  next: 'm9 6 6 6-6 6',
  settings: 'M3 7h3m4 0h11M3 17h11m4 0h3 M10 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0 M18 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0'
}

function Icon({ name }: { name: keyof typeof glyphs }): React.JSX.Element {
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={glyphs[name]} /></svg>
}

export function WelcomePanel({ snapshot, onNavigate, onLogin, onSettings, onCloud, cloudUser, connectionNotice }: {
  snapshot: AppSnapshot
  onNavigate(destination: WelcomeDestination): void
  onLogin(): void
  onSettings(): void
  onCloud?(): void
  cloudUser?: string | null
  connectionNotice?: ReactNode
}): React.JSX.Element {
  const { t } = useI18n()
  const [failedAvatar, setFailedAvatar] = useState<string>()
  const account = snapshot.accounts.find(item => item.id === snapshot.activeAccountId)
  const batch = snapshot.activeBatch?.accountId === account?.id ? snapshot.activeBatch : null
  const status = {
    authenticated: t('已登录', 'Signed in'),
    restoring: t('正在恢复', 'Restoring'),
    expired: t('需要登录', 'Sign-in required'),
    error: t('连接错误', 'Connection error'),
    offline: t('未连接', 'Disconnected')
  }
  const cards: Array<{ destination: Exclude<WelcomeDestination, 'history'>; title: string; description: string; label: string }> = [
    { destination: 'friends', title: t('好友留言板', 'Friend comments'),
      description: t('管理好友分组、黑名单和留言任务', 'Manage friend groups, the blacklist and comment tasks'),
      label: t('打开留言板', 'Open comments') },
    { destination: 'game-status', title: t('游戏状态与自定义', 'Game status & presence'),
      description: t('模拟 AppID 或编辑游戏子状态', 'Simulate an AppID or edit your current game’s substatus'),
      label: t('打开游戏状态', 'Open game status') },
    { destination: 'tools', title: t('艺术作品与背景', 'Artwork & backgrounds'),
      description: t('选择背景，裁剪展柜主图和侧图', 'Choose backgrounds and crop main and side showcase images'),
      label: t('打开艺术作品工具', 'Open artwork tools') },
    { destination: 'screenshots', title: t('Steam 截图工具', 'Steam screenshots'),
      description: t('将本地图片导入指定游戏的截图库', 'Import local images into a game’s screenshot library'),
      label: t('打开截图工具', 'Open screenshots') },
    { destination: 'steam-accounts', title: t('Steam 账号切换', 'Steam account switcher'),
      description: t('双击切换账号会强制关闭 Steam', 'Double-click to force-close Steam and switch accounts'),
      label: t('打开账号切换', 'Open account switcher') },
    { destination: 'authenticator', title: t('本地手机令牌', 'Local authenticators'),
      description: t('导入 maFile，查看 Steam Guard 验证码', 'Import maFiles and view Steam Guard codes'),
      label: t('打开手机令牌', 'Open authenticators') }
  ]
  return <section className="toolbox-home" aria-label={t('工具箱欢迎', 'Toolbox welcome')}>
    <header className="toolbox-home-context">
      <div className="welcome-steam-profile">
        {account?.avatarUrl && account.avatarUrl !== failedAvatar
          ? <img className="avatar" src={account.avatarUrl} alt="" referrerPolicy="no-referrer" onError={() => setFailedAvatar(account.avatarUrl)} />
          : <span className="avatar fallback" aria-hidden="true">{account ? avatarFallback(account.displayName) : <Icon name="person" />}</span>}
        <div className="welcome-steam-identity">
          <span className="welcome-steam-name" title={account?.displayName}>{account ? t(`当前账号：${account.displayName}`, `Selected: ${account.displayName}`) : t('尚未选择账号', 'No account selected')}</span>
          <div className="welcome-steam-status">
            {account && <span><i className={`status-dot ${account.sessionState}`} />Steam · {status[account.sessionState]}</span>}
            <span>{t(`${snapshot.accounts.length} 个已保存账号`, snapshot.accounts.length === 1 ? '1 saved account' : `${snapshot.accounts.length} saved accounts`)}</span>
          </div>
        </div>
      </div>
      <div className="welcome-account-actions">
        <button type="button" className="ghost" onClick={onLogin}><Icon name="add" />{t('添加账号（Steam）', 'Add Steam account')}</button>
        <button type="button" className="toolbox-account-button" onClick={onCloud ?? onSettings}>
          <Icon name="cloud" />{t('工具箱账号', 'Toolbox account')}
          {cloudUser && <span className="welcome-cloud-user" title={cloudUser}>{cloudUser}</span>}
        </button>
      </div>
    </header>
    {connectionNotice}
    {batch && <section className="toolbox-home-task" aria-label={t('当前留言任务', 'Current comment task')}>
      <div><strong>{batch.status === 'running' ? t('留言任务正在进行', 'Comment task in progress')
        : batch.status === 'paused' ? t('有一项暂停的留言任务', 'A comment task is paused') : t('有一项待处理留言任务', 'A comment task is pending')}</strong>
        <p>{t(`已确认 ${batch.sentVerified} · 待核对 ${batch.uncertain} · 待发 ${batch.pending}`,
          `Confirmed ${batch.sentVerified} · Uncertain ${batch.uncertain} · Pending ${batch.pending}`)}</p></div>
      <button onClick={() => onNavigate('history')}>{t('查看原任务', 'View existing task')}</button>
    </section>}
    <div className="toolbox-home-grid">{cards.map(card => <button type="button" className="toolbox-home-card"
      key={card.destination} data-tool={card.destination} title={card.label}
      aria-labelledby={`welcome-${card.destination}`} aria-describedby={`welcome-${card.destination}-info`}
      onClick={() => onNavigate(card.destination)}>
      <span className="welcome-tool-icon"><Icon name={card.destination} /></span>
      <span className="welcome-tool-copy">
        <strong id={`welcome-${card.destination}`}>{card.title}</strong>
        <span id={`welcome-${card.destination}-info`}>{card.description}</span>
      </span>
      <Icon name="next" />
    </button>)}</div>
    <footer className="toolbox-home-footer">
      <button type="button" className="ghost" onClick={onSettings}><Icon name="settings" />{t('设置、主题与数据迁移', 'Settings, theme & data transfer')}</button>
    </footer>
  </section>
}
