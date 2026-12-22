import { describe, expect, it, vi } from 'vitest'
import { DomainError } from '../src/shared/domain'
import type { ScreenshotImportPhase, ScreenshotPrepareInput, ScreenshotPrepareResult } from '../src/shared/steam-screenshots'
import { ScreenshotImport, screenshotImportBlocksChannel } from '../src/main/screenshot-import'

const input: ScreenshotPrepareInput = { mode: 'local-account', steamPath: 'D:\\Steam', userId: '123', appId: '730', imageIds: ['image-1'], jpegQuality: 95, resizeLargeImages: true, restartSteam: true }
const currentInput: ScreenshotPrepareInput = { ...input, mode: 'current-account' }
const result = (): ScreenshotPrepareResult => ({ imported: 1, files: ['new.jpg'], backupPath: 'backup', vdfPath: 'screenshots.vdf' })
function fixture() {
  const phases: ScreenshotImportPhase[] = []
  const service = {
    preflight: vi.fn(async (_input: ScreenshotPrepareInput) => {}),
    prepare: vi.fn(async (_input: ScreenshotPrepareInput) => result())
  }
  const live = { ...result(), method: 'steam-api' as const, files: [], backupPath: null, vdfPath: '' }
  const liveImport = { prepare: vi.fn(async (_input: ScreenshotPrepareInput): Promise<ScreenshotPrepareResult | null> => live) }
  const assertLiveAllowed = vi.fn(() => {})
  const options = { service, liveImport, assertLiveAllowed, progress: (phase: ScreenshotImportPhase) => phases.push(phase) }
  const operation = new ScreenshotImport(options)
  return { operation, service, liveImport, live, phases, assertLiveAllowed, options }
}

