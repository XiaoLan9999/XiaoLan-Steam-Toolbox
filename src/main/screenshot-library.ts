import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { DomainError } from '../shared/domain'
import {
  SCREENSHOT_LIBRARY_PAGE_SIZE, type ScreenshotCatalog, type ScreenshotLibraryPage,
  type ScreenshotLibraryQuery, type ScreenshotLibrarySelection
} from '../shared/steam-screenshots'
import {
  headerDimensions, isGameId, isId, MAX_IMAGE_BYTES, regularFile, safeDirectory, safeRoot,
  validateGeometry, type ScreenshotImageAdapter
} from './steam-screenshots'

type Owner = Pick<ScreenshotLibraryQuery, 'userId' | 'refreshedAt'>
interface Scope extends Owner { root: string }
interface Shot { appId: string; name: string; mtime: number; identity: string }
interface DisplayedPage extends Scope { shots: Map<string, Shot> }

const MAX_REMOTE_ENTRIES = 2_000
const MAX_SCREENSHOT_ENTRIES = 20_000
const MAX_THUMBNAIL_BYTES = 2 * 1024 * 1024
const MAX_PREVIEW_BYTES = 3 * 1024 * 1024 // At most 4 MiB of base64 across IPC.
const changed = () => new DomainError('SCREENSHOT_LIBRARY_CHANGED', '本地用户或截图已变更，请刷新截图库后重新选择')
const unavailable = () => new DomainError('SCREENSHOT_LIBRARY_UNAVAILABLE', '无法访问本地截图库，请检查 Steam 目录')
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT'
const isImage = (name: string) => !/[:\\/\0-\x1f]/.test(name) && /\.(png|jpe?g|webp|bmp)$/i.test(name)

async function statImage(file: string, maxBytes: number) {
  const stat = await fs.lstat(file, { bigint: true })
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.size < 1n || stat.size > maxBytes) throw unavailable()
  return { mtime: Number(stat.mtimeMs), identity: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') }
}

// Scan metadata only. Resolve every directory component and the final file again before any read or handoff.
async function checkedFile(directory: string, name: string, maxBytes: number, identity?: string) {
  const file = path.join(directory, name)
  const stat = await statImage(file, maxBytes)
  if (identity && stat.identity !== identity) throw changed()
  if (path.resolve(await fs.realpath(file)).toLowerCase() !== file.toLowerCase()) throw unavailable()
  return { file, identity: stat.identity }
}

async function remoteDirectory(scope: Scope): Promise<string> {
  return safeDirectory(await safeRoot(scope.root), ['userdata', scope.userId, '760', 'remote'], false)
}

export class ScreenshotLibrary {
  private generation = 0
  private pending = Promise.resolve()
  private displayed?: DisplayedPage
  private previewing = false

  constructor(private readonly options: {
    catalog(): ScreenshotCatalog
    openPath(path: string): Promise<string>
    imageAdapter: ScreenshotImageAdapter
  }) {}

  invalidate(): void {
    this.generation++
    this.displayed = undefined
  }

  private scope(input: Owner, expectedRoot?: string): Scope {
    const catalog = this.options.catalog()
    if (!input || !isId(input.userId) || input.userId === '0' || !catalog.steamPath ||
      !catalog.refreshedAt || catalog.refreshedAt !== input.refreshedAt ||
      (expectedRoot !== undefined && catalog.steamPath !== expectedRoot) ||
      !catalog.users.some(user => user.id === input.userId)) throw changed()
    return { root: catalog.steamPath, userId: input.userId, refreshedAt: input.refreshedAt }
  }

  private query(input: ScreenshotLibraryQuery) {
    const scope = this.scope(input)
    if (Object.keys(input).some(key => !['userId', 'refreshedAt', 'appId', 'page'].includes(key)) ||
      (input.appId !== undefined && !isGameId(input.appId)) ||
      (input.page !== undefined && (!Number.isSafeInteger(input.page) || input.page < 0 ||
        input.page > MAX_SCREENSHOT_ENTRIES / SCREENSHOT_LIBRARY_PAGE_SIZE))) throw unavailable()
    return { scope, appId: input.appId, page: input.page ?? 0 }
  }

  private ensureLatest(generation: number): void {
    if (generation !== this.generation) throw new DomainError('SCREENSHOT_BUSY', '截图库已切换，请等待新页面加载')
  }

