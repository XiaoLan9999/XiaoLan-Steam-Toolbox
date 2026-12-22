import { afterEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { SteamScreenshotService, type ScreenshotImageAdapter } from '../src/main/steam-screenshots'
import type { ScreenshotPrepareInput } from '../src/shared/steam-screenshots'
import { parseScreenshotVdf, vdfPath, vdfChild } from '../src/main/steam-screenshot-vdf'

// Inject a concurrent Steam write at exact publication boundaries instead of relying on timers.
vi.mock('node:fs/promises', async importOriginal => {
  const real = await importOriginal<typeof import('node:fs/promises')>()
  return { ...real, copyFile: vi.fn(real.copyFile), link: vi.fn(real.link) }
})

const USER = '39734273'
const ORIGINAL = '// preserve bytes\r\n"screenshots" { "730" { "0" { "filename" "730/screenshots/existing.jpg" "future" "keep" } } }\r\n'
const roots: string[] = []
const digest = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')
function png(): Buffer {
  const data = Buffer.alloc(32)
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(data)
  data.write('IHDR', 12); data.writeUInt32BE(640, 16); data.writeUInt32BE(480, 20)
  return data
}
function jpeg(width: number, height: number): Buffer {
  const data = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 0, 0, 0, 1, 1, 0, 0xff, 0xd9])
  data.writeUInt16BE(height, 7); data.writeUInt16BE(width, 9); return data
}
async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'screenshot-local-fixture-')))
  roots.push(root)
  const steamPath = path.join(root, 'Steam')
  const base = path.join(steamPath, 'userdata', USER, '760')
  const screenshots = path.join(base, 'remote', '730', 'screenshots')
  await fs.mkdir(path.join(screenshots, 'thumbnails'), { recursive: true })
  const index = path.join(base, 'screenshots.vdf')
  await fs.writeFile(index, ORIGINAL)
  await fs.writeFile(path.join(screenshots, 'existing.jpg'), 'existing-image-bytes')
  const source = path.join(root, 'source.png')
  await fs.writeFile(source, png())
  const adapter: ScreenshotImageAdapter = {
    inspect: async () => ({ width: 640, height: 480, previewJpeg: jpeg(160, 120) }),
    encode: vi.fn(async (_bytes, options) => ({ jpeg: jpeg(options.width, options.height), thumbnail: jpeg(options.thumbnailWidth, options.thumbnailHeight) }))
  }
  const running = vi.fn(async () => true)
  const service = new SteamScreenshotService({ imageAdapter: adapter, isSteamRunning: running })
  await service.refresh(steamPath)
  const images = await service.addImages([source])
  const input: ScreenshotPrepareInput = { mode: 'local-account', steamPath, userId: USER, appId: '730', imageIds: images.map(image => image.id), jpegQuality: 95, resizeLargeImages: true, caption: 'Fixture local import', restartSteam: false }
  return { root, steamPath, base, screenshots, index, source, adapter, running, service, input }
}

afterEach(async () => {
  vi.mocked(fs.copyFile).mockReset()
  vi.mocked(fs.link).mockReset()
  const temporaryRoot = await fs.realpath(os.tmpdir())
  for (const root of roots.splice(0)) {
    if (path.dirname(root) !== temporaryRoot || !path.basename(root).startsWith('screenshot-local-fixture-')) throw new Error('Unsafe fixture cleanup target')
    await fs.rm(root, { recursive: true, force: true })
  }
})

