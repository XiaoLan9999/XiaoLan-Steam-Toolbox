import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  SCREENSHOT_LIBRARY_PAGE_SIZE, safeScreenshotPreview, type ScreenshotCatalog, type ScreenshotImage,
  type ScreenshotLibraryItem, type ScreenshotLibraryPage, type ScreenshotLibraryQuery
} from '../../../shared/steam-screenshots'
import { useI18n, type Translate } from '../i18n'
import { UiError, unwrap } from '../ui'
import './screenshot-library.css'

interface LibraryProps {
  catalog: ScreenshotCatalog
  initialUserId: string
  /** null sends through the current Steam session. An empty string is an unselected local target. */
  targetUserId: string | null
  queueAppId: string | null
  onClose: () => void
  onQueued: (images: ScreenshotImage[], appId: string) => void
}

function libraryMessage(code: string, t: Translate): string {
  switch (code) {
    case 'SCREENSHOT_LIBRARY_CHANGED': case 'SCREENSHOT_FILE_CHANGED':
      return t('截图库有变化，请刷新后重新选择', 'The library changed. Refresh and select again')
    case 'SCREENSHOT_CATALOG_CHANGED': case 'SCREENSHOT_USER_NOT_FOUND':
      return t('本地账号或目录有变化，请关闭此窗口并刷新本地资料', 'Local accounts or folders changed. Close this window and refresh the local data')
    case 'SCREENSHOT_LIBRARY_EMPTY':
      return t('此处还没有本地截图', 'No local screenshots here yet')
    case 'SCREENSHOT_BUSY':
      return t('有其他截图操作正在进行，请稍后重试', 'A screenshot operation is in progress. Try again shortly')
    case 'SCREENSHOT_QUEUE_LIMIT':
      return t('待导入图片已超出上限，请分批添加', 'Too many images in the queue. Add fewer at a time')
    case 'SCREENSHOT_INVALID_IMAGE': case 'SCREENSHOT_IMAGE_TOO_LARGE': case 'SCREENSHOT_UNSUPPORTED_IMAGE':
      return t('部分图片格式或大小不支持，请改选其他截图', 'Unsupported image size or format. Choose other screenshots')
    case 'SCREENSHOT_LIBRARY_UNAVAILABLE':
      return t('无法访问该截图库，请检查 Steam 目录和读取权限', 'Cannot access this library. Check the Steam folder and read permissions')
    default: return t('无法完成操作，请刷新后重试', 'Could not complete this action. Refresh and try again')
  }
}

function useModal() {
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])
  return dialog
}

function LargePreview({ item, userId, refreshedAt, onClose }: {
  item: ScreenshotLibraryItem; userId: string; refreshedAt: string; onClose: () => void
}) {
  const dialog = useModal()
  const { t } = useI18n()
  const [large, setLarge] = useState<string | null>()
  const [attempt, retry] = useState(0)
  useEffect(() => {
    let live = true
    // Defer until the dialog is mounted, including the Strict Mode mount/cleanup cycle.
    void Promise.resolve().then(async () => {
      if (!live) return
      try {
        const result = await window.steamCommenter.previewLibraryScreenshot({ userId, refreshedAt, ids: [item.id] })
        if (live) setLarge(safeScreenshotPreview(unwrap(result)) ?? null)
      } catch {
        if (live) setLarge(null)
      }
    })
    return () => { live = false }
  }, [item.id, userId, refreshedAt, attempt])

  return <dialog ref={dialog} className="shot-library-preview" aria-label={item.name}
    onCancel={event => { event.preventDefault(); event.stopPropagation(); onClose() }}>
    <header><strong>{item.name}</strong><button type="button" onClick={onClose}>{t('关闭预览', 'Close preview')}</button></header>
    {large === undefined && <small role="status">{t('正在载入大图…', 'Loading larger preview…')}</small>}
    {large === null && <div role="status">
      {t('大图暂不可用，当前显示缩略图', 'Larger preview unavailable. Showing the thumbnail')}
      <button type="button" onClick={() => { setLarge(undefined); retry(n => n + 1) }}>{t('重试', 'Retry')}</button>
    </div>}
    <img src={large ?? safeScreenshotPreview(item.previewUrl ?? '')} alt={item.name} onError={() => { if (large) setLarge(null) }} />
  </dialog>
}

