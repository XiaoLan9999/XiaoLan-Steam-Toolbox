import type { AppSnapshot } from '../../../shared/types'
import type { ReactNode } from 'react'
import { useI18n } from '../i18n'
import './welcome-panel.css'

export type WelcomeDestination = 'friends' | 'history' | 'tools' | 'screenshots' | 'game-status' | 'steam-accounts' | 'authenticator'

export function WelcomePanel({ snapshot, onNavigate, onLogin, onSettings, connectionNotice }: {
  snapshot: AppSnapshot
  onNavigate(destination: WelcomeDestination): void
  onLogin(): void
  onSettings(): void
  connectionNotice?: ReactNode
}): React.JSX.Element {
  const { t } = useI18n()
  const account = snapshot.accounts.find(item => item.id === snapshot.activeAccountId)
  const batch = snapshot.activeBatch?.accountId === account?.id ? snapshot.activeBatch : null
  const cards: Array<{ destination: WelcomeDestination; title: string; description: string; label: string }> = [
    { destination: 'friends', title: t('好友留言板', 'Friend comments'),
      description: t('管理好友分组、黑名单和留言任务', 'Manage friend groups, the blacklist and comment tasks'),
      label: t('打开留言板', 'Open comments') },
    { destination: 'game-status', title: t('游戏状态与自定义', 'Game status & presence'),
      description: t('模拟 AppID，或编辑当前游戏的子状态', 'Simulate an AppID or edit your current game’s substatus'),
      label: t('打开游戏状态', 'Open game status') },
    { destination: 'tools', title: t('艺术作品与背景', 'Artwork & backgrounds'),
      description: t('选择背景，裁剪展柜主图和侧图', 'Choose backgrounds and crop main and side showcase images'),
      label: t('打开艺术作品工具', 'Open artwork tools') },
    { destination: 'screenshots', title: t('Steam 截图工具', 'Steam screenshots'),
      description: t('将本地图片导入指定游戏的截图库', 'Import local images into a game’s screenshot library'),
      label: t('打开截图工具', 'Open screenshots') },
    { destination: 'steam-accounts', title: t('Steam 账号切换', 'Steam account switcher'),
      description: t('双击 Steam 已缓存账号，强制结束客户端后直接切换，不切换工具箱账号', 'Double-click a cached Steam account to force-close the client and switch, independently of the toolbox account'),
      label: t('打开账号切换', 'Open account switcher') },
    { destination: 'authenticator', title: t('本地手机令牌', 'Local authenticators'),
      description: t('导入已有 maFile，查看 Steam Guard 验证码', 'Import existing maFiles and view Steam Guard codes'),
      label: t('打开手机令牌', 'Open authenticators') }
  ]
  return <section className="toolbox-home" aria-label={t('工具箱欢迎', 'Toolbox welcome')}>
    <header className="toolbox-home-context">
      <span>{t(`${snapshot.accounts.length} 个已保存账号`, `${snapshot.accounts.length} saved accounts`)}</span>
      <span>{account ? t(`当前账号：${account.displayName}`, `Selected: ${account.displayName}`) : t('尚未选择账号', 'No account selected')}</span>
      <div className="welcome-account-actions">
        <button className="ghost" onClick={onLogin}>{t('添加账号（Steam）', 'Add account (Steam)')}</button>
        <button onClick={onSettings}>{t('工具箱账号', 'Toolbox account')}</button>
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
    <div className="toolbox-home-grid">{cards.map(card => <article className="toolbox-home-card" key={card.destination}>
      <h2>{card.title}</h2><p>{card.description}</p>
      <button className="ghost" onClick={() => onNavigate(card.destination)}>{card.label}<span aria-hidden="true"> &gt;</span></button>
    </article>)}</div>
    <footer className="toolbox-home-footer"><button className="ghost" onClick={onSettings}>{t('设置、主题与数据迁移', 'Settings, theme & data transfer')}</button></footer>
  </section>
}
