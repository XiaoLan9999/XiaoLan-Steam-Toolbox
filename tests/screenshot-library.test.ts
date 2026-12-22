import { afterEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { ScreenshotLibrary } from '../src/main/screenshot-library'
import { MAX_IMAGE_BYTES, SteamScreenshotService, type ScreenshotImageAdapter } from '../src/main/steam-screenshots'

const roots: string[] = []
const changed = { code: 'SCREENSHOT_LIBRARY_CHANGED' }
const unavailable = { code: 'SCREENSHOT_LIBRARY_UNAVAILABLE' }

function png(width: number, height = 8): Buffer {
  const bytes = Buffer.alloc(24)
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes)
  bytes.write('IHDR', 12)
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes
}

function jpeg(width: number, height: number): Buffer {
  const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 0, 0, 0, 1, 1, 0, 0xff, 0xd9])
  bytes.writeUInt16BE(height, 7)
  bytes.writeUInt16BE(width, 9)
  return bytes
}

async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'screenshot-library-')))
  roots.push(root)
  const remote = (user = '123') => path.join(root, 'userdata', user, '760', 'remote')
  const folder = (app = '570', user = '123') => path.join(remote(user), app, 'screenshots')
  await fs.mkdir(folder(), { recursive: true })
  await fs.mkdir(path.join(root, 'userdata', '456'), { recursive: true })
  const add = async (index: number, app = '570', user = '123') => {
    const dir = folder(app, user)
    await fs.mkdir(dir, { recursive: true })
    const file = path.join(dir, '图' + index + '.png')
    await fs.writeFile(file, png(index))
    await fs.utimes(file, 1_700_000_000 + index, 1_700_000_000 + index)
    return file
  }
  const inspect = vi.fn(async (bytes: Buffer) => ({
    width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), previewJpeg: Buffer.of(bytes.readUInt32BE(16))
  }))
  const encode = vi.fn<ScreenshotImageAdapter['encode']>(async (_bytes, options) =>
    ({ jpeg: jpeg(options.width, options.height), thumbnail: jpeg(1, 1) }))
  const imageAdapter = { inspect, encode }
  const service = new SteamScreenshotService({ imageAdapter, isSteamRunning: async () => false })
  const catalog = await service.refresh(root)
  const openPath = vi.fn(async (_folder: string) => '')
  const library = new ScreenshotLibrary({ catalog: () => catalog, imageAdapter, openPath })
  const query = { userId: '123', refreshedAt: catalog.refreshedAt }
  const other = { ...query, userId: '456' }
  return { root, remote, folder, add, inspect, encode, service, catalog, openPath, library, query, other }
}

afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true })
})

