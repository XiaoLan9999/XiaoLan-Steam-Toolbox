import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname, basename } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DomainError } from '../src/shared/domain'
import { parseSteamCachedAccounts, selectSteamCachedAccount, skipSteamAccountChooser, SteamCachedAccountsService } from '../src/main/steam-cached-accounts'
import { runSteamCachedAccountQuickAction } from '../src/main/steam-cached-account-quick-actions'

const A = '76561198000000001', B = '76561198000000002'
const source = `// retain comment\n"users" {\n "${A}" { "AccountName" "fixture_one" "PersonaName" "Synthetic One" "RememberPassword" "0" "mostrecent" "1" "AutoLogin" "1" "Timestamp" "1700000000" "untouched" "fixture-marker" }\n "${B}" { "AccountName" "fixture_two" "PersonaName" "Synthetic Two" "RememberPassword" "1" "AllowAutoLogin" "0" "WantsOfflineMode" "1" }\n}`
const config = '"InstallConfigStore" { "WebStorage" { "Auth" { "AlwaysShowUserChooser" "1" "untouched" "keep" } } "other" "retain" }'
const directories: string[] = []
afterEach(async () => {
  const root = await realpath(tmpdir())
  for (const directory of directories.splice(0)) {
    const actual = await realpath(directory)
    expect(dirname(actual).toLowerCase()).toBe(root.toLowerCase()); expect(basename(actual).startsWith('steam-cache-test-')).toBe(true)
    await rm(actual, { recursive: true, force: true })
  }
})
async function fixture(running = true) {
  const root = await realpath(await mkdtemp(join(await realpath(tmpdir()), 'steam-cache-test-'))); directories.push(root)
  await mkdir(join(root, 'config')); await mkdir(join(root, 'private'))
  await writeFile(join(root, 'steam.exe'), 'synthetic executable, never executed')
  const file = join(root, 'config/loginusers.vdf'), settings = join(root, 'config/config.vdf')
  await writeFile(file, source); await writeFile(settings, config)
  let active = running, auto: string | null = 'fixture_one'
  const runtime = {
    isRunning: vi.fn(async () => active),
    stopClient: vi.fn(async (_expectedRoot?: string) => {
      const stopped = active
      active = false
      return { root, stopped }
    })
  }
  const launch = vi.fn(async (_executable: string, _accountName: string) => { active = true })
  const launchChooser = vi.fn(async (_executable: string) => { active = true })
  const writeAuto = vi.fn(async (value: string | null) => { auto = value })
  const recovery = join(root, 'private/latest.json')
  const options = { getSteamPath: vi.fn(async () => root), runtime, cipher: { isAvailable: () => true, encrypt: vi.fn((text: string) => Buffer.from(`encrypted-fixture-${text.length}`)) }, recoveryPath: recovery,
    readAutoLogin: vi.fn(async () => auto), writeAutoLogin: writeAuto, launch, launchChooser, assertIdle: vi.fn(), beforeSwitch: vi.fn(async () => {}) }
  const service = new SteamCachedAccountsService(options), initial = await service.state()
  return { root, file, settings, recovery, service, initial, runtime, launch, options, writeAuto,
    auto: () => auto, setAuto: (value: string | null) => { auto = value }, active: (value: boolean) => { active = value } }
}

function pauseStop(f: Awaited<ReturnType<typeof fixture>>): () => void {
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  f.runtime.stopClient.mockImplementationOnce(async () => {
    await hold
    f.active(false)
    return { root: f.root, stopped: true }
  })
  return release
}