describe('local screenshot import during Steam and game activity', () => {
  it('imports into the selected local folder without a login, process or session check', async () => {
    const f = await fixture()
    f.running.mockClear().mockRejectedValue(new Error('must not probe Steam'))
    const sourceBefore = await fs.readFile(f.source)
    const result = await f.service.prepare(f.input)
    expect(result.imported).toBe(1)
    expect(result.steamRestart).toBeUndefined()
    expect(f.running).not.toHaveBeenCalled()
    expect(await fs.readFile(f.source)).toEqual(sourceBefore)
    expect(await fs.readFile(path.join(f.screenshots, 'existing.jpg'), 'utf8')).toBe('existing-image-bytes')
    expect(await fs.readFile(path.join(result.backupPath, 'screenshots.vdf'), 'utf8')).toBe(ORIGINAL)
    expect(f.service.getImages()).toEqual([])
    const entries = vdfPath(parseScreenshotVdf(await fs.readFile(f.index, 'utf8')), 'screenshots', '730')!.children!
    expect(entries).toHaveLength(2)
    expect(vdfChild(entries[0]!.children, 'future')?.value).toBe('keep')
    expect(vdfChild(entries[1]!.children, 'caption')?.value).toBe('Fixture local import')
    expect(result.files).toHaveLength(1)
  })

  it('writes only to the selected local folder even when another account is marked most recent', async () => {
    const f = await fixture()
    const other = path.join(f.steamPath, 'userdata', '39734274', '760')
    await fs.mkdir(other, { recursive: true })
    await fs.writeFile(path.join(other, 'screenshots.vdf'), ORIGINAL)
    await fs.mkdir(path.join(f.steamPath, 'config'))
    await fs.writeFile(path.join(f.steamPath, 'config', 'loginusers.vdf'),
      '"users" { "76561198000000002" { "MostRecent" "1" "PersonaName" "Other" } }')
    expect((await f.service.refresh()).users[0]?.id).toBe('39734274')
    await f.service.prepare(f.input)
    expect(await fs.readFile(path.join(other, 'screenshots.vdf'), 'utf8')).toBe(ORIGINAL)
    expect(await fs.readdir(other)).toEqual(['screenshots.vdf'])
    expect(await fs.readFile(f.index, 'utf8')).toContain('Fixture local import')
  })

  it.each(['', '0', '../123', '4294967296', '42'])('rejects an invalid or absent local folder %j', async userId => {
    const f = await fixture()
    await expect(f.service.prepare({ ...f.input, userId })).rejects.toThrow()
    expect(f.adapter.encode).not.toHaveBeenCalled()
    expect(await fs.readFile(f.index, 'utf8')).toBe(ORIGINAL)
  })

  it.each(['automatic', null, false])('rejects an invalid mode at the service boundary %j', async mode => {
    const f = await fixture()
    const input = { ...f.input, mode } as unknown as ScreenshotPrepareInput
    await expect(f.service.preflight(input)).rejects.toMatchObject({ code: 'SCREENSHOT_INVALID_MODE' })
    await expect(f.service.prepare(input)).rejects.toMatchObject({ code: 'SCREENSHOT_INVALID_MODE' })
    expect(await fs.readFile(f.index, 'utf8')).toBe(ORIGINAL)
  })

  it('does not use client-bound images as a reason to write a local index or send local-only images to the client', async () => {
    const f = await fixture()
    await expect(f.service.prepare({ ...f.input, mode: 'current-account' })).rejects.toMatchObject({ code: 'SCREENSHOT_INVALID_MODE' })
    await expect(f.service.stageForLive(f.input, f.root)).rejects.toMatchObject({ code: 'SCREENSHOT_INVALID_MODE' })
    expect(f.adapter.encode).not.toHaveBeenCalled()
    expect(await fs.readFile(f.index, 'utf8')).toBe(ORIGINAL)
  })

  it('preserves the original files and queue on conversion failure', async () => {
    const f = await fixture()
    vi.mocked(f.adapter.encode).mockRejectedValue(new Error('synthetic encode failure'))
    await expect(f.service.prepare(f.input)).rejects.toThrow('synthetic encode failure')
    expect(await fs.readFile(f.index, 'utf8')).toBe(ORIGINAL)
    expect(f.service.getImages()).toHaveLength(1)
    expect(await fs.readFile(f.source)).toEqual(png())
  })

  it('retains the confirmed target across asynchronous conversion', async () => {
    const f = await fixture()
    vi.mocked(f.adapter.encode).mockImplementationOnce(async (_bytes, options) => {
      f.input.userId = '42'
      f.input.appId = '570'
      f.input.imageIds.length = 0
      return { jpeg: jpeg(options.width, options.height), thumbnail: jpeg(options.thumbnailWidth, options.thumbnailHeight) }
    })
    const result = await f.service.prepare(f.input)
    expect(result.vdfPath).toBe(f.index)
    expect(result.files[0]).toContain(f.screenshots)
    expect(f.service.getImages()).toHaveLength(0)
  })

  it('supports a 64-bit GameID with the client running', async () => {
    const f = await fixture(), id = '13456789012345678901'
    const result = await f.service.prepare({ ...f.input, appId: id })
    expect(result.imported).toBe(1)
    expect(vdfPath(parseScreenshotVdf(await fs.readFile(f.index, 'utf8')), 'screenshots', id, '0', 'gameid')?.value).toBe(id)
  })

  it.each(['replace', 'append', 'remove', 'corrupt-stage'])('rolls back only our own images if Steam changes the index during publication (%s)', async action => {
    const f = await fixture()
    const real = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    const otherImage = path.join(f.screenshots, 'game.jpg')
    vi.mocked(fs.copyFile).mockImplementationOnce(async (src, dest, flags) => {
      await real.copyFile(src, dest, flags)
      await fs.writeFile(otherImage, 'game-image')
      if (action === 'append') await fs.appendFile(f.index, '// new game entry')
      if (action === 'replace') {
        const changed = path.join(f.base, 'changed.vdf')
        await fs.writeFile(changed, ORIGINAL)
        await fs.rename(changed, f.index)
      }
      if (action === 'remove') await fs.unlink(f.index)
      if (action === 'corrupt-stage') await fs.writeFile(path.join(path.dirname(String(src)), 'screenshots.vdf'), 'invalid')
    })
    await expect(f.service.prepare(f.input)).rejects.toMatchObject({ code: 'SCREENSHOT_METADATA_CHANGED' })
    if (action === 'remove') await expect(fs.stat(f.index)).rejects.toMatchObject({ code: 'ENOENT' })
    else expect(await fs.readFile(f.index, 'utf8')).toBe(ORIGINAL + (action === 'append' ? '// new game entry' : ''))
    expect((await fs.readdir(f.screenshots)).sort()).toEqual(['existing.jpg', 'game.jpg', 'thumbnails'])
    expect(await fs.readdir(path.join(f.screenshots, 'thumbnails'))).toEqual([])
    expect(await fs.readFile(otherImage, 'utf8')).toBe('game-image')
    expect(f.service.getImages()).toHaveLength(1)
    expect((await fs.readdir(f.base)).sort()).toEqual(action === 'remove'
      ? ['.xiaolan-screenshot-backups', 'remote'] : ['.xiaolan-screenshot-backups', 'remote', 'screenshots.vdf'])
  })

  it('never replaces a new index created between the final check and the first publication', async () => {
    const f = await fixture()
    await fs.unlink(f.index)
    const real = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    vi.mocked(fs.link).mockImplementationOnce(async (source, target) => {
      await fs.writeFile(f.index, 'concurrent first screenshot')
      await real.link(source, target)
    })
    await expect(f.service.prepare(f.input)).rejects.toMatchObject({ code: 'SCREENSHOT_METADATA_CHANGED' })
    expect(await fs.readFile(f.index, 'utf8')).toBe('concurrent first screenshot')
    expect((await fs.readdir(f.screenshots)).sort()).toEqual(['existing.jpg', 'thumbnails'])
    expect(f.service.getImages()).toHaveLength(1)
  })

  it('keeps duplicate protection for older pending live imports', async () => {
    const f = await fixture()
    const ledgerRoot = path.join(f.root, 'ledger'), id = randomUUID(), transaction = path.join(ledgerRoot, id)
    await fs.mkdir(transaction, { recursive: true })
    await fs.writeFile(path.join(transaction, 'ledger.json'), JSON.stringify({ version: 1, id, createdAt: new Date().toISOString(), userId: USER, appId: '730',
      images: [{ imageId: f.input.imageIds[0], name: 'source.png', sourceSha256: digest(png()), sha256: digest(jpeg(640, 480)), filename: '0.jpg', width: 640, height: 480, status: 'submitting' }] }))
    f.service.setLiveLedgerDirectory(ledgerRoot)
    await expect(f.service.prepare(f.input)).rejects.toMatchObject({ code: 'SCREENSHOT_LIVE_UNCERTAIN' })
    expect(f.service.getImages()[0]?.importStatus).toBe('uncertain')
    expect(await fs.readFile(f.index, 'utf8')).toBe(ORIGINAL)
  })
})

