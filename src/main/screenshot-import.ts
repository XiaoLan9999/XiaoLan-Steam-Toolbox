import { DomainError } from '../shared/domain'
import type { ScreenshotImportPhase, ScreenshotPrepareInput, ScreenshotPrepareResult } from '../shared/steam-screenshots'

export function screenshotImportBlocksChannel(channel: string): boolean {
  if (channel.startsWith('screenshots:')) return !['screenshots:catalog', 'screenshots:images'].includes(channel)
  return ['gameStatus:', 'localAppSimulation:', 'statusCopy:', 'personaLock:'].some(prefix => channel.startsWith(prefix)) && !channel.endsWith(':state')
}

export class ScreenshotImport {
  private busy = false

  constructor(private readonly options: {
    service: { preflight(input: ScreenshotPrepareInput): Promise<void>; prepare(input: ScreenshotPrepareInput): Promise<ScreenshotPrepareResult> }
    liveImport?: { prepare(input: ScreenshotPrepareInput): Promise<ScreenshotPrepareResult | null> }
    assertLiveAllowed(): void
    progress(phase: ScreenshotImportPhase): void
  }) {}

  async prepare(input: ScreenshotPrepareInput): Promise<ScreenshotPrepareResult> {
    if (this.busy) throw new DomainError('SCREENSHOT_BUSY', '截图工具正忙，请稍后重试')
    const mode = input?.mode ?? 'current-account'
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        mode !== 'current-account' && mode !== 'local-account') {
      throw new DomainError('SCREENSHOT_INVALID_INPUT', '请选择有效的截图导入模式')
    }
    this.busy = true
    try {
      // Old renderer requests can carry a cached account and restart preference. Neither
      // chooses the live session or grants the importer control of the Steam process.
      const request = { ...input, mode, userId: mode === 'current-account' ? '' : input.userId,
        restartSteam: false, preferLive: mode === 'current-account',
        imageIds: Array.isArray(input.imageIds) ? [...input.imageIds] : input.imageIds }
      if (mode === 'current-account') {
        if (request.caption != null && (typeof request.caption !== 'string' || request.caption.trim())) {
          throw new DomainError('SCREENSHOT_MODE_ONE_CAPTION_UNSUPPORTED', '模式一暂不支持截图说明，请清空说明或选择模式二')
        }
        this.options.assertLiveAllowed()
        // The API importer performs its own queue and source preflight. Do not inspect
        // another user's screenshots.vdf or require a separate identity helper here.
        const live = await this.options.liveImport?.prepare(request)
        if (!live) throw new DomainError('SCREENSHOT_MODE_ONE_UNAVAILABLE', 'Steam 截图接口暂不可用，请确认客户端已登录，或选择模式二导入本地')
        return live
      }
      this.options.progress('importing')
      await this.options.service.preflight(request)
      const local = await this.options.service.prepare(request)
      return { ...local, method: 'index', activation: 'after-steam-refresh', completedImageIds: request.imageIds }
    } finally {
      this.busy = false
      this.options.progress('idle')
    }
  }
}