describe('Steam cached-account selectors', () => {
  it('reads old and new selector formats without treating a cached name as credentials', () => {
    const entries = parseSteamCachedAccounts(source)
    expect(entries).toHaveLength(2)
    expect(entries[0]).toMatchObject({ steamId: A, accountName: 'fixture_one', mostRecent: true, remembered: false })
    expect(parseSteamCachedAccounts(`"users" { "${A}" { "AccountName" "user_one" "AutoLogin" "1" } }`)[0]!.mostRecent).toBe(true)
    expect(parseSteamCachedAccounts(`"users" { "${A}" { "AccountName" "user_one" "AllowAutoLogin" "1" } }`)[0]!.mostRecent).toBe(true)
  })
  it('patches selectors only, preserving remembered/offline/unknown data and key spelling', () => {
    const selected = selectSteamCachedAccount(source, B), rows = parseSteamCachedAccounts(selected)
    expect(rows.map(row => row.mostRecent)).toEqual([false, true]); expect(rows[0]!.remembered).toBe(false)
    expect(selected).toContain('"mostrecent"'); expect(selected).not.toContain('"MostRecent"\t\t"0"')
    expect(selected).toContain('"WantsOfflineMode" "1"'); expect(selected).toContain('"untouched" "fixture-marker"')
    expect(selected).toContain('// retain comment'); expect(selected).toContain('"Timestamp" "1700000000"')
    expect(skipSteamAccountChooser(config)).toContain('"AlwaysShowUserChooser"\t\t"0"')
    expect(skipSteamAccountChooser(config)).toContain('"other" "retain"')
  })
  it.each([source.replace('"AutoLogin" "1"', '"AutoLogin" "1" "autologin" "0"'), source.replace(B, A), source.replace('fixture_two', 'fixture_one'), source.replace('"users"', '"unexpected"')])('rejects ambiguous or malformed account metadata', text => {
    expect(() => parseSteamCachedAccounts(text)).toThrow()
  })
  it('does not create missing config branches and rejects duplicate chooser fields', () => {
    expect(skipSteamAccountChooser('"InstallConfigStore" { "other" "1" }')).toBe('"InstallConfigStore" { "other" "1" }')
    expect(() => skipSteamAccountChooser(config.replace('"AlwaysShowUserChooser" "1"', '"AlwaysShowUserChooser" "1" "alwaysshowuserchooser" "0"'))).toThrow()
  })
})