describe('live screenshots without a local identity', () => {
  it('accepts an installation without any userdata directory or process hint', async () => {
    const f = await fixture()
    const clean = path.join(f.root, 'emptySteam')
    await fs.mkdir(clean)
    await fs.writeFile(path.join(clean, 'steam.exe'), 'fixture only')
    f.running.mockRejectedValue(new Error('unknown client'))
    const catalog = await f.service.refresh(clean)
    expect(catalog.users).toEqual([])
    expect(catalog.steamPath).toBe(clean)
    const input: ScreenshotPrepareInput = { ...f.input, steamPath: clean, mode: 'current-account', userId: '', caption: '' }
    await f.service.preflight(input)
    const staged = await f.service.stageForLive(input, f.root)
    expect(staged).toHaveLength(1)
    expect(await fs.readdir(clean)).toEqual(['steam.exe'])
  })

  it.each(['', '42', 'unrelated'])('does not need a local account or parse the screenshot VDF for current-client import %j', async userId => {
    const f = await fixture()
    await fs.writeFile(f.index, 'damaged local index')
    const input: ScreenshotPrepareInput = { ...f.input, mode: 'current-account', userId, caption: '' }
    await f.service.preflight(input)
    const staged = await f.service.stageForLive(input, f.root)
    expect(staged).toHaveLength(1)
    expect(await fs.readFile(f.index, 'utf8')).toBe('damaged local index')
    expect(await fs.readdir(f.base)).toHaveLength(2)
  })

  it('still validates root, game, queue and source bytes before live import', async () => {
    const f = await fixture()
    const input: ScreenshotPrepareInput = { ...f.input, mode: 'current-account', userId: '', caption: '' }
    for (const invalid of [{ steamPath: f.root }, { appId: '../123' }, { imageIds: [] }]) {
      await expect(f.service.preflight({ ...input, ...invalid })).rejects.toThrow()
      await expect(f.service.stageForLive({ ...input, ...invalid }, f.root)).rejects.toThrow()
    }
    await fs.writeFile(f.source, 'changed source')
    await expect(f.service.preflight(input)).rejects.toMatchObject({ code: 'SCREENSHOT_FILE_CHANGED' })
    await expect(f.service.stageForLive(input, f.root)).rejects.toMatchObject({ code: 'SCREENSHOT_FILE_CHANGED' })
    expect(f.adapter.encode).not.toHaveBeenCalled()
  })
})