describe('session and selected-folder screenshot imports', () => {
  it.each(['', '123', 'another-user', '../invalid'])('lets the Steam session own the live destination regardless of picker value %j', async userId => {
    const f = fixture()
    const request = { ...currentInput, userId, preferLive: false }
    expect(await f.operation.prepare(request)).toEqual(f.live)
    expect(f.liveImport.prepare).toHaveBeenCalledWith({ ...currentInput, userId: '', restartSteam: false, preferLive: true })
    expect(f.service.preflight).not.toHaveBeenCalled()
    expect(f.service.prepare).not.toHaveBeenCalled()
    expect(f.assertLiveAllowed).toHaveBeenCalledOnce()
    expect(request.userId).toEqual(userId)
    expect(f.phases).toEqual(['idle'])
  })

  it('maps missing mode from old renderers to the session without acting on a restart request', async () => {
    const f = fixture()
    const { mode, ...request } = input
    expect(mode).toBe('local-account')
    await f.operation.prepare(request)
    expect(f.liveImport.prepare).toHaveBeenCalledWith(expect.objectContaining({ mode: 'current-account', userId: '', restartSteam: false }))
    expect(f.service.prepare).not.toHaveBeenCalled()
  })

  it.each([false, true])('imports to the selected folder only, ignoring stale restart preferences (%s)', async restartSteam => {
    const f = fixture()
    const request = { ...input, restartSteam, caption: 'during play' }
    const normalized = { ...request, restartSteam: false, preferLive: false }
    expect(await f.operation.prepare(request)).toEqual({ ...result(), method: 'index',
      activation: 'after-steam-refresh', completedImageIds: input.imageIds })
    expect(f.service.preflight).toHaveBeenCalledWith(normalized)
    expect(f.service.prepare).toHaveBeenCalledWith(normalized)
    expect(f.assertLiveAllowed).not.toHaveBeenCalled()
    expect(f.liveImport.prepare).not.toHaveBeenCalled()
    expect(f.phases).toEqual(['importing', 'idle'])
  })

  it('pins the explicit folder and image selection before yielding to preflight', async () => {
    const f = fixture()
    const request = { ...input, imageIds: [...input.imageIds] }
    const work = f.operation.prepare(request)
    request.userId = '999'
    request.imageIds[0] = 'replacement'
    await work
    expect(f.service.prepare).toHaveBeenCalledWith(expect.objectContaining({ userId: '123', imageIds: ['image-1'] }))
  })

  it.each([null, { ...input, mode: '' }, { ...input, mode: 'not-a-mode' }])('rejects an invalid destination request %j', async request => {
    const f = fixture()
    await expect(f.operation.prepare(request as unknown as ScreenshotPrepareInput)).rejects.toMatchObject({ code: 'SCREENSHOT_INVALID_INPUT' })
    expect(f.service.prepare).not.toHaveBeenCalled()
    expect(f.liveImport.prepare).not.toHaveBeenCalled()
  })

  it('fails cleanly for unsupported captions and does not change modes', async () => {
    const f = fixture()
    await expect(f.operation.prepare({ ...currentInput, caption: 'caption' })).rejects.toMatchObject({ code: 'SCREENSHOT_MODE_ONE_CAPTION_UNSUPPORTED' })
    expect(f.liveImport.prepare).not.toHaveBeenCalled()
    expect(f.service.prepare).not.toHaveBeenCalled()
  })

  it('does not submit or silently switch to the local index when a competing toolbox task holds the client', async () => {
    const f = fixture()
    f.assertLiveAllowed.mockImplementationOnce(() => { throw new DomainError('SCREENSHOT_STEAM_WORK_BUSY', 'busy') })
    await expect(f.operation.prepare(currentInput)).rejects.toMatchObject({ code: 'SCREENSHOT_STEAM_WORK_BUSY' })
    expect(f.liveImport.prepare).not.toHaveBeenCalled()
    expect(f.service.prepare).not.toHaveBeenCalled()
    expect((await f.operation.prepare(input)).imported).toBe(1)
  })

  it('keeps the queue when the live API is unavailable', async () => {
    const f = fixture()
    f.liveImport.prepare.mockResolvedValueOnce(null)
    await expect(f.operation.prepare(currentInput)).rejects.toMatchObject({ code: 'SCREENSHOT_MODE_ONE_UNAVAILABLE' })
    expect(f.service.prepare).not.toHaveBeenCalled()
    expect(f.phases).toEqual(['idle'])
  })

  it('does not resubmit uncertain results to the index', async () => {
    const f = fixture()
    const uncertain: ScreenshotPrepareResult = { ...f.live, imported: 0, outcomes: [{ imageId: 'image-1', name: 'a', status: 'uncertain' }] }
    f.liveImport.prepare.mockResolvedValueOnce(uncertain)
    expect(await f.operation.prepare(currentInput)).toEqual(uncertain)
    expect(f.service.prepare).not.toHaveBeenCalled()
  })

  it.each(['SCREENSHOT_OTHER_GAME_RUNNING', 'SCREENSHOT_LIVE_SHUTDOWN_FAILED', 'SCREENSHOT_LIVE_UNCERTAIN'])('preserves %s without a second attempt', async code => {
    const f = fixture()
    f.liveImport.prepare.mockRejectedValueOnce(new DomainError(code, code))
    await expect(f.operation.prepare(currentInput)).rejects.toMatchObject({ code })
    expect(f.liveImport.prepare).toHaveBeenCalledOnce()
    expect(f.service.prepare).not.toHaveBeenCalled()
    expect(f.phases).toEqual(['idle'])
  })

  it('does not publish after a preflight failure and remains usable on retry', async () => {
    const f = fixture()
    f.service.preflight.mockRejectedValueOnce(new DomainError('SCREENSHOT_FILE_CHANGED', 'changed'))
    await expect(f.operation.prepare(input)).rejects.toMatchObject({ code: 'SCREENSHOT_FILE_CHANGED' })
    expect(f.service.prepare).not.toHaveBeenCalled()
    await f.operation.prepare(input)
    expect(f.service.prepare).toHaveBeenCalledOnce()
  })

  it('rejects overlapping requests until the first operation ends', async () => {
    const f = fixture()
    let resolve!: () => void
    f.service.preflight.mockImplementationOnce(() => new Promise<void>(done => { resolve = done }))
    const first = f.operation.prepare(input)
    await expect(f.operation.prepare(currentInput)).rejects.toMatchObject({ code: 'SCREENSHOT_BUSY' })
    expect(f.liveImport.prepare).not.toHaveBeenCalled()
    resolve()
    await first
    await f.operation.prepare(currentInput)
    expect(f.liveImport.prepare).toHaveBeenCalledOnce()
  })
})

describe('screenshot import conflict fence', () => {
  it.each(['screenshots:libraryQueue', 'screenshots:library', 'screenshots:prepare', 'screenshots:refresh', 'screenshots:chooseSteam', 'screenshots:chooseImages', 'screenshots:clearImages', 'screenshots:resolveGame', 'gameStatus:connectLocal', 'gameStatus:observe', 'gameStatus:patch', 'localAppSimulation:start', 'statusCopy:start', 'statusCopy:preview'])('blocks %s during the import', channel => {
    expect(screenshotImportBlocksChannel(channel)).toBe(true)
  })
  it.each(['screenshots:catalog', 'screenshots:images', 'snapshot:get', 'gameStatus:state', 'localAppSimulation:state', 'statusCopy:state', 'batch:pause', 'batch:resume'])('allows read-only UI and independent web task control %s', channel => {
    expect(screenshotImportBlocksChannel(channel)).toBe(false)
  })
})
