import { execFile } from 'node:child_process'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { expect, it } from 'vitest'

it('browses isolated local libraries, previews safely and queues a single game', async () => {
  const temporary = await realpath(tmpdir())
  const directory = await realpath(await mkdtemp(join(temporary, 'xiaolan-screenshot-library-ui-')))
  const resultPath = join(directory, 'result.json'), script = join(directory, 'fixture.cjs')
  try {
    await build({ stdin: { contents: String.raw`
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { ScreenshotLibraryPanel } from './src/renderer/src/components/ScreenshotLibraryPanel'
import { I18nProvider } from './src/renderer/src/i18n'
import './src/renderer/src/styles.css'
import './src/renderer/src/components/screenshot-tools.css'
window.IS_REACT_ACT_ENVIRONMENT = true
window.exercise = async () => {
  const check = (condition, message) => { if (!condition) throw new Error(message) }
  const ok = data => ({ ok: true, data })
  const fail = code => ({ ok: false, error: { code, message: 'DO_NOT_DISPLAY_RAW_ERRORS' } })
  const deferred = () => { let resolve; const promise = new Promise(done => resolve = done); return { promise, resolve } }
  const item = (id, appId, previewUrl = null) => ({ id, appId, name: id + '.jpg', takenAt: '2026-10-08T10:00:00Z', previewUrl })
  const bitmap = document.createElement('canvas')
  const sample = bitmap.toDataURL('image/jpeg')
  bitmap.width = 900
  const large = bitmap.toDataURL('image/jpeg')
  bitmap.width = 1000
  const other = bitmap.toDataURL('image/jpeg')
  const games = [{ appId: '10', count: 8 }, { appId: '20', count: 1 }]
  const page = (items, page = 0, total = 9) => ok({ items, games, page, total, truncated: false })
  const home = page([item('one', '10', sample), item('two', '10', sample), item('three', '20', 'https://invalid.invalid/forbidden.jpg')])
  const catalog = {
    refreshedAt: 'revision-1', activeUserId: '100',
    users: [{ id: '100', displayName: 'Player A' }, { id: '200', displayName: 'Player B' }],
    games: [{ appId: '10', name: 'First Game' }, { appId: '20', name: 'Second Game' }]
  }
  let first = true, failure, closed = 0, delivered, queueGate
  const stale = deferred(), reads = [], requests = [], folders = [], previews = []
  window.steamCommenter = {
    async listScreenshotLibrary(query) {
      reads.push(query)
      if (first) { first = false; return stale.promise }
      if (failure) return fail(failure)
      if (query.userId === '100') return page([], 0, 0)
      if (query.page) return page([item('last', '10')], 1)
      if (query.appId === '20') return page([item('three', '20')], 0, 1)
      return home
    },
    async previewLibraryScreenshot(input) {
      const task = deferred()
      previews.push({ input, task })
      return task.promise
    },
    async openScreenshotLibraryFolder(query) { folders.push(query); return ok() },
    async queueLibraryScreenshots(input) { requests.push(input); return queueGate.promise }
  }
  const root = createRoot(document.getElementById('root'))
  const render = (queueAppId = null, language = 'en', targetUserId = '100') => act(async () => root.render(
    <I18nProvider language={language}><div className="screenshot-tools">
      <ScreenshotLibraryPanel catalog={catalog} initialUserId="100" targetUserId={targetUserId} queueAppId={queueAppId}
        onClose={() => closed++} onQueued={(images, appId) => { delivered = { images, appId } }} />
    </div></I18nProvider>))
  const query = selector => document.querySelector(selector)
  const button = text => [...document.querySelectorAll('button')].find(b => b.textContent === text)
  const click = target => act(async () => { (typeof target === 'string' ? button(target) : target).click() })
  const change = (element, value) => act(async () => {
    const input = element.tagName === 'INPUT'
    Object.getOwnPropertyDescriptor(input ? HTMLInputElement.prototype : HTMLSelectElement.prototype, 'value').set.call(element, value)
    element.dispatchEvent(new Event(input ? 'input' : 'change', { bubbles: true }))
  })
  const cancel = element => act(async () => { element.dispatchEvent(new Event('cancel', { cancelable: true })) })
  const box = name => query('[aria-label="Select ' + name + '.jpg"]')
  const visible = text => document.body.textContent.includes(text)
  const source = () => query('.shot-library-filters select')
  const launcher = document.createElement('button')
  document.body.append(launcher)
  launcher.focus()
  await render()
  const dialog = query('.shot-library')
  check(dialog.open && dialog.contains(document.activeElement), 'Modal must capture keyboard focus')
  check(dialog.scrollWidth <= dialog.clientWidth + 1 && dialog.getBoundingClientRect().height <= innerHeight, 'Small windows must not clip the modal')
  check(reads[0].userId === '100' && reads[0].refreshedAt === 'revision-1', 'Use requested source and catalog revision')
  await change(source(), '200')
  await act(async () => stale.resolve(page([item('stale', '20')])))
  check(box('one') && !box('stale') && visible('Import to · Player A · 100') && visible('switch back'), 'Old account responses must not overwrite the new source or target')
  await render(null, 'en', '')
  check(box('one').disabled && visible('Choose an account first'), 'Unselected local destination must remain explicit')
  await render(null, 'en', null)
  check(!box('one').disabled && visible('Import to · Current Steam session') && source().value === '200', 'The Steam session needs no local account selection')
  await render()
  check(!query('[src^="http"]') && query('[aria-label="Preview three.jpg"]').disabled, 'Block remote thumbnails')
  check(previews.length === 0, 'Browsing must not request full previews')
  const thumb = query('[aria-label="Preview one.jpg"]')
  thumb.focus()
  await click(thumb)
  const preview = query('.shot-library-preview')
  check(preview.open && preview.querySelector('img').src === sample, 'A larger local preview must open')
  await cancel(preview)
  check(!query('.shot-library-preview') && !closed && document.activeElement === thumb, 'Preview cancel returns focus without closing the library')
  check(previews.length === 1 && previews[0].input.ids.join() === 'one' && previews[0].input.userId === '200'
    && previews[0].input.refreshedAt === 'revision-1', 'Ask for just the selected local screenshot')
  await click(query('[aria-label="Preview two.jpg"]'))
  const enlarged = () => query('.shot-library-preview img').src
  await act(async () => previews[1].task.resolve(ok(large)))
  await act(async () => previews[0].task.resolve(ok(other)))
  check(enlarged() === large && thumb.querySelector('img').src === sample, 'Late larger previews must not replace another image or the thumbnail')
  await click('Close preview')
  await click(thumb)
  await act(async () => previews[2].task.resolve(ok('https://invalid.invalid/unsafe-remote.jpg')))
  check(enlarged() === sample && visible('unavailable'), 'Invalid higher-resolution URLs must not replace local thumbnails')
  await click('Retry')
  await act(async () => previews[3].task.resolve(fail('SCREENSHOT_LIBRARY_CHANGED')))
  check(enlarged() === sample && visible('unavailable') && !visible('DO_NOT_DISPLAY'), 'Keep the thumbnail when larger preview fails')
  await click('Close preview')
  await click('Open account folder')
  await change(query('input[type=search]'), 'second')
  check(!box('one') && box('three') && reads.at(-1).appId === '20', 'Use game names to filter by ID')
  await click('Open game folder')
  check(folders[0].userId === '200' && !folders[0].appId && folders[1].appId === '20' && folders[1].userId === '200', 'Folder targets must follow the browsed source and game')
  await change(query('input[type=search]'), '')
  await click(box('one'))
  check(box('three').disabled && !box('two').disabled, 'Selections must share a game')
  await click('Next')
  check(reads.at(-1).page === 1 && box('last') && button('Add to queue (0)').disabled, 'Changing pages must clear stale IDs')
  await click('Previous')
  await render('')
  check(box('one').disabled && box('three').disabled, 'Unassigned existing queue must block every game')
  await render('20')
  check(box('one').disabled && !box('three').disabled, 'Existing queue must lock the game')
  await render()
  failure = 'SCREENSHOT_BUSY'
  await click('Refresh')
  check(visible('in progress') && !visible('DO_NOT_DISPLAY'), 'Recovery guidance must not show raw errors')
  failure = null
  await click('Reload')
  await click(box('one'))
  queueGate = deferred()
  await click('Add to queue (1)')
  await cancel(dialog)
  check(!closed && source().disabled && button('Adding…').disabled, 'Block duplicate submissions and source changes during queueing')
  await act(async () => queueGate.resolve(fail('SCREENSHOT_LIBRARY_CHANGED')))
  check(visible('library changed') && !delivered && !box('one'), 'Changed files must invalidate the old selection')
  await click('Reload')
  await click(box('one'))
  await click(box('two'))
  queueGate = deferred()
  await click('Add to queue (2)')
  await act(async () => queueGate.resolve(ok([{ id: 'queued' }])))
  check(requests.length === 2 && requests[1].userId === '200' && requests[1].ids.join() === 'one,two'
    && requests[1].refreshedAt === 'revision-1' && delivered.appId === '10' && delivered.images[0].id === 'queued', 'Only selected local IDs enter the queue')
  await change(source(), '100')
  await render(null, 'zh-CN')
  check(visible('此处还没有本地截图') && visible('查看 → 录制与截图'), 'Localized empty library and manual upload guidance')
  await cancel(dialog)
  check(closed === 1, 'Escape request should close the idle library')
  await act(async () => root.unmount())
  check(document.activeElement === launcher, 'Closing must restore focus')
  return { dialogsClosed: closed, queueAttempts: requests.length }
}
`, resolveDir: resolve('.'), loader: 'tsx' }, outfile: join(directory, 'renderer.js'), bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"development"' }, logLevel: 'silent' })
    await writeFile(join(directory, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="renderer.css"></head><body><div id="root"></div><script src="renderer.js"></script></body></html>')
    await writeFile(script, `
const { app, BrowserWindow, session } = require('electron');
const { writeFileSync } = require('node:fs');
app.setPath('userData', ${JSON.stringify(join(directory, 'user-data'))});
app.setPath('sessionData', ${JSON.stringify(join(directory, 'session-data'))});
let window, externalRequests = 0;
app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest((details, done) => {
    if (/^https?:|^wss?:/i.test(details.url)) { externalRequests++; done({ cancel: true }); } else done({});
  });
  window = new BrowserWindow({ show: false, width: 580, height: 465, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
  await window.loadFile(${JSON.stringify(join(directory, 'index.html'))});
  const result = await window.webContents.executeJavaScript('window.exercise()');
  writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({ ...result, externalRequests }));
  window.destroy(); app.quit();
}).catch(error => { writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({ failure: error.stack || String(error) })); if (window && !window.isDestroyed()) window.destroy(); app.exit(1); });
`)
    const require = createRequire(import.meta.url), env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: 'true' }
    delete env.ELECTRON_RUN_AS_NODE
    try { await promisify(execFile)(require('electron') as string, [script], { cwd: directory, env, windowsHide: true, timeout: 45_000, maxBuffer: 1_048_576 }) }
    catch (error) { throw new Error(`${await readFile(resultPath, 'utf8').catch(() => 'No fixture result')}\n${String(error)}`) }
    expect(JSON.parse(await readFile(resultPath, 'utf8'))).toEqual({ dialogsClosed: 1, queueAttempts: 2, externalRequests: 0 })
  } finally {
    if (dirname(directory) !== temporary || !basename(directory).startsWith('xiaolan-screenshot-library-ui-') || await realpath(directory) !== directory) throw new Error('Unsafe screenshot fixture cleanup boundary')
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}, 60_000)
