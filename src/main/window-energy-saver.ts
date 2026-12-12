import type { BrowserWindow } from 'electron'

export const WINDOW_ENERGY_COMPACT_DELAY_MS = 30_000

export interface WindowEnergySaverOptions {
  window: BrowserWindow
  enabled(): boolean
  onChange(active: boolean): void
  onForeground?(): void
  compact(): void | Promise<void>
}

export interface WindowEnergySaver {
  refresh(): void
  wake(): void
  shutdown(): void
}

export function createWindowEnergySaver(options: WindowEnergySaverOptions): WindowEnergySaver {
  let closed = false
  let active = false
  let compacting = false
  let compactTimer: ReturnType<typeof setTimeout> | undefined
  let wakeTimer: ReturnType<typeof setTimeout> | undefined
  const window = options.window

  const foreground = (): boolean => !window.isDestroyed() && !window.isMinimized() &&
    window.isVisible() && (typeof window.isFocused !== 'function' || window.isFocused())
  const background = (): boolean => !window.isDestroyed() && options.enabled() && !foreground()

  function repaint(): void {
    try {
      if (foreground() && !window.webContents.isDestroyed()) window.webContents.invalidate()
    } catch { /* A tearing-down compositor must not block the state transition. */ }
  }

  const clearCompaction = (): void => {
    clearTimeout(compactTimer)
    compactTimer = undefined
  }

  const refresh = (): void => {
    if (closed) return
    if (window.isDestroyed()) { shutdown(); return }
    try {
      const next = background()
      if (next === active) return
      active = next
      clearCompaction()
      try { options.onChange(active) } catch { /* Observers cannot stop background work. */ }
      if (!active) { repaint(); return }
      compactTimer = setTimeout(() => {
        compactTimer = undefined
        if (closed || !active || compacting) return
        try { if (!background()) { refresh(); return } } catch { return }
        compacting = true
        void Promise.resolve().then(() => {
          if (closed || !active) return
          if (!background()) { refresh(); return }
          return options.compact()
        }).catch(() => {
          // Releasing optional graphics resources is best effort, never task cancellation.
        }).finally(() => { compacting = false })
      }, WINDOW_ENERGY_COMPACT_DELAY_MS)
      compactTimer.unref?.()
    } catch { /* A closing window must not make lifecycle callbacks throw. */ }
  }

  function leave(): void {
    clearTimeout(wakeTimer)
    wakeTimer = undefined
    refresh()
  }

  // On Windows, focus/restore may arrive before isVisible or isMinimized
  // changes. Re-read native flags after the event burst, never force a hidden
  // window into the foreground and never poll a minimized window indefinitely.
  function wake(): void {
    if (closed) return
    clearTimeout(wakeTimer)
    refresh()
    if (closed) return
    const check = (stage: number): void => {
      wakeTimer = undefined
      if (closed) return
      refresh()
      if (closed) return
      if (stage > 0) {
        try {
          if (foreground() && !active) {
            repaint()
            options.onForeground?.()
            return
          }
        } catch { /* Retry a transient native or IPC failure once. */ }
      }
      if (stage === 2) return
      wakeTimer = setTimeout(() => check(stage + 1), stage === 0 ? 500 : 1200)
      wakeTimer.unref?.()
    }
    wakeTimer = setTimeout(() => check(0), 100)
    wakeTimer.unref?.()
  }

  function shutdown(): void {
    if (closed) return
    closed = true
    clearCompaction()
    clearTimeout(wakeTimer)
    window.removeListener('minimize', leave)
    window.removeListener('hide', leave)
    window.removeListener('show', wake)
    window.removeListener('restore', wake)
    window.removeListener('blur', leave)
    window.removeListener('focus', wake)
    window.removeListener('closed', shutdown)
  }

  window.on('minimize', leave)
  window.on('hide', leave)
  window.on('show', wake)
  window.on('restore', wake)
  window.on('blur', leave)
  window.on('focus', wake)
  window.on('closed', shutdown)
  try {
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.setBackgroundThrottling(true)
  } catch { /* Window state tracking is independent of Chromium throttling. */ }
  refresh()
  return { refresh, wake, shutdown }
}