export function ScreenshotLibraryPanel(props: LibraryProps) {
  const [source, setSource] = useState(props.initialUserId)
  return <LibraryDialog key={props.catalog.refreshedAt} {...props} initialUserId={source} changeSource={setSource} />
}

function LibraryDialog({ catalog, initialUserId: userId, targetUserId, queueAppId, onClose, onQueued, changeSource }:
  LibraryProps & { changeSource: (id: string) => void }) {
  const { t, language } = useI18n()
  const dialog = useModal()
  const grid = useRef<HTMLDivElement>(null)
  const action = useRef(false)
  const [busy, setBusy] = useState<'queue' | 'folder' | null>(null)
  const [query, setQuery] = useState<ScreenshotLibraryQuery>({ userId, refreshedAt: catalog.refreshedAt, page: 0 })
  const [games, setGames] = useState<ScreenshotLibraryPage['games']>([])
  const [loading, setLoading] = useState(true)
  const [data, setData] = useState<ScreenshotLibraryPage | null>(null)
  const [error, setError] = useState('')
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState<ScreenshotLibraryItem[]>([])
  const [preview, setPreview] = useState<ScreenshotLibraryItem | null>(null)

  const names = useMemo(() => new Map(catalog.games.map(game => [game.appId, game.name])), [catalog.games])
  const gameName = (id: string) => names.get(id) || `App ${id}`
  const gameLabel = (id: string) => names.get(id) ? `${gameName(id)} · ${id}` : gameName(id)
  const account = catalog.users.find(user => user.id === userId)
  const target = catalog.users.find(user => user.id === targetUserId)
  const destinationReady = targetUserId === null || !!target
  const format = useMemo(() => new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short' }), [language])
  const selectionAppId = selected[0]?.appId
  const canQueue = !!data && destinationReady && !!selectionAppId && (queueAppId === null || queueAppId === selectionAppId)
  const match = (text: string) => {
    const term = text.trim().toLocaleLowerCase()
    return games.filter(game => gameLabel(game.appId).toLocaleLowerCase().includes(term))
  }
  const matching = search.trim() ? match(search) : games
  const choosingGame = !!search.trim() && !query.appId
  const currentPage = data?.page ?? 0
  const pages = Math.max(1, Math.ceil((data?.total ?? 0) / SCREENSHOT_LIBRARY_PAGE_SIZE))

  useEffect(() => {
    if (!account) return
    let live = true
    const load = async () => {
      try {
        const page = unwrap(await window.steamCommenter.listScreenshotLibrary(query))
        if (!live) return
        setGames(page.games)
        setData(page)
        if (grid.current) grid.current.scrollTop = 0
      } catch (reason) {
        if (live) setError(reason instanceof UiError ? reason.code : 'SCREENSHOT_LIBRARY_UNAVAILABLE')
      } finally {
        if (live) setLoading(false)
      }
    }
    void load()
    return () => { live = false }
  }, [query, !!account])

  const navigate = (appId = '', page = 0, source = userId) => {
    if (action.current) return
    setPreview(null)
    setSelected([])
    setError('')
    setLoading(true)
    setData(null)
    setQuery({ userId: source, refreshedAt: catalog.refreshedAt, page, ...(appId ? { appId } : {}) })
  }
  const filter = (text: string) => {
    setSearch(text)
    setSelected([])
    const found = match(text)
    const id = text.trim() && found.length === 1 ? found[0]?.appId : undefined
    if (query.appId !== id) navigate(id)
  }

  const perform = async (kind: 'queue' | 'folder', appId?: string) => {
    if (action.current || !account || (kind === 'queue' && !canQueue)) return
    action.current = true
    setBusy(kind)
    if (data) setError('')
    const { refreshedAt } = catalog
    try {
      if (kind === 'folder') {
        unwrap(await window.steamCommenter.openScreenshotLibraryFolder({ userId, refreshedAt, ...(appId ? { appId } : {}) }))
      } else if (selectionAppId) {
        const images = unwrap(await window.steamCommenter.queueLibraryScreenshots({ userId, refreshedAt, ids: selected.map(item => item.id) }))
        if (dialog.current?.open) onQueued(images, selectionAppId)
      }
    } catch (reason) {
      if (!dialog.current?.open) return
      const code = reason instanceof UiError ? reason.code : 'SCREENSHOT_LIBRARY_UNAVAILABLE'
      if (code === 'SCREENSHOT_LIBRARY_CHANGED' || code === 'SCREENSHOT_FILE_CHANGED') {
        setSelected([])
        setData(null)
      }
      setError(code)
    } finally {
      action.current = false
      if (dialog.current?.open) setBusy(null)
    }
  }

  return <dialog ref={dialog} className="shot-library" aria-labelledby="shot-library-title"
    onCancel={event => { event.preventDefault(); if (!action.current) onClose() }}>
    <header>
      <h2 id="shot-library-title">{t('本地截图库', 'Local screenshots')}</h2>
      <button type="button" disabled={!!busy} onClick={onClose}>{t('关闭', 'Close')}</button>
    </header>
    <div className="shot-library-filters">
      <label>{t('查看账号', 'Browse account')}
        <select value={userId} disabled={!!busy} onChange={event => {
          const id = event.currentTarget.value
          changeSource(id)
          setSearch('')
          setGames([])
          navigate('', 0, id)
        }}>
          {!account && <option value={userId} disabled>{t('账号不可用', 'Unavailable')}</option>}
          {catalog.users.map(user => <option key={user.id} value={user.id}>
            {user.displayName} · {user.id}{user.id === catalog.activeUserId ? t('（当前登录）', ' (signed in)') : ''}
          </option>)}
        </select>
      </label>
      <label>{t('搜索游戏', 'Find a game')}
        <input type="search" value={search} placeholder={t('游戏名或 AppID', 'Name or App ID')} disabled={!!busy || (!games.length && !search)}
          onChange={event => filter(event.currentTarget.value)}
          onKeyDown={event => {
            if (event.key === 'Enter' && search.trim() && !event.nativeEvent.isComposing && matching[0]) {
              navigate(matching[0].appId)
              setSearch('')
            }
          }} />
      </label>
      <label>{t('游戏', 'Game')}
        <select value={query.appId ?? ''} disabled={!!busy || (!games.length && !query.appId)}
          onChange={event => { setSearch(''); navigate(event.currentTarget.value) }}>
          <option value="">{t('全部游戏', 'All games')}</option>
          {query.appId && !matching.some(game => game.appId === query.appId) &&
            <option value={query.appId}>{gameLabel(query.appId)} (0)</option>}
          {matching.map(game => <option key={game.appId} value={game.appId}>{gameLabel(game.appId)} ({game.count})</option>)}
        </select>
      </label>
    </div>
    <div className="shot-library-actions">
      <button type="button" disabled={!!busy || !account || loading} onClick={() => void perform('folder')}>{t('打开账号文件夹', 'Open account folder')}</button>
      {query.appId && <button type="button" disabled={!!busy || !account || loading}
        onClick={() => void perform('folder', query.appId)}>{t('打开游戏文件夹', 'Open game folder')}</button>}
      <button type="button" disabled={!!busy || !account || loading} onClick={() => navigate(query.appId)}>
        {error ? t('重新加载', 'Reload') : t('刷新', 'Refresh')}
      </button>
      {data && !choosingGame && <small>{t(`共 ${data.total} 张`, `${data.total} screenshots`)}{data.truncated ? t('（仅显示部分）', ' (partial list)') : ''}</small>}
    </div>
    {(!account || error) && <p className="shot-library-error" role="alert">{libraryMessage(account ? error : 'SCREENSHOT_USER_NOT_FOUND', t)}</p>}
    <div ref={grid} className="shot-library-grid" aria-busy={!!account && loading}>
      {choosingGame
        ? <p role="status">{matching.length
          ? t(`找到 ${matching.length} 个游戏，请在游戏列表中选择`, `${matching.length} matches. Select a game from the list`)
          : t('没有匹配的游戏', 'No matching games')}</p>
        : !data ? account && loading && <p role="status">{t('正在读取截图库…', 'Loading screenshots…')}</p>
          : !data.items.length ? <p role="status">{libraryMessage('SCREENSHOT_LIBRARY_EMPTY', t)}</p>
            : data.items.map(item => {
              const src = safeScreenshotPreview(item.previewUrl ?? '')
              const checked = selected.some(other => other.id === item.id)
              const enabled = queueAppId !== '' && (queueAppId === null || queueAppId === item.appId)
                && (!selectionAppId || selectionAppId === item.appId)
              return <article key={item.id} className={checked ? 'is-selected' : ''}>
                <button className="shot-library-thumb" type="button" disabled={!src || !!busy}
                  aria-label={t(`预览 ${item.name}`, `Preview ${item.name}`)} onClick={() => setPreview(item)}>
                  {src ? <img alt="" src={src} /> : t('暂无预览', 'No preview')}
                </button>
                <label title={item.name}>
                  <input type="checkbox" aria-label={t(`选择 ${item.name}`, `Select ${item.name}`)}
                    disabled={!enabled || !!busy || !destinationReady} checked={checked} onChange={() => setSelected(previous =>
                      checked ? previous.filter(other => other.id !== item.id) : [...previous, item])} />
                  <span>{gameName(item.appId)}
                    <small>{Number.isFinite(Date.parse(item.takenAt)) ? format.format(new Date(item.takenAt)) : item.name}</small>
                  </span>
                </label>
              </article>
            })}
    </div>
    {pages > 1 && !choosingGame && <nav className="shot-library-pages" aria-label={t('截图分页', 'Screenshot pages')}>
      <button type="button" disabled={!!busy || currentPage === 0} onClick={() => navigate(query.appId, currentPage - 1)}>{t('上一页', 'Previous')}</button>
      <span>{currentPage + 1} / {pages}</span>
      <button type="button" disabled={!!busy || currentPage + 1 >= pages} onClick={() => navigate(query.appId, currentPage + 1)}>{t('下一页', 'Next')}</button>
    </nav>}
    <footer>
      <div>
        <strong>{t('导入目标', 'Import to')} · {targetUserId === null ? t('Steam 客户端当前账号', 'Current Steam session')
          : target ? `${target.displayName} · ${target.id}` : t('请先选择目标账号', 'Choose an account first')}</strong>
        <p>{queueAppId === '' ? t('请先为待导入图片选择游戏或清空队列', 'Choose a game for the queued images or clear the queue first')
          : queueAppId ? t(`当前队列仅可添加 ${gameLabel(queueAppId)} 的截图`, `Only ${gameLabel(queueAppId)} screenshots can be added to this queue`)
            : t('可多选本页同一游戏的截图，翻页会清空选择', 'Select one game per page. Changing pages clears the selection')}</p>
        <p>{userId === catalog.activeUserId
          ? t('上传请在 Steam「查看 → 录制与截图」中确认', 'Confirm uploads in Steam under View → Recordings & Screenshots')
          : t('如需用原账号上传，请在 Steam 切回该账号，在「查看 → 录制与截图」中确认上传', 'To upload as the original account, switch back to it in Steam and confirm under View → Recordings & Screenshots')}</p>
      </div>
      <button type="button" className="primary" disabled={!!busy || !canQueue} onClick={() => void perform('queue')}>
        {busy === 'queue' ? t('正在添加…', 'Adding…') : t(`加入待导入 (${selected.length})`, `Add to queue (${selected.length})`)}
      </button>
    </footer>
    {account && preview && <LargePreview key={preview.id} item={preview} userId={userId}
      refreshedAt={catalog.refreshedAt} onClose={() => setPreview(null)} />}
  </dialog>
}
