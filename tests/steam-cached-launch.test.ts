import { EventEmitter } from 'node:events'
import { spawn } from 'node:child_process'
import { win32 } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { launchSteamAccountChooser, launchSteamCachedAccount, requestSteamClientExit } from '../src/main/steam-cached-accounts-runtime'

// No native child is ever created, even when this suite runs on Windows.
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(), spawn: vi.fn()
}))

const executable = win32.join('D:\\Synthetic Steam', 'steam.exe')
const launch = vi.mocked(spawn)
function fakeChild(success = true) {
  const child = Object.assign(new EventEmitter(), { unref: vi.fn() })
  launch.mockImplementationOnce(() => {
    queueMicrotask(() => success ? child.emit('spawn') : child.emit('error', new Error('fixture')))
    return child as unknown as ReturnType<typeof spawn>
  })
  return child
}

afterEach(() => { launch.mockReset() })

describe.skipIf(process.platform !== 'win32')('Steam launch intent', () => {
  it('asks Steam itself to shut down, without running a shell or passing an account', async () => {
    const request = fakeChild()
    await requestSteamClientExit(executable)
    expect(launch).toHaveBeenCalledExactlyOnceWith(executable, ['-shutdown'], {
      cwd: win32.dirname(executable), shell: false, detached: true, stdio: 'ignore', windowsHide: true
    })
    expect(request.unref).toHaveBeenCalledOnce()
  })
  it('requests the visible chooser without an account argument and keeps cached switches silent', async () => {
    const chooser = fakeChild(), cached = fakeChild()
    await launchSteamAccountChooser(executable)
    await launchSteamCachedAccount(executable, 'fixture_account')
    const options = { cwd: win32.dirname(executable), shell: false, detached: true, stdio: 'ignore' }
    expect(launch).toHaveBeenNthCalledWith(1, executable, ['-userchooser'], { ...options, windowsHide: false })
    expect(launch).toHaveBeenNthCalledWith(2, executable, ['-silent'], { ...options, windowsHide: true })
    expect(chooser.unref).toHaveBeenCalledOnce()
    expect(cached.unref).toHaveBeenCalledOnce()
  })
  it('does not fall back to the current Steam library when launch fails', async () => {
    const child = fakeChild(false)
    await expect(launchSteamAccountChooser(executable)).rejects.toMatchObject({ code: 'STEAM_CACHE_LAUNCH_FAILED' })
    expect(launch).toHaveBeenCalledOnce()
    expect(child.unref).not.toHaveBeenCalled()
  })
  it.each(['steam.exe', 'D:\\Synthetic Steam\\other.exe'])('rejects an invalid executable %s', async path => {
    await expect(launchSteamAccountChooser(path)).rejects.toMatchObject({ code: 'STEAM_CACHE_UNAVAILABLE' })
    expect(launch).not.toHaveBeenCalled()
  })
})
