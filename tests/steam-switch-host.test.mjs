import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const compiler = join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
const suffix = randomBytes(8).toString('hex') + '.exe'
const client = 'client-' + suffix, helper = 'helper-' + suffix
const source = readFileSync(new URL('../scripts/steam-switch-host.cs', import.meta.url), 'utf8')

// Only compile a renamed copy with a file-backed stand-in. If the production
// endpoints change, fail before any executable in this test can be started.
const isolated = source
  .replace('"steam.exe"', '"' + client + '"')
  .replace('"steamwebhelper.exe"', '"' + helper + '"')
  .replace('Registry.CurrentUser.OpenSubKey(@"Software\\Valve\\Steam", action == "write")', 'new FakeKey()')
  .replaceAll('RegistryKey key', 'FakeKey key') + String.raw`
internal class FakeKey : IDisposable {
    public void Dispose() {}
    public object GetValue(string key, object fallback, RegistryValueOptions opts) {
        if (key == "SteamExe") return Path.Combine(Environment.CurrentDirectory, "@client").Replace("\\", "/");
        if (key != "AutoLoginUser") throw new Exception();
        return File.Exists("selector") ? File.ReadAllText("selector") : null;
    }
    public RegistryValueKind GetValueKind(string key) { return RegistryValueKind.String; }
    public void DeleteValue(string key, bool fail) { File.Delete("selector"); }
    public void SetValue(string key, string value, RegistryValueKind kind) { File.WriteAllText("selector", value); }
}`.replace('@client', client)
const stub = String.raw`
using System.Diagnostics;
using System.IO;
using System.Threading;
class Stub {
    static void Start(string path, string role) {
        Process.Start(new ProcessStartInfo(Path.GetFullPath(path), role) { UseShellExecute = false, CreateNoWindow = true });
    }
    static void Main(string[] args) {
        string role = args[0];
        if (role == "main") {
            Start("bin/cef/cef.win64/@helper", "child");
            Start("other/@helper", "unrelated");
            Start("game.exe", "game");
        }
        if (role == "child") Start("bin/cef/cef.win7/@helper", "leaf");
        File.WriteAllText(role + ".ready", "");
        for (int i = 0; i < 1000 && !File.Exists("done"); i++) Thread.Sleep(10);
        File.WriteAllText(role + ".survived", "");
    }
}`.replaceAll('@helper', helper)

describe.skipIf(process.platform !== 'win32')('isolated Steam switch host', () => {
  let dir
  function compile(name, text) {
    const file = join(dir, name + '.cs')
    writeFileSync(file, '\uFEFF' + text)
    const result = spawnSync(compiler, ['/nologo', '/platform:x64', '/warnaserror+', '/out:' + join(dir, name), file],
      { cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 15000 })
    expect(result.status, result.stdout + result.stderr).toBe(0)
  }
  beforeAll(() => {
    expect(isolated).not.toMatch(/steam(?:webhelper)?\.exe|Registry\s*\.|RegistryKey|Valve\\/i)
    expect(isolated).toContain('Client = "' + client + '"')
    expect(isolated).toContain('Helper = "' + helper + '"')
    dir = realpathSync.native(mkdtempSync(join(realpathSync.native(tmpdir()), 'switch-fixture ')))
    compile('isolated.exe', isolated)
    compile(client, stub)
    for (const name of [join('other', client), join('other', helper), 'game.exe', ...['win64', 'win7'].map(v => join('bin', 'cef', 'cef.' + v, helper))]) {
      mkdirSync(dirname(join(dir, name)), { recursive: true })
      copyFileSync(join(dir, client), join(dir, name))
    }
  }, 35000)
  afterAll(() => {
    if (!dir) return
    expect(dirname(realpathSync.native(dir))).toBe(realpathSync.native(tmpdir()))
    expect(basename(dir).startsWith('switch-fixture ')).toBe(true)
    writeFileSync(join(dir, 'done'), '')
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  function run(args, status = 0, input = '') {
    const result = spawnSync(join(dir, 'isolated.exe'), args, { input: input + '\n', cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 8000 })
    expect(result.status).toBe(status)
    expect(result.stderr).toBe('')
    if (status !== 0) return expect(result.stdout).toBe('')
    return JSON.parse(result.stdout)
  }
  async function waitFiles(names, extension) {
    for (let i = 0; i < 500; i++) {
      if (names.every(name => existsSync(join(dir, name + extension)))) return
      await delay(10)
    }
    throw new Error('Timed out waiting for fixture ' + extension)
  }
  it('reads the fixture installation and never replaces the selector with malformed input', () => {
    expect(run(['path'])).toEqual({ value: join(dir, client) })
    expect(run(['read'])).toEqual({ value: null })
    run(['write'], 0, Buffer.from('fixture-user').toString('base64'))
    for (const invalid of ['a\nb', '\0', 'x'.repeat(257)]) run(['write'], 1, Buffer.from(invalid).toString('base64'))
    expect(run(['read'])).toEqual({ value: 'fixture-user' })
    run(['write'], 0, '-')
    expect(run(['read'])).toEqual({ value: null })
  }, 15000)
  it('stops the exact client and its helpers while leaving unrelated children and a different installation untouched', async () => {
    const start = (path, role) => spawn(join(dir, path), [role], { cwd: dir, windowsHide: true, stdio: 'ignore' })
    expect(run(['stop'])).toEqual({ root: dir, stopped: false })
    expect(run(['running'])).toEqual({ running: false })
    const main = start(client, 'main')
    const stopped = once(main, 'exit')
    try {
      await waitFiles(['main', 'child', 'leaf', 'game', 'unrelated'], '.ready')
      expect(run(['running'])).toEqual({ running: true })
      run(['stop', join(dir, 'other')], 2)
      run(['stop', dir, 'extra'], 1)
      expect(run(['stop', dir])).toEqual({ root: dir, stopped: true })
      expect((await stopped)[0]).toBe(1)
      const other = start(join('other', client), 'wrong')
      const natural = once(other, 'exit')
      await waitFiles(['wrong'], '.ready')
      run(['stop'], 2)
      writeFileSync(join(dir, 'done'), '')
      expect((await natural)[0]).toBe(0)
      await waitFiles(['wrong', 'game', 'unrelated'], '.survived')
      await expect.poll(() => run(['running']).running, { timeout: 5000 }).toBe(false)
      for (const name of ['main', 'child', 'leaf']) expect(existsSync(join(dir, name + '.survived'))).toBe(false)
    } finally { writeFileSync(join(dir, 'done'), '') }
  }, 25000)
})