describe('local Steam screenshot library', () => {
  it('sorts real files by mtime, paginates and filters without leaking paths or losing game counts', async () => {
    const { root, library, add, query, other, inspect } = await fixture()
    for (let i = 10; i >= 1; i--) await add(i)
    await add(11, '440')
    await add(20, '570', other.userId)
    const first = await library.list(query)
    expect(first).toMatchObject({ page: 0, total: 11, truncated: false })
    expect(first.items.map(item => item.name)).toEqual([11, 10, 9, 8, 7, 6, 5, 4].map(i => '图' + i + '.png'))
    expect(first.items[0]?.takenAt).toBe(new Date(1_700_000_011_000).toISOString())
    expect(inspect).toHaveBeenCalledTimes(8)
    expect(JSON.stringify(first)).not.toContain(root.split(path.sep).at(-1))
    expect(first.games).toEqual(expect.arrayContaining([{ appId: '440', count: 1 }, { appId: '570', count: 10 }]))
    const second = await library.list({ ...query, appId: '570', page: 1 })
    expect(second).toMatchObject({ page: 1, total: 10, games: first.games })
    expect(second.items.map(item => item.name)).toEqual(['图2.png', '图1.png'])
    const oldIds = first.items.slice(1, 3).map(item => item.id)
    await expect(library.resolveSelection({ ...query, ids: oldIds })).rejects.toMatchObject(changed)
    expect((await library.list(other)).items.map(item => item.name)).toEqual(['图20.png'])
  })

  it('prefers thumbnails, falls back to originals and isolates unsupported or corrupt images', async () => {
    const { folder, add, inspect, library, query } = await fixture()
    const thumbs = path.join(folder(), 'thumbnails')
    await fs.mkdir(thumbs)
    const original = await add(1)
    await fs.writeFile(path.join(thumbs, path.basename(original)), png(77))
    await fs.writeFile(path.join(thumbs, path.basename(await add(2))), 'invalid')
    await fs.writeFile(path.join(folder(), 'broken.png'), 'invalid')
    await fs.writeFile(path.join(folder(), 'too-wide.png'), png(65_535))
    await fs.writeFile(path.join(folder(), 'ignored.txt'), png(1))
    const huge = await add(3)
    await fs.truncate(huge, MAX_IMAGE_BYTES + 1)
    const page = await library.list(query)
    expect(page.total).toBe(4)
    expect(page.items.filter(item => item.previewUrl === null)).toHaveLength(2)
    expect(inspect.mock.calls.map(([bytes]) => bytes.readUInt32BE(16))).toEqual([2, 77])
    const shot = page.items.find(item => item.name === path.basename(original))!
    expect(shot.previewUrl).toBe('data:image/jpeg;base64,TQ==')
    expect(await library.resolveSelection({ ...query, ids: [shot.id] })).toEqual([original])
  })

  it('resolves only opaque IDs for one user, one page and one game into the existing screenshot queue', async () => {
    const { add, library, service, query, other } = await fixture()
    const first = await add(1)
    const second = await add(2)
    await add(3, '440')
    const ids = (await library.list(query)).items.map(item => item.id)
    for (const invalid of [[], [first], [ids[1]!, ids[1]!], ids, ['../other']]) {
      await expect(library.resolveSelection({ ...query, ids: invalid })).rejects.toMatchObject(changed)
    }
    await expect(library.resolveSelection({ ...other, ids: ids.slice(1) })).rejects.toMatchObject(changed)
    const paths = await library.resolveSelection({ ...query, ids: ids.slice(1) })
    expect(paths).toEqual([second, first])
    expect((await service.addImages(paths)).map(item => item.name)).toEqual(['图2.png', '图1.png'])
    await fs.writeFile(first, png(20))
    await expect(library.resolveSelection({ ...query, ids: ids.slice(1) })).rejects.toMatchObject(changed)
  })

  it.each([
    [3840, 2160, 1600, 900], [1080, 1920, 563, 1000], [640, 480, 640, 480]
  ])('renders a bounded preview from the original %i × %i on demand', async (w, h, width, height) => {
    const { library, query, add, folder, inspect, encode } = await fixture()
    const file = await add(1)
    await fs.writeFile(file, png(w, h))
    await fs.mkdir(path.join(folder(), 'thumbnails'))
    await fs.writeFile(path.join(folder(), 'thumbnails', path.basename(file)), png(77))
    const ids = (await library.list(query)).items.map(item => item.id)
    expect(inspect).toHaveBeenCalledWith(png(77))
    expect(encode).not.toHaveBeenCalled()
    const url = await library.previewSelection({ ...query, ids })
    expect(url).toBe('data:image/jpeg;base64,' + jpeg(width, height).toString('base64'))
    expect(encode).toHaveBeenCalledWith(png(w, h), expect.objectContaining({ width, height, quality: 85 }))
  })

  it('previews exactly one current ID and rejects stale, forged or oversized results', async () => {
    const { library, query, other, add, encode } = await fixture()
    const file = await add(1)
    await add(2)
    const ids = (await library.list(query)).items.map(item => item.id)
    const single = { ...query, ids: [ids[1]!] }
    for (const input of [{ ...query, ids }, { ...query, ids: [] }, { ...query, ids: [file] }, { ...other, ids: single.ids }]) {
      await expect(library.previewSelection(input)).rejects.toMatchObject(changed)
    }
    expect(encode).not.toHaveBeenCalled()
    for (const invalid of [png(1), jpeg(42, 42), Buffer.concat([jpeg(1, 8), Buffer.alloc(3 * 1024 * 1024)])]) {
      encode.mockResolvedValueOnce({ jpeg: invalid, thumbnail: jpeg(1, 1) })
      await expect(library.previewSelection(single)).rejects.toMatchObject(unavailable)
    }
    encode.mockImplementationOnce(async () => {
      await fs.writeFile(file, png(20))
      return { jpeg: jpeg(1, 8), thumbnail: jpeg(1, 1) }
    })
    await expect(library.previewSelection(single)).rejects.toMatchObject(changed)
    await expect(library.previewSelection(single)).rejects.toMatchObject(changed)
    expect(encode).toHaveBeenCalledTimes(4)
  })

  it.each(['page', 'close'])('drops in-flight previews on %s and never starts a second decoder', async action => {
    const { library, query, add, encode, inspect } = await fixture()
    for (let i = 1; i <= 9; i++) await add(i)
    const selection = { ...query, ids: [(await library.list(query)).items[0]!.id] }
    let entered!: () => void, release!: () => void
    const inside = new Promise<void>(resolve => { entered = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    encode.mockImplementationOnce(async () => {
      entered()
      await gate
      return { jpeg: jpeg(9, 8), thumbnail: jpeg(1, 1) }
    })
    const pending = expect(library.previewSelection(selection)).rejects.toMatchObject({ code: 'SCREENSHOT_BUSY' })
    await inside
    await expect(library.previewSelection(selection)).rejects.toMatchObject({ code: 'SCREENSHOT_BUSY' })
    const next = action === 'page' ? library.list({ ...query, page: 1 }) : library.invalidate()
    expect(inspect).toHaveBeenCalledTimes(8)
    release()
    await pending
    if (next) expect((await next).page).toBe(1)
    expect(encode).toHaveBeenCalledTimes(1)
    await expect(library.previewSelection(selection)).rejects.toMatchObject(changed)
  })

  it('opens only an existing matching folder without creating missing directories or loading previews', async () => {
    const { library, query, other, openPath, folder, remote, inspect } = await fixture()
    await library.openFolder(query)
    await library.openFolder({ ...query, appId: '570' })
    expect(openPath.mock.calls).toEqual([[remote()], [folder()]])
    await expect(library.list(other)).resolves.toMatchObject({ items: [], total: 0, games: [] })
    await expect(library.openFolder(other)).rejects.toMatchObject({ code: 'SCREENSHOT_LIBRARY_EMPTY' })
    await expect(fs.stat(remote(other.userId))).rejects.toMatchObject({ code: 'ENOENT' })
    for (const appId of ['../570', '0', '1/../../1', '154:909', '18446744073709551616']) {
      await expect(library.openFolder({ ...query, appId })).rejects.toMatchObject(unavailable)
    }
    for (const userId of ['0', '../123', '1234']) {
      await expect(library.openFolder({ ...query, userId })).rejects.toMatchObject(changed)
    }
    const injected = { ...query, path: folder() }
    await expect(library.openFolder(injected)).rejects.toMatchObject(unavailable)
    for (const page of [-1, 2.5, Number.MAX_SAFE_INTEGER, NaN]) {
      await expect(library.list({ ...query, page })).rejects.toMatchObject(unavailable)
    }
    expect(openPath).toHaveBeenCalledTimes(2)
    expect(inspect).not.toHaveBeenCalled()
    openPath.mockResolvedValueOnce('sensitive OS error')
    await expect(library.openFolder(query)).rejects.toMatchObject(unavailable)
  })

  it('never reads previews from redirected thumbnail folders or a redirected remote root', async () => {
    const { root, library, query, add, remote, folder, openPath, inspect } = await fixture()
    const file = await add(1)
    const outside = path.join(root, 'redirect')
    await fs.mkdir(outside)
    await fs.writeFile(path.join(outside, path.basename(file)), png(99))
    const link = process.platform === 'win32' ? 'junction' : 'dir'
    await fs.symlink(outside, path.join(folder(), 'thumbnails'), link)
    expect((await library.list(query)).total).toBe(1)
    expect(inspect.mock.calls.map(([bytes]) => bytes.readUInt32BE(16))).toEqual([1])
    const moved = path.join(root, 'moved')
    await fs.rename(remote(), moved)
    await fs.symlink(moved, remote(), link)
    await expect(library.list(query)).rejects.toMatchObject(unavailable)
    await expect(library.openFolder(query)).rejects.toMatchObject(unavailable)
    expect(openPath).not.toHaveBeenCalled()
    expect(inspect).toHaveBeenCalledTimes(1)
  })

  it('rejects redirected folders, hard links and paths replaced after listing', async () => {
    const { root, library, query, add, folder, openPath, inspect } = await fixture()
    const file = await add(1)
    const aliased = await add(2)
    await fs.link(aliased, path.join(root, 'elsewhere.png'))
    const page = await library.list(query)
    expect(page.total).toBe(1)
    expect(inspect).toHaveBeenCalledTimes(1)
    const ids = page.items.map(item => item.id)
    await fs.link(file, path.join(root, 'link.png'))
    await expect(library.resolveSelection({ ...query, ids })).rejects.toMatchObject(changed)
    await fs.unlink(path.join(root, 'link.png'))
    const fresh = await library.list(query)
    const outside = path.join(root, 'elsewhere')
    await fs.rename(folder(), outside)
    await fs.symlink(outside, folder(), process.platform === 'win32' ? 'junction' : 'dir')
    await expect(library.resolveSelection({ ...query, ids: fresh.items.map(item => item.id) })).rejects.toMatchObject(changed)
    await expect(library.openFolder({ ...query, appId: '570' })).rejects.toMatchObject(unavailable)
    expect((await library.list(query)).items).toEqual([])
    expect(openPath).not.toHaveBeenCalled()
  })

  it('rechecks the catalog generation and root on selection and opening', async () => {
    const { catalog, query, library, add, root, openPath } = await fixture()
    await add(1)
    const ids = (await library.list(query)).items.map(item => item.id)
    catalog.steamPath = path.join(root, 'different')
    await expect(library.resolveSelection({ ...query, ids })).rejects.toMatchObject(changed)
    catalog.steamPath = root
    catalog.refreshedAt = 'new catalog'
    await expect(library.openFolder(query)).rejects.toMatchObject(changed)
    await expect(library.resolveSelection({ ...query, ids })).rejects.toMatchObject(changed)
    await expect(library.list(query)).rejects.toMatchObject(changed)
    expect(openPath).not.toHaveBeenCalled()
  })

  it('cancels stale decoding when switching users and drops selections on window close', async () => {
    const { query, other, library, add, inspect } = await fixture()
    await add(1)
    await add(2)
    const file = await add(3, '570', other.userId)
    let entered!: () => void, release!: () => void
    const inside = new Promise<void>(resolve => { entered = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    inspect.mockImplementationOnce(async () => {
      entered()
      await gate
      return { width: 2, height: 8, previewJpeg: Buffer.of(2) }
    })
    const stale = expect(library.list(query)).rejects.toMatchObject({ code: 'SCREENSHOT_BUSY' })
    await inside
    const newer = library.list(other)
    release()
    await stale
    const ids = (await newer).items.map(item => item.id)
    expect(inspect).toHaveBeenCalledTimes(2)
    expect(await library.resolveSelection({ ...other, ids })).toEqual([file])
    library.invalidate()
    await expect(library.resolveSelection({ ...other, ids })).rejects.toMatchObject(changed)
  })

  it('rejects a page when the account disappears during preview generation', async () => {
    const { query, library, catalog, add, inspect } = await fixture()
    await add(1)
    inspect.mockImplementationOnce(async () => {
      catalog.users = []
      return { width: 1, height: 8, previewJpeg: Buffer.of(1) }
    })
    await expect(library.list(query)).rejects.toMatchObject(changed)
  })
})
