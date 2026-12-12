import { execFile } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { expect, it } from 'vitest'

const run = promisify(execFile)

it('keeps renamed Electron builds on one profile and gives an explicit isolated profile its own lock', async () => {
  const temporary = await realpath(tmpdir())
  const directory = await realpath(await mkdtemp(join(temporary, 'xiaolan-profile-paths-')))
  try {
    const script = join(directory, 'fixture.cjs')
    const result = join(directory, 'result.json')
    const electron = createRequire(import.meta.url)('electron') as string
    if (process.platform === 'win32') {
      // Two synthetic executables, never the installed application. Their resources are only read.
      const runtime = join(directory, 'other-installation')
      await cp(dirname(electron), runtime, { recursive: true })
      await cp(join(runtime, basename(electron)), join(runtime, 'SyntheticRenamedPreview.exe'))
    }
    await mkdir(join(directory, 'app-data'))
    await mkdir(join(directory, 'local-data'))
    await build({ stdin: { contents: String.raw`
import { app } from 'electron';
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import { initializeProfileDirectory } from './src/main/profile-paths';
const mode = app.commandLine.getSwitchValue('fixture-mode') || 'owner';
app.setName(mode === 'owner' ? 'Synthetic Renamed Preview' : 'Synthetic Other Product');
app.setPath('appData', join(__dirname, 'app-data'));
const stale = join(__dirname, 'stale-' + mode);
mkdirSync(stale);
// Reproduce an already-cached default path without ever reading a real profile.
app.setPath('userData', stale);
app.setPath('sessionData', stale);
if (mode === 'owner') {
  const canonical = join(__dirname, 'app-data', 'steam-friend-commenter');
  const alternate = join(__dirname, 'app-data', 'Synthetic Renamed Preview');
  mkdirSync(canonical); mkdirSync(alternate);
  writeFileSync(join(canonical, 'synthetic-record.txt'), 'canonical-sentinel');
  writeFileSync(join(alternate, 'synthetic-record.txt'), 'alternate-sentinel');
}
let acquired;
try { acquired = initializeProfileDirectory(app); }
catch (error) {
  assert.equal(mode, 'invalid');
  assert.equal(error.message, 'PROFILE_DIRECTORY_INVALID');
  assert.equal(app.getPath('userData'), stale);
  assert.equal(app.getPath('sessionData'), stale);
  writeFileSync(join(__dirname, 'invalid.json'), JSON.stringify({ rejected: true, unchanged: true }));
  app.exit(0);
}
const report = { acquired, userData: app.getPath('userData'), sessionData: app.getPath('sessionData'), ready: false };
if (mode !== 'owner') {
  writeFileSync(join(__dirname, mode + '.json'), JSON.stringify(report));
  if (!acquired) app.quit();
}
const timer = setTimeout(() => app.exit(1), 25000);
app.whenReady().then(async () => {
  if (!acquired) { clearTimeout(timer); return; }
  try {
    report.ready = true;
    assert.equal(app.getPath('userData'), report.userData);
    assert.equal(app.getPath('sessionData'), report.userData);
    if (mode !== 'owner') {
      writeFileSync(join(__dirname, mode + '.json'), JSON.stringify(report));
      clearTimeout(timer); app.quit(); return;
    }
    const canonical = join(__dirname, 'app-data', 'steam-friend-commenter');
    const isolated = join(__dirname, 'isolated preview');
    assert.equal(report.userData, canonical);
    const run = promisify(execFile);
    for (const [childMode, explicit] of [['same-default', null], ['same-explicit', canonical], ['isolated', isolated], ['invalid', 'relative-preview']]) {
      await run(process.execPath, [__filename, '--fixture-mode=' + childMode,
        ...(explicit ? ['--user-data-dir=' + explicit] : []), '--disable-gpu', '--disable-background-networking'],
        { env: process.env, cwd: __dirname, windowsHide: true, timeout: 12000 });
    }
    const read = name => JSON.parse(readFileSync(join(__dirname, name + '.json'), 'utf8'));
    const sameDefault = read('same-default'), sameExplicit = read('same-explicit'), other = read('isolated');
    assert.deepEqual(sameDefault, { acquired: false, userData: canonical, sessionData: canonical, ready: false });
    assert.deepEqual(sameExplicit, sameDefault);
    assert.deepEqual(other, { acquired: true, userData: isolated, sessionData: isolated, ready: true });
    assert.deepEqual(read('invalid'), { rejected: true, unchanged: true });
    let differentInstallationLocked = null, renamedExecutableAcquired = null;
    if (process.platform === 'win32') {
      for (const [childMode, filename] of [['same-executable-name', 'electron.exe'], ['renamed-executable', 'SyntheticRenamedPreview.exe']]) {
        await run(join(__dirname, 'other-installation', filename), [__filename, '--fixture-mode=' + childMode,
          '--user-data-dir=' + canonical, '--disable-gpu', '--disable-background-networking'],
          { env: process.env, cwd: __dirname, windowsHide: true, timeout: 12000 });
      }
      differentInstallationLocked = !read('same-executable-name').acquired;
      renamedExecutableAcquired = read('renamed-executable').acquired;
      assert.equal(differentInstallationLocked, true, 'same executable name across directories must share the lock');
      assert.equal(renamedExecutableAcquired, false, 'the current Electron runtime also locks a renamed executable');
    }
    assert.equal(readFileSync(join(canonical, 'synthetic-record.txt'), 'utf8'), 'canonical-sentinel');
    assert.equal(readFileSync(join(__dirname, 'app-data', 'Synthetic Renamed Preview', 'synthetic-record.txt'), 'utf8'), 'alternate-sentinel');
    writeFileSync(join(__dirname, 'result.json'), JSON.stringify({ stableDefault: true, cachedSessionPathRebound: true,
      sameDefaultLocked: true, sameExplicitLocked: true, isolatedReady: true, invalidIsolationRejected: true, recordsUnchanged: true,
      differentInstallationLocked, renamedExecutableAcquired }));
    clearTimeout(timer); app.quit();
  } catch (error) {
    writeFileSync(join(__dirname, 'result.json'), JSON.stringify({ error: error.stack || String(error) }));
    clearTimeout(timer); app.exit(1);
  }
});
`, resolveDir: resolve('.'), sourcefile: 'profile-paths-fixture.ts', loader: 'ts' },
      outfile: script, bundle: true, platform: 'node', format: 'cjs', packages: 'external' })
    const environment: NodeJS.ProcessEnv = { ...process.env, APPDATA: join(directory, 'app-data'), LOCALAPPDATA: join(directory, 'local-data') }
    delete environment.ELECTRON_RUN_AS_NODE
    try {
      await run(electron,
        [script, '--disable-gpu', '--disable-background-networking'],
        { cwd: directory, env: environment, windowsHide: true, timeout: 40_000, maxBuffer: 1_048_576 })
    } catch (error) {
      const output = error as { stdout?: string; stderr?: string }
      throw new Error(`${await readFile(result, 'utf8').catch(() => 'Missing fixture result')}\n${output.stdout ?? ''}\n${output.stderr ?? ''}`)
    }
    expect(JSON.parse(await readFile(result, 'utf8'))).toEqual({ stableDefault: true, cachedSessionPathRebound: true,
      sameDefaultLocked: true, sameExplicitLocked: true, isolatedReady: true, invalidIsolationRejected: true, recordsUnchanged: true,
      differentInstallationLocked: process.platform === 'win32' ? true : null,
      renamedExecutableAcquired: process.platform === 'win32' ? false : null })
  } finally {
    if (dirname(directory) !== temporary || !basename(directory).startsWith('xiaolan-profile-paths-') ||
        await realpath(directory) !== directory) throw new Error('Unsafe profile fixture cleanup')
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}, 50_000)