  async openFolder(input: ScreenshotLibraryQuery): Promise<void> {
    const { scope, appId } = this.query(input)
    let folder: string
    try {
      const remote = await remoteDirectory(scope)
      folder = appId ? await safeDirectory(remote, [appId, 'screenshots'], false) : remote
    } catch (error) {
      if (missing(error)) throw new DomainError('SCREENSHOT_LIBRARY_EMPTY', '该用户或游戏还没有本地截图目录')
      throw unavailable()
    }
    this.scope(scope, scope.root)
    try {
      if (await this.options.openPath(folder)) throw unavailable()
    } catch { throw unavailable() }
  }

  async resolveSelection(input: ScreenshotLibrarySelection): Promise<string[]> {
    const page = this.displayed
    if (!page || !input || input.userId !== page.userId || input.refreshedAt !== page.refreshedAt ||
      Object.keys(input).some(key => !['userId', 'refreshedAt', 'ids'].includes(key)) ||
      !Array.isArray(input.ids) || !input.ids.length || input.ids.length > SCREENSHOT_LIBRARY_PAGE_SIZE ||
      new Set(input.ids).size !== input.ids.length) throw changed()
    this.scope(input, page.root)
    const shots = Array.from(input.ids, id => {
      const shot = page.shots.get(id)
      if (!shot) throw changed()
      return shot
    })
    const appId = shots[0]!.appId
    if (shots.some(shot => shot.appId !== appId)) throw changed()
    try {
      const directory = await safeDirectory(await remoteDirectory(page), [appId, 'screenshots'], false)
      const paths = await Promise.all(shots.map(async shot =>
        (await checkedFile(directory, shot.name, MAX_IMAGE_BYTES, shot.identity)).file))
      if (this.displayed !== page) throw changed()
      this.scope(page, page.root)
      return paths
    } catch { throw changed() }
  }

  // Share one decoder slot across page thumbnails and full previews.
  private schedule<T>(task: () => Promise<T>): Promise<T> {
    const result = this.pending.then(task)
    this.pending = result.then(() => {}, () => {})
    return result
  }

  async previewSelection(input: ScreenshotLibrarySelection): Promise<string> {
    if (!this.displayed || !Array.isArray(input?.ids) || input.ids.length !== 1) throw changed()
    if (this.previewing) throw new DomainError('SCREENSHOT_BUSY', '正在加载预览，请稍后重试')
    const selection = { ...input, ids: [...input.ids] }
    const generation = this.generation
    this.previewing = true
    try {
      return await this.schedule(async () => {
        this.ensureLatest(generation)
        const [source] = await this.resolveSelection(selection)
        const bytes = await regularFile(source!, MAX_IMAGE_BYTES).catch(() => { throw changed() })
        await this.resolveSelection(selection)
        this.ensureLatest(generation)
        const jpeg = await this.encodePreview(bytes)
        // The window, account or original may have changed while the worker was decoding.
        this.ensureLatest(generation)
        await this.resolveSelection(selection)
        this.ensureLatest(generation)
        return 'data:image/jpeg;base64,' + jpeg.toString('base64')
      })
    } finally { this.previewing = false }
  }

  private async encodePreview(bytes: Buffer): Promise<Buffer> {
    try {
      const original = headerDimensions(bytes)
      if (!original) throw unavailable()
      validateGeometry(original.width, original.height)
      const scale = Math.min(1, 1600 / original.width, 1000 / original.height)
      const width = Math.max(1, Math.round(original.width * scale))
      const height = Math.max(1, Math.round(original.height * scale))
      const { jpeg } = await this.options.imageAdapter.encode(bytes, {
        width, height, quality: 85, thumbnailWidth: 1, thumbnailHeight: 1
      })
      if (jpeg.length > MAX_PREVIEW_BYTES || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) throw unavailable()
      const size = headerDimensions(jpeg)
      if (size?.width !== width || size.height !== height) throw unavailable()
      return jpeg
    } catch { throw unavailable() }
  }

  async list(input: ScreenshotLibraryQuery): Promise<ScreenshotLibraryPage> {
    const { scope, appId, page } = this.query(input)
    this.invalidate()
    const generation = this.generation
    return this.schedule(() => this.readPage(scope, appId, page, generation))
  }