describe('Steam cached switching uses isolated synthetic files only', () => {
  it('lists metadata without changing files, registry or Steam', async () => {
    const f = await fixture()
    expect(f.initial.accounts).toHaveLength(2); expect(f.initial.revision).toHaveLength(64)
    expect(await readFile(f.file, 'utf8')).toBe(source)
    expect(f.runtime.stopClient).not.toHaveBeenCalled(); expect(f.writeAuto).not.toHaveBeenCalled(); expect(f.launch).not.toHaveBeenCalled()
  })
  it('copies SteamID64 and opens only the selected folder without rereading the Steam cache', async () => {
    const f = await fixture()
    const steamPath = f.options.getSteamPath.mockClear().mockRejectedValue(new Error('Must not look up Steam again'))
    const folder = join(f.root, 'userdata', '39734274')
    await mkdir(folder, { recursive: true })
    const copy = vi.fn(), openDirectory = vi.fn(async () => ''), openProfile = vi.fn(async () => {})
    const options = { accounts: f.service, copy, openDirectory, openProfile }
    const target = { steamId: B, revision: f.initial.revision }
    expect(await runSteamCachedAccountQuickAction({ ...target, action: 'copy-id' }, 'copy-id', options)).toEqual({ performed: true })
    expect(await runSteamCachedAccountQuickAction({ ...target, action: 'userdata' }, 'userdata', options)).toEqual({ performed: true })
    expect(copy).toHaveBeenCalledExactlyOnceWith(B)
    expect(openDirectory).toHaveBeenCalledExactlyOnceWith(folder)
    expect(steamPath).not.toHaveBeenCalled()
    expect(f.runtime.isRunning).toHaveBeenCalledOnce() // Initial list only.
    expect(f.runtime.stopClient).not.toHaveBeenCalled()
    expect(f.writeAuto).not.toHaveBeenCalled()
    expect(openProfile).not.toHaveBeenCalled()
  })
  it('does not invoke clipboard or shell for a stale or unknown account and reports a missing folder', async () => {
    const f = await fixture()
    const copy = vi.fn(), openDirectory = vi.fn(async () => ''), openProfile = vi.fn(async () => {})
    const options = { accounts: f.service, copy, openDirectory, openProfile }
    await expect(runSteamCachedAccountQuickAction({ steamId: A, revision: 'stale', action: 'copy-id' }, 'copy-id', options))
      .rejects.toMatchObject({ code: 'STEAM_CACHE_CHANGED' })
    await expect(runSteamCachedAccountQuickAction({ steamId: '76561198000000005', revision: f.initial.revision, action: 'userdata' }, 'userdata', options))
      .rejects.toMatchObject({ code: 'STEAM_CACHE_CHANGED' })
    await expect(runSteamCachedAccountQuickAction({ steamId: B, revision: f.initial.revision, action: 'userdata' }, 'userdata', options))
      .rejects.toMatchObject({ code: 'STEAM_CACHE_ACTION_UNAVAILABLE' })
    expect(copy).not.toHaveBeenCalled()
    expect(openDirectory).not.toHaveBeenCalled()
    expect(openProfile).not.toHaveBeenCalled()
  })
  it.each(['switch', 'add'])('dispatches stop synchronously on %s and never writes or launches before exit', async action => {
    const f = await fixture()
    const release = pauseStop(f)
    f.runtime.isRunning.mockClear()
    f.options.getSteamPath.mockClear()
    const pending = action === 'switch'
      ? f.service.switchAccount({ steamId: B, revision: f.initial.revision })
      : f.service.openClient()
    // No await before this assertion: even a single async preflight would delay dispatch.
    expect(f.runtime.stopClient).toHaveBeenCalledExactlyOnceWith(f.root, expect.stringMatching(/^[a-f0-9]{64}$/), expect.any(Function))
    expect(f.service.hasWork()).toBe(true)
    await expect(f.service.openClient()).rejects.toMatchObject({ code: 'STEAM_CACHE_BUSY' })
    await expect(f.service.switchAccount({ steamId: B, revision: f.initial.revision })).rejects.toMatchObject({ code: 'STEAM_CACHE_BUSY' })
    expect(f.runtime.stopClient).toHaveBeenCalledOnce()
    expect(f.options.beforeSwitch).toHaveBeenCalledOnce()
    expect(f.writeAuto).not.toHaveBeenCalled()
    expect(f.options.launchChooser).not.toHaveBeenCalled()
    expect(f.launch).not.toHaveBeenCalled()
    expect(await readFile(f.file, 'utf8')).toBe(source)
    expect(await readFile(f.settings, 'utf8')).toBe(config)
    await expect(readFile(f.recovery)).rejects.toMatchObject({ code: 'ENOENT' })
    release()
    const result = await pending
    expect(f.runtime.stopClient).toHaveBeenCalledBefore(f.options.beforeSwitch)
    expect(f.runtime.stopClient).toHaveBeenCalledBefore(f.options.getSteamPath)
    expect(f.runtime.stopClient).toHaveBeenCalledBefore(f.runtime.isRunning)
    if (action === 'switch') {
      expect(result).toMatchObject({ status: 'awaiting-login' })
      expect(f.runtime.stopClient).toHaveBeenCalledBefore(f.options.readAutoLogin)
      expect(f.launch).toHaveBeenCalledExactlyOnceWith(join(f.root, 'steam.exe'), 'fixture_two')
    } else {
      expect(f.options.launchChooser).toHaveBeenCalledExactlyOnceWith(join(f.root, 'steam.exe'))
      expect(f.launch).not.toHaveBeenCalled()
      expect(f.options.readAutoLogin).not.toHaveBeenCalled()
      expect(f.writeAuto).not.toHaveBeenCalled()
      expect(await readFile(f.file, 'utf8')).toBe(source)
      expect(await readFile(f.settings, 'utf8')).toBe(config)
      await expect(readFile(f.recovery)).rejects.toMatchObject({ code: 'ENOENT' })
    }
  })
  it('dispatches Add before an initial account list has loaded', async () => {
    const f = await fixture()
    const fresh = new SteamCachedAccountsService(f.options)
    const opening = fresh.openClient()
    expect(f.runtime.stopClient).toHaveBeenCalledOnce()
    expect(f.runtime.stopClient.mock.calls[0]![0]).toBeUndefined()
    await opening
    expect(f.options.launchChooser).toHaveBeenCalledExactlyOnceWith(join(f.root, 'steam.exe'))
    expect(f.writeAuto).not.toHaveBeenCalled()
  })
  it('opens the chooser without a login list and discovers the first account after manual login', async () => {
    const f = await fixture(false)
    await rm(f.file)
    expect((await f.service.state()).error).toBe('STEAM_CACHE_UNAVAILABLE')
    await f.service.openClient()
    expect(f.options.launchChooser).toHaveBeenCalledExactlyOnceWith(join(f.root, 'steam.exe'))
    expect(f.runtime.stopClient).toHaveBeenCalledOnce()
    expect(f.runtime.stopClient.mock.calls[0]![0]).toBeUndefined()
    expect(f.launch).not.toHaveBeenCalled()
    expect(f.writeAuto).not.toHaveBeenCalled()
    await expect(readFile(f.file)).rejects.toMatchObject({ code: 'ENOENT' })
    await writeFile(f.file, source)
    const refreshed = await f.service.state()
    expect(refreshed).toMatchObject({ busy: false, status: 'idle', error: null })
    expect(refreshed.accounts.map(account => account.steamId)).toEqual([A, B])
  })
  it('does not kill or relaunch a new client that starts after the first exit', async () => {
    const f = await fixture()
    f.runtime.isRunning.mockResolvedValue(true)
    await expect(f.service.openClient()).rejects.toMatchObject({ code: 'STEAM_CACHE_CLIENT_CHANGED' })
    expect(f.runtime.stopClient).toHaveBeenCalledOnce()
    expect(f.options.launchChooser).not.toHaveBeenCalled()
  })
  it.each(['add', 'switch'])('preserves newly discovered recovery state on %s and rejects further attempts immediately', async action => {
    const f = await fixture()
    const ledger = JSON.stringify({ schema: 1, pending: true, encrypted: 'fixture' })
    await writeFile(f.recovery, ledger)
    const target = { steamId: B, revision: f.initial.revision }
    if (action === 'add') await expect(f.service.openClient()).rejects.toMatchObject({ code: 'STEAM_CACHE_RECOVERY_REQUIRED' })
    else expect((await f.service.switchAccount(target)).error).toBe('STEAM_CACHE_RECOVERY_REQUIRED')
    await expect(f.service.openClient()).rejects.toMatchObject({ code: 'STEAM_CACHE_RECOVERY_REQUIRED' })
    await expect(f.service.switchAccount(target)).rejects.toMatchObject({ code: 'STEAM_CACHE_RECOVERY_REQUIRED' })
    expect(f.runtime.stopClient).toHaveBeenCalledOnce()
    expect(f.options.launchChooser).not.toHaveBeenCalled()
    expect(f.launch).not.toHaveBeenCalled()
    expect(f.writeAuto).not.toHaveBeenCalled()
    expect(await readFile(f.recovery, 'utf8')).toBe(ledger)
    expect(await readFile(f.file, 'utf8')).toBe(source)
  })
  it.each(['STEAM_CACHE_CLIENT_CHANGED', 'STEAM_CACHE_EXIT_UNCONFIRMED'])('never starts the chooser when stop failed with %s', async code => {
    const f = await fixture()
    f.runtime.stopClient.mockRejectedValue(new DomainError(code, 'fixture'))
    await expect(f.service.openClient()).rejects.toMatchObject({ code })
    expect(f.runtime.stopClient).toHaveBeenCalledOnce()
    expect(f.options.launchChooser).not.toHaveBeenCalled()
    expect(f.launch).not.toHaveBeenCalled()
    expect(f.service.hasWork()).toBe(false)
  })
  it.each(['add', 'switch'])('does not launch when Steam root or executable changed during %s', async action => {
    for (const change of ['root', 'executable']) {
      const f = await fixture()
      f.runtime.stopClient.mockImplementation(async () => {
        f.active(false)
        if (change === 'root') f.options.getSteamPath.mockResolvedValue((await fixture(false)).root)
        else await writeFile(join(f.root, 'steam.exe'), 'replacement')
        return { root: f.root, stopped: true }
      })
      if (action === 'add') await expect(f.service.openClient()).rejects.toMatchObject({ code: 'STEAM_CACHE_CLIENT_CHANGED' })
      else expect((await f.service.switchAccount({ steamId: B, revision: f.initial.revision })).error).toBe('STEAM_CACHE_CHANGED')
      expect(f.options.launchChooser).not.toHaveBeenCalled()
      expect(f.launch).not.toHaveBeenCalled()
      expect(f.writeAuto).not.toHaveBeenCalled()
    }
  })
  it('keeps adding and switching exclusive and releases a failed launch for a manual retry', async () => {
    const f = await fixture()
    f.options.launchChooser.mockRejectedValueOnce(new Error('fixture'))
    const opening = f.service.openClient()
    expect(f.service.hasWork()).toBe(true)
    await expect(f.service.openClient()).rejects.toMatchObject({ code: 'STEAM_CACHE_BUSY' })
    await expect(f.service.switchAccount({ revision: f.initial.revision, steamId: B })).rejects.toMatchObject({ code: 'STEAM_CACHE_BUSY' })
    await expect(opening).rejects.toMatchObject({ code: 'STEAM_CACHE_LAUNCH_FAILED' })
    expect(f.service.hasWork()).toBe(false)
    expect(f.options.launchChooser).toHaveBeenCalledOnce()
    expect(f.launch).not.toHaveBeenCalled()
    await f.service.openClient()
    expect(f.options.launchChooser).toHaveBeenCalledTimes(2)
    expect(f.runtime.stopClient).toHaveBeenCalledTimes(2)
  })
  it('waits for in-flight exit during toolbox shutdown and does not start a new process', async () => {
    const f = await fixture()
    const release = pauseStop(f)
    const opening = f.service.openClient()
    expect(f.runtime.stopClient).toHaveBeenCalledOnce()
    const done = vi.fn()
    const shutdown = f.service.shutdown().then(done)
    await Promise.resolve()
    expect(done).not.toHaveBeenCalled()
    release()
    await expect(opening).rejects.toMatchObject({ code: 'STEAM_CACHE_BUSY' })
    await shutdown
    expect(f.service.hasWork()).toBe(false)
    expect(f.options.launchChooser).not.toHaveBeenCalled()
    await expect(f.service.openClient()).rejects.toMatchObject({ code: 'STEAM_CACHE_BUSY' })
  })
  it('keeps the switch lock after cleanup fails until the pending stop has settled', async () => {
    const f = await fixture()
    const release = pauseStop(f)
    f.options.beforeSwitch.mockRejectedValueOnce(new DomainError('STEAM_CACHE_BUSY', 'fixture'))
    const pending = f.service.openClient()
    const failed = expect(pending).rejects.toMatchObject({ code: 'STEAM_CACHE_BUSY' })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(f.service.hasWork()).toBe(true)
    await expect(f.service.openClient()).rejects.toMatchObject({ code: 'STEAM_CACHE_BUSY' })
    expect(f.runtime.stopClient).toHaveBeenCalledOnce()
    release()
    await failed
    expect(f.options.launchChooser).not.toHaveBeenCalled()
    expect(f.service.hasWork()).toBe(false)
  })
  it('does not launch or leave new selectors if the toolbox closes during the final process query', async () => {
    const f = await fixture()
    f.writeAuto.mockImplementationOnce(async value => {
      f.setAuto(value)
      f.runtime.isRunning.mockImplementationOnce(async () => { f.service.dispose(); return false })
    })
    const result = await f.service.switchAccount({ steamId: B, revision: f.initial.revision })
    expect(result.status).toBe('error')
    expect(f.launch).not.toHaveBeenCalled()
    expect(f.auto()).toBe('fixture_one')
    expect(await readFile(f.file, 'utf8')).toBe(source)
    expect(await readFile(f.settings, 'utf8')).toBe(config)
    expect(JSON.parse(await readFile(f.recovery, 'utf8')).pending).toBe(false)
  })
  it.each([true, false])('selects with Steam initially running=%s, and reports only awaiting-login after launch', async running => {
    const f = await fixture(running)
    const done = await f.service.switchAccount({ steamId: B, revision: f.initial.revision })
    expect(done.status).toBe('awaiting-login'); expect(f.auto()).toBe('fixture_two')
    expect(f.launch).toHaveBeenCalledExactlyOnceWith(join(f.root, 'steam.exe'), 'fixture_two')
    expect(f.runtime.stopClient).toHaveBeenCalledExactlyOnceWith(f.root, expect.stringMatching(/^[a-f0-9]{64}$/), expect.any(Function))
    expect(parseSteamCachedAccounts(await readFile(f.file, 'utf8')).map(row => row.mostRecent)).toEqual([false, true])
    const backup = await readFile(f.recovery, 'utf8')
    expect(backup).not.toContain('fixture_one'); expect(backup).not.toContain('AccountName'); expect(backup).not.toContain('untouched')
    const plainLedger = f.options.cipher.encrypt.mock.calls[0]![0]
    expect(plainLedger).toContain('selectors'); expect(plainLedger).not.toContain('fixture-marker'); expect(plainLedger).not.toContain('untouched')
    expect(plainLedger).not.toContain('original":"'); expect(JSON.parse(backup).pending).toBe(false)
  })
  it('rejects stale UI and unknown target accounts before submitting a stop', async () => {
    const f = await fixture()
    await expect(f.service.switchAccount({ steamId: B, revision: 'stale' })).rejects.toMatchObject({ code: 'STEAM_CACHE_CHANGED' })
    await expect(f.service.switchAccount({ steamId: '76561198000000005', revision: f.initial.revision })).rejects.toMatchObject({ code: 'STEAM_CACHE_CHANGED' })
    expect(f.runtime.stopClient).not.toHaveBeenCalled()
    expect(f.options.beforeSwitch).not.toHaveBeenCalled()
  })
  it.each(['STEAM_CACHE_CLIENT_CHANGED', 'STEAM_CACHE_EXIT_UNCONFIRMED'])('aborts the switch without configuration writes on %s', async code => {
    const f = await fixture()
    f.runtime.stopClient.mockRejectedValue(new DomainError(code, 'fixture'))
    expect((await f.service.switchAccount({ steamId: B, revision: f.initial.revision })).error).toBe(code)
    expect(f.runtime.stopClient).toHaveBeenCalledOnce()
    expect(f.writeAuto).not.toHaveBeenCalled(); expect(f.launch).not.toHaveBeenCalled(); expect(await readFile(f.file, 'utf8')).toBe(source)
    expect(await readFile(f.settings, 'utf8')).toBe(config)
    await expect(readFile(f.recovery)).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it('refuses to write or relaunch if Steam restarts independently during a switch', async () => {
    const f = await fixture()
    f.runtime.isRunning.mockResolvedValue(true)
    expect((await f.service.switchAccount({ steamId: B, revision: f.initial.revision })).error).toBe('STEAM_CACHE_CLIENT_CHANGED')
    expect(f.runtime.stopClient).toHaveBeenCalledOnce()
    expect(f.writeAuto).not.toHaveBeenCalled()
    expect(f.launch).not.toHaveBeenCalled()
    expect(await readFile(f.file, 'utf8')).toBe(source)
    expect(await readFile(f.settings, 'utf8')).toBe(config)
  })
  it('allows Steam shutdown saves but preserves the freshly saved unknown fields', async () => {
    const f = await fixture()
    f.runtime.stopClient.mockImplementation(async () => {
      f.active(false)
      await writeFile(f.file, source.replace('fixture-marker', 'saved-on-exit'))
      return { root: f.root, stopped: true }
    })
    expect((await f.service.switchAccount({ steamId: B, revision: f.initial.revision })).status).toBe('awaiting-login')
    expect(await readFile(f.file, 'utf8')).toContain('saved-on-exit')
  })
  it.each([true, false])('rolls back a failed launch and restarts the previous client only when stopped by us (%s)', async running => {
    const f = await fixture(!running)
    // The list may be stale. The helper result decides whether a restart is owed.
    f.active(running)
    f.launch.mockRejectedValueOnce(new DomainError('STEAM_CACHE_LAUNCH_FAILED', 'fixture'))
    expect((await f.service.switchAccount({ steamId: B, revision: f.initial.revision })).error).toBe('STEAM_CACHE_LAUNCH_FAILED')
    expect(await readFile(f.file, 'utf8')).toBe(source); expect(await readFile(f.settings, 'utf8')).toBe(config)
    expect(f.auto()).toBe('fixture_one')
    expect(f.launch).toHaveBeenCalledTimes(running ? 2 : 1)
    expect(f.launch).toHaveBeenNthCalledWith(1, join(f.root, 'steam.exe'), 'fixture_two')
    if (running) expect(f.launch).toHaveBeenLastCalledWith(join(f.root, 'steam.exe'), '')
  })
  it('preserves a concurrent selection when the final registry comparison rejects the write', async () => {
    const f = await fixture()
    f.writeAuto.mockImplementationOnce(async () => {
      f.setAuto('fixture_elsewhere')
      throw new DomainError('STEAM_CACHE_CHANGED', 'fixture')
    })
    const result = await f.service.switchAccount({ steamId: B, revision: f.initial.revision })
    expect(result.error).toBe('STEAM_CACHE_CHANGED')
    expect(f.writeAuto).toHaveBeenCalledExactlyOnceWith('fixture_two', 'fixture_one')
    expect(f.auto()).toBe('fixture_elsewhere')
    expect(await readFile(f.file, 'utf8')).toBe(source)
    expect(await readFile(f.settings, 'utf8')).toBe(config)
  })
  it('rolls back even if the registry write throws after changing the value', async () => {
    const f = await fixture()
    f.writeAuto.mockImplementationOnce(async value => { f.setAuto(value); throw new Error('fixture partial write') })
    const result = await f.service.switchAccount({ steamId: B, revision: f.initial.revision })
    expect(result.status).toBe('error'); expect(await readFile(f.file, 'utf8')).toBe(source)
    expect(f.writeAuto).toHaveBeenLastCalledWith('fixture_one', 'fixture_two')
    expect(f.auto()).toBe('fixture_one')
  })
  it('preserves an unresolved transaction and blocks retries across restarts instead of claiming restoration', async () => {
    const f = await fixture()
    f.writeAuto.mockImplementationOnce(async value => { f.setAuto(value); f.active(true) })
    expect((await f.service.switchAccount({ steamId: B, revision: f.initial.revision })).error).toBe('STEAM_CACHE_RECOVERY_REQUIRED')
    expect(f.launch).not.toHaveBeenCalled()
    expect(JSON.parse(await readFile(f.recovery, 'utf8')).pending).toBe(true)
    f.active(false)
    expect((await f.service.state()).error).toBe('STEAM_CACHE_RECOVERY_REQUIRED')
    const fresh = new SteamCachedAccountsService(f.options)
    expect((await fresh.state()).error).toBe('STEAM_CACHE_RECOVERY_REQUIRED')
  })
  it('returns a fresh usable revision for consecutive switches without a manual refresh', async () => {
    const f = await fixture()
    const one = await f.service.switchAccount({ steamId: B, revision: f.initial.revision })
    expect(one).toMatchObject({ busy: false, status: 'awaiting-login' })
    expect(one.revision).toHaveLength(64)
    const two = await f.service.switchAccount({ steamId: A, revision: one.revision })
    expect(two.status).toBe('awaiting-login'); expect(f.auto()).toBe('fixture_one')
    expect(f.runtime.stopClient).toHaveBeenCalledTimes(2)
  })
  it('re-reads legitimate Steam metadata updates while keeping the selected account identity bound', async () => {
    const f = await fixture()
    await writeFile(f.file, source.replace('1700000000', '1800000000').replace('Synthetic Two', 'New nickname'))
    expect((await f.service.switchAccount({ steamId: B, revision: f.initial.revision })).status).toBe('awaiting-login')
    expect(f.auto()).toBe('fixture_two')
  })
  it('detects a changed target login name after stopping and never overwrites the new login list', async () => {
    const f = await fixture()
    const changed = source.replace('fixture_two', 'different_login')
    await writeFile(f.file, changed)
    expect((await f.service.switchAccount({ steamId: B, revision: f.initial.revision })).error).toBe('STEAM_CACHE_CHANGED')
    expect(f.runtime.stopClient).toHaveBeenCalledExactlyOnceWith(f.root, expect.stringMatching(/^[a-f0-9]{64}$/), expect.any(Function))
    expect(f.writeAuto).not.toHaveBeenCalled()
    expect(f.launch).not.toHaveBeenCalled()
    expect(await readFile(f.file, 'utf8')).toBe(changed)
    expect(await readFile(f.settings, 'utf8')).toBe(config)
    await expect(readFile(f.recovery)).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it('requires encryption before any shutdown or persistent change', async () => {
    const f = await fixture(); f.options.cipher.isAvailable = () => false
    await expect(f.service.switchAccount({ steamId: B, revision: f.initial.revision })).rejects.toMatchObject({ code: 'STEAM_CACHE_UNAVAILABLE' })
    expect(f.runtime.stopClient).not.toHaveBeenCalled()
  })
})
