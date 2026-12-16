import type { WindowUiState } from '../../shared/window-ui'

let active = false
const subscribers = new Set<(active: boolean) => void>()

export const isEnergySavingActive = (): boolean => active

export function subscribeEnergySaving(listener: (active: boolean) => void): () => void {
  subscribers.add(listener)
  return () => { subscribers.delete(listener) }
}

function publish(value: boolean): void {
  if (active === value) return
  active = value
  for (const listener of [...subscribers]) {
    try { listener(value) } catch { /* A visual observer cannot affect background tasks. */ }
  }
}

export interface RendererEnergySaver {
  update(enabled: boolean, background: boolean): void
  dispose(): void
}

export function createRendererEnergySaver(options: {
  document?: Document
  onChange?(active: boolean): void
  readWindowState?(): Promise<WindowUiState | undefined>
  onForeground?(enabled: boolean): void
} = {}): RendererEnergySaver {
  const page = options.document ?? (typeof document === 'undefined' ? undefined : document)
  let enabled = true
  let background = false
  let stopped = false
  let saving = false
  let pendingWake: { started: number } | undefined
  let observer: MutationObserver | undefined
  const animations = new Set<Animation>()
  const media = new Map<HTMLMediaElement, { source: string; stream: HTMLMediaElement['srcObject'] }>()
  const source = (element: HTMLMediaElement): string => JSON.stringify([element.getAttribute('src'),
    [...element.querySelectorAll('source')].map(child => [child.getAttribute('src'), child.getAttribute('type'), child.getAttribute('media')])])

  const pauseMedia = (element: HTMLMediaElement): void => {
    try {
      if (element.paused || element.ended) return
      if (!media.has(element)) media.set(element, { source: source(element), stream: element.srcObject })
      element.pause()
    } catch { media.delete(element) }
  }
  const scan = (): void => {
    if (!page || !saving || stopped) return
    for (const element of media.keys()) if (!element.isConnected) media.delete(element)
    for (const element of page.querySelectorAll<HTMLMediaElement>('video,audio')) pauseMedia(element)
    let current: Animation[]
    try { current = page.getAnimations?.() ?? [] } catch { return }
    for (const animation of current) {
      try {
        if (animation.playState !== 'running') continue
        animation.pause()
        animations.add(animation)
      } catch { /* Detached effects may already be cancelled. */ }
    }
    for (const animation of animations) {
      try {
        const target = (animation.effect as KeyframeEffect | null)?.target
        if (animation.playState === 'idle' || target && !target.isConnected) animations.delete(animation)
      } catch { animations.delete(animation) }
    }
  }
  const onPlay = (event: Event): void => {
    const target = event.target
    if (saving && target && 'tagName' in target && ['VIDEO', 'AUDIO'].includes(String(target.tagName))) {
      pauseMedia(target as HTMLMediaElement)
    }
  }
  const apply = (): void => {
    if (!page || stopped) return
    const next = enabled && (background || page.visibilityState === 'hidden')
    // This attribute is owned by the saver. A remount must not restore a stale active marker.
    if (!next && page.documentElement.getAttribute('data-energy-saving') === 'active') {
      page.documentElement.removeAttribute('data-energy-saving')
    }
    if (next === saving) return
    saving = next
    if (saving) {
      scan()
      page.documentElement.setAttribute('data-energy-saving', 'active')
      page.addEventListener('play', onPlay, true)
      const Observer = page.defaultView?.MutationObserver
      if (Observer) {
        observer = new Observer(scan)
        observer.observe(page.documentElement, { childList: true, subtree: true, attributes: true,
          attributeFilter: ['class', 'style', 'src', 'autoplay'] })
      }
    } else {
      observer?.disconnect()
      observer = undefined
      page.removeEventListener('play', onPlay, true)
      for (const animation of animations) {
        try {
          const target = (animation.effect as KeyframeEffect | null)?.target
          if (animation.playState !== 'paused' || target && !target.isConnected) continue
          animation.play()
        } catch { /* A changed or removed effect is not restarted. */ }
      }
      animations.clear()
      const paused = [...media]
      media.clear()
      for (const [element, previous] of paused) {
        try {
          if (!element.isConnected || !element.paused || element.ended || source(element) !== previous.source || element.srcObject !== previous.stream) continue
          void element.play()?.catch(() => undefined)
        } catch { /* Autoplay restrictions must not cause a retry loop. */ }
      }
    }
    publish(saving)
    try { options.onChange?.(saving) } catch { /* The media lifecycle must remain reversible. */ }
  }
  // A restore can lose its foreground IPC. Probe only while stuck in saving
  // mode, never bypass native focus or start a full snapshot read on input.
  const cancelWake = (): void => { pendingWake = undefined }
  const wake = (): void => {
    apply()
    if (page?.visibilityState !== 'visible') { cancelWake(); return }
    if (stopped || !saving || !options.readWindowState) return
    const request = { started: performance.now() }
    // A lost IPC reply must not block a later interaction indefinitely.
    if (pendingWake && request.started - pendingWake.started < 1000) return
    pendingWake = request
    void options.readWindowState().then(state => {
      if (pendingWake !== request || stopped || !saving || page.visibilityState !== 'visible') return
      if (state?.focused && state.energySavingActive === false) options.onForeground?.(state.energySavingEnabled ?? enabled)
    }).catch(() => { /* A later interaction can retry a failed probe. */ })
      .finally(() => { if (pendingWake === request) cancelWake() })
  }
  const interact = (): void => { if (saving) wake() }
  const view = page?.defaultView
  page?.addEventListener('visibilitychange', wake)
  page?.addEventListener('pointerdown', interact, true)
  page?.addEventListener('keydown', interact, true)
  view?.addEventListener('focus', wake)
  view?.addEventListener('pageshow', wake)
  view?.addEventListener('blur', cancelWake)
  apply()
  return {
    update(nextEnabled, nextBackground): void {
      if (stopped) return
      cancelWake()
      enabled = nextEnabled
      background = nextBackground
      apply()
    },
    dispose(): void {
      if (stopped) return
      cancelWake()
      enabled = false
      apply()
      stopped = true
      observer?.disconnect()
      page?.removeEventListener('visibilitychange', wake)
      page?.removeEventListener('pointerdown', interact, true)
      page?.removeEventListener('keydown', interact, true)
      view?.removeEventListener('focus', wake)
      view?.removeEventListener('pageshow', wake)
      view?.removeEventListener('blur', cancelWake)
    }
  }
}