  private async readPage(scope: Scope, appId: string | undefined, requestedPage: number, generation: number): Promise<ScreenshotLibraryPage> {
    this.ensureLatest(generation)
    this.scope(scope, scope.root)
    let remote: string
    try { remote = await remoteDirectory(scope) } catch (error) {
      this.ensureLatest(generation)
      this.scope(scope, scope.root)
      if (missing(error)) return { items: [], games: [], total: 0, page: 0, truncated: false }
      throw unavailable()
    }
    const { shots, truncated } = await this.scan(remote, generation)
    this.ensureLatest(generation)
    const counts = new Map<string, number>()
    for (const shot of shots) counts.set(shot.appId, (counts.get(shot.appId) ?? 0) + 1)
    const games = Array.from(counts, ([appId, count]) => ({ appId, count }))
    const filtered = appId ? shots.filter(shot => shot.appId === appId) : shots
    filtered.sort((a, b) => b.mtime - a.mtime || a.appId.localeCompare(b.appId) || a.name.localeCompare(b.name))
    const total = filtered.length
    const page = Math.min(requestedPage, Math.max(0, Math.ceil(total / SCREENSHOT_LIBRARY_PAGE_SIZE) - 1))
    const start = page * SCREENSHOT_LIBRARY_PAGE_SIZE
    const items: ScreenshotLibraryPage['items'] = []
    const displayed: DisplayedPage = { ...scope, shots: new Map() }
    for (const shot of filtered.slice(start, start + SCREENSHOT_LIBRARY_PAGE_SIZE)) {
      this.ensureLatest(generation)
      const id = randomUUID()
      const previewUrl = await this.preview(remote, shot, generation)
      items.push({ id, appId: shot.appId, name: shot.name, takenAt: new Date(shot.mtime).toISOString(), previewUrl })
      displayed.shots.set(id, shot)
    }
    this.ensureLatest(generation)
    this.scope(scope, scope.root)
    this.displayed = displayed
    return { items, games, total, page, truncated }
  }

  private async scan(remote: string, generation: number) {
    const shots: Shot[] = []
    let entries = 0, files = 0, truncated = false
    try {
      for await (const game of await fs.opendir(remote)) {
        this.ensureLatest(generation)
        if (++entries > MAX_REMOTE_ENTRIES) { truncated = true; break }
        if (!game.isDirectory() || game.isSymbolicLink() || !isGameId(game.name)) continue
        try {
          const dir = await safeDirectory(remote, [game.name, 'screenshots'], false)
          const batch: Promise<Shot | null>[] = []
          const flush = async () => {
            for (const shot of await Promise.all(batch)) if (shot) shots.push(shot)
            batch.length = 0
          }
          for await (const entry of await fs.opendir(dir)) {
            this.ensureLatest(generation)
            if (++files > MAX_SCREENSHOT_ENTRIES) { truncated = true; break }
            if (!entry.isFile() || entry.isSymbolicLink() || !isImage(entry.name)) continue
            batch.push(statImage(path.join(dir, entry.name), MAX_IMAGE_BYTES)
              .then(stat => ({ appId: game.name, name: entry.name, ...stat }), () => null))
            if (batch.length === 8) await flush()
          }
          await flush()
          if (files > MAX_SCREENSHOT_ENTRIES) break
        } catch (error) {
          this.ensureLatest(generation)
          if (!missing(error)) truncated = true
        }
      }
    } catch {
      this.ensureLatest(generation)
      throw unavailable()
    }
    return { shots, truncated }
  }

  private async preview(remote: string, shot: Shot, generation: number): Promise<string | null> {
    for (const thumbnail of [true, false]) {
      this.ensureLatest(generation)
      try {
        const dir = await safeDirectory(remote, [shot.appId, 'screenshots'], false)
        const source = await checkedFile(dir, shot.name, MAX_IMAGE_BYTES, shot.identity)
        const limit = thumbnail ? MAX_THUMBNAIL_BYTES : MAX_IMAGE_BYTES
        const { file, identity } = thumbnail
          ? await checkedFile(await safeDirectory(dir, ['thumbnails'], false), shot.name, limit)
          : source
        const bytes = await regularFile(file, limit)
        if ((await statImage(file, limit)).identity !== identity) continue
        const geometry = headerDimensions(bytes)
        if (!geometry) continue
        validateGeometry(geometry.width, geometry.height)
        this.ensureLatest(generation)
        const { width, height, previewJpeg } = await this.options.imageAdapter.inspect(bytes)
        if (width === geometry.width && height === geometry.height && previewJpeg.length && previewJpeg.length <= 256 * 1024) {
          return 'data:image/jpeg;base64,' + previewJpeg.toString('base64')
        }
      } catch { /* Fall back to the original image or a placeholder for an unreadable screenshot. */ }
    }
    return null
  }
}
