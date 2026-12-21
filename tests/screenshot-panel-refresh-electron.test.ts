import { execFile } from 'node:child_process'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { expect, it } from 'vitest'

it('refreshes screenshot data independently and separates the running Steam session from local library targets', async () => {
  const temporary = await realpath(tmpdir())
  const directory = await realpath(await mkdtemp(join(temporary, 'xiaolan-screenshot-refresh-ui-')))
  const resultPath = join(directory, 'result.json'), script = join(directory, 'fixture.cjs')
  try {
    await build({ stdin: { contents: String.raw`
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from './src/renderer/src/i18n';
import { ScreenshotToolsPanel } from './src/renderer/src/components/ScreenshotToolsPanel';
window.IS_REACT_ACT_ENVIRONMENT = true;
const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; };
const check = (condition, message) => { if (!condition) throw new Error(message); };
const ok = data => ({ ok: true, data });
const image = name => ({ id: name, name, width: 10, height: 10, size: 10, previewUrl: '', resizeRequired: false });
const catalog = { steamPath: 'D:/SyntheticSteam', refreshedAt: '', steamRunning: false, users: [], games: [], warnings: [] };
window.exercise = async () => {
  const tree = createRoot(document.getElementById('root'));
  const firstCatalog = deferred(), secondImages = deferred(), busyCatalog = deferred(), lateCatalog = deferred();
  let catalogReads = 0, imageReads = 0, listener;
  window.steamCommenter = {
    getScreenshotCatalog: () => {
      switch (++catalogReads) {
        case 1: return firstCatalog.promise;
        case 5: return busyCatalog.promise;
        case 7: return lateCatalog.promise;
        default: return Promise.resolve(ok(catalog));
      }
    },
    getScreenshotImages: () => {
      switch (++imageReads) {
        case 1: return Promise.resolve(ok([image('first.png')]));
        case 2: return secondImages.promise;
        default: return Promise.resolve(ok([image('updated.png')]));
      }
    },
    onEvent: fn => { listener = fn; return () => { listener = undefined; }; }
  };
  const emit = scope => listener({ type: 'screenshotsChanged', scope });
  await act(async () => tree.render(<I18nProvider language="en"><ScreenshotToolsPanel visible runAction={async () => null} /></I18nProvider>));
  check(catalogReads === 1 && imageReads === 1 && document.body.textContent.includes('first.png'), 'Initial image read must not wait for the game catalog');
  await act(async () => { emit('images'); emit('images'); emit('images'); });
  check(catalogReads === 1 && imageReads === 2, 'An image-only burst must not request new catalog data');
  await act(async () => secondImages.resolve(ok([image('intermediate.png')])));
  check(catalogReads === 1 && imageReads === 3 && document.body.textContent.includes('updated.png'), 'Busy image reads must queue at most one follow-up and render its latest data');
  await act(async () => firstCatalog.resolve(ok(catalog)));
  check(catalogReads === 1 && imageReads === 3, 'Finishing the catalog should not reread images');
  await act(async () => emit('catalog'));
  check(catalogReads === 2 && imageReads === 3, 'A catalog-only event must not request the image queue');
  await act(async () => emit('all'));
  await act(async () => emit(undefined));
  check(catalogReads === 4 && imageReads === 5, 'Full and unscoped changes must refresh both data sources');
  await act(async () => { emit('catalog'); emit('all'); });
  check(catalogReads === 5 && imageReads === 6, 'A full change must refresh images even while a catalog read is pending');
  await act(async () => busyCatalog.resolve(ok(catalog)));
  check(catalogReads === 6 && imageReads === 6, 'A full change must leave the pending catalog follow-up intact');
  await act(async () => { emit('catalog'); emit('catalog'); });
  check(catalogReads === 7, 'A pending catalog read must coalesce');
  await act(async () => tree.unmount());
  await act(async () => lateCatalog.resolve(ok(catalog)));
  check(listener === undefined, 'Unmount must unsubscribe');
  check(catalogReads === 7 && imageReads === 6, 'Unmount must discard pending follow-up reads');

  const picker = createRoot(document.getElementById('root'));
  const actions = [], failures = [];
  const runAction = async (_, fn) => {
    try { return await fn(); }
    catch (error) { failures.push(error.code); return null; }
  };
  const mount = visible => picker.render(<I18nProvider language="en"><ScreenshotToolsPanel visible={visible} runAction={runAction} /></I18nProvider>);
  const users = ['11', '22', '33'].map((id, i) => ({ id, steamId: String(76561197960265728n + BigInt(id)), displayName: 'Player ' + id, mostRecent: i === 0, nameSource: 'loginusers' }));
  const local = { ...catalog, steamRunning: false, users, refreshedAt: '2026-07-30T00:00:00Z' };
  const first = deferred(), delayed = deferred();
  let detect = () => first.promise, galleryInput, queued, probes = 0;
  const select = () => document.querySelector('#screenshot-user');
  const focus = () => window.dispatchEvent(new Event('focus'));
  const click = async selector => act(async () => {
    const button = document.querySelector(selector);
    check(button && !button.disabled, 'Expected enabled control ' + selector);
    button.click();
  });
  const mode = name => '.screenshot-mode-choice input[value="' + name + '"]';
  const enterLocal = () => click(mode('local-account'));
  const enterLive = () => click(mode('current-account'));
  const failed = code => ({ ok: false, error: { code, message: 'Synthetic error' } });
  let otherGame = false;
  const queueFromLibrary = async id => {
    await click('[data-library-user="' + id + '"]');
    check(galleryInput.userId === id && document.querySelector('dialog[open]'), 'Open the requested library in one click');
    await click('dialog article input');
    await click('dialog footer button.primary');
    check(queued.userId === id && queued.ids[0] === 'opaque', 'Queue the selected source screenshot');
    check(!document.querySelector('dialog') && document.body.textContent.includes('other.jpg') && document.body.textContent.includes('AppID 730'), 'Queue must set the game and return to the tool');
  };
  const submit = async (expectedMode, expectedUser) => {
    const count = actions.length;
    await click('.screenshot-prepare');
    const confirmation = document.querySelector('.screenshot-confirm').textContent;
    check(expectedUser ? confirmation.includes('ID ' + expectedUser)
      : confirmation.includes('Current Steam session') && !confirmation.includes('Player '), 'Confirm the actual destination');
    check(actions.length === count, 'Do not import before confirmation');
    await click('.screenshot-confirm .primary');
    const input = actions[count];
    check(actions.length === count + 1 && input.mode === expectedMode && input.userId === expectedUser && input.restartSteam === false,
      'Submit only to the confirmed destination without restarting Steam');
    check(input.appId === '730' && input.imageIds.length === 1 && input.imageIds[0] === 'other.jpg', 'Submit only the intended game and image');
  };
  window.steamCommenter = {
    ...window.steamCommenter,
    getScreenshotImages: async () => ok([]),
    getScreenshotCatalog: async () => ok({ ...local }),
    currentScreenshotUser: async revision => { probes++; check(revision === local.refreshedAt, 'Wrong revision'); return detect(); },
    listScreenshotLibrary: async input => {
      galleryInput = input;
      return ok({ page: 0, total: 1, truncated: false, games: [{appId:'730',count:1}],
        items: [{ id: 'opaque', appId:'730', name:'other.jpg', takenAt:local.refreshedAt, previewUrl:null }] });
    },
    queueLibraryScreenshots: async input => { queued = input; return ok([image('other.jpg')]); },
    prepareScreenshots: async input => {
      actions.push(input);
      if (otherGame && input.mode === 'current-account') return failed('SCREENSHOT_OTHER_GAME_RUNNING');
      return ok({ imported: 1, files: [], completedImageIds: input.imageIds,
        ...(input.mode === 'current-account' ? { method: 'steam-api', backupPath: null, vdfPath: '' }
          : { method: 'index', activation: 'after-steam-refresh', backupPath: 'fixture.bak', vdfPath: 'screenshots.vdf' }) });
    }
  };
  await act(async () => mount(true));
  check(document.querySelector(mode('current-account')).checked && !select() && probes === 0, 'The default Steam session does not probe for a local account');
  await enterLocal();
  check(select() && probes === 1, 'Offer local account selection and probe only for a default');
  await act(async () => first.resolve(ok('22')));
  check(select().value === '22' && select().selectedOptions[0].textContent.includes('Signed in'), 'Live account must beat MostRecent');
  await act(async () => emit('catalog'));
  check(probes === 1 && select().value === '22', 'Name enrichment must not start more Steam processes');
  detect = () => delayed.promise;
  await act(async () => focus());
  detect = async () => ok('33');
  await act(async () => focus());
  await act(async () => delayed.resolve(ok('11')));
  check(select().value === '33', 'A late focus response must not undo a newer one');
  detect = async () => ok(null);
  await act(async () => focus());
  check(select().value === '11' && !select().selectedOptions[0].textContent.includes('Signed in'), 'Unknown client uses MostRecent without an active badge');
  detect = async () => ok('22');
  await act(async () => mount(false));
  await act(async () => focus());
  check(probes === 4, 'Do not probe Steam while hidden');
  await act(async () => mount(true));
  check(select().value === '22', 'Re-entering must refresh the active user');
  await queueFromLibrary('11');
  check(select().value === '22', 'Opening another library must not retarget local import');
  detect = async () => ok('33');
  await act(async () => focus());
  check(select().value === '22', 'Do not retarget a draft on client change');
  check(!document.querySelector('.screenshot-prepare').disabled, 'The active client must not block a different local target');
  await act(async () => { select().value = '11'; select().dispatchEvent(new Event('change', {bubbles:true})); });
  await act(async () => { local.refreshedAt = '2026-07-30T01:00:00Z'; emit('catalog'); });
  check(select().value === '11', 'Manual selection must survive refresh');
  const localProbes = probes;
  await enterLive();
  check(!select() && !document.querySelector('[data-library-user] span'), 'Hide the local selection and signed-in hint for the Steam session');
  await submit('current-account', '');
  check(!failures.length && document.querySelector('.screenshot-empty'), 'A stale offline catalog and mismatched last target cannot veto a live import');

  // If all account hints disappear, a queued image must still submit to the running session.
  detect = async () => failed('SCREENSHOT_ACTIVE_USER_UNAVAILABLE');
  await act(async () => focus());
  await queueFromLibrary('22');
  local.users = [];
  await act(async () => emit('catalog'));
  check(!document.querySelector('[data-library-user]'), 'Synthetic account list is now empty');
  await submit('current-account', '');
  check(!failures.length && document.querySelector('.screenshot-empty'), 'No local accounts should be needed to transfer a queued image');

  // A different running game requires a deliberate choice of local import.
  local.users = users.map(user => ({ ...user, mostRecent: false }));
  local.steamRunning = true;
  local.refreshedAt = '2026-07-30T02:00:00Z';
  await act(async () => emit('catalog'));
  await queueFromLibrary('33');
  otherGame = true;
  await submit('current-account', '');
  check(failures.length === 1 && failures[0] === 'SCREENSHOT_OTHER_GAME_RUNNING', 'Other-game response must be surfaced');
  check(document.querySelector(mode('current-account')).checked && document.querySelector('.screenshot-alert')?.textContent.includes('Mode 2'),
    'Explain the manual alternative and keep Mode 1 selected');
  check(probes === localProbes, 'Session imports, focus changes and library browsing must not read local account hints');
  await enterLocal();
  check(probes > localProbes && !document.querySelector('.screenshot-restart-choice'), 'Only local mode reads an optional hint, without automatic restart');
  await act(async () => { select().value = '22'; select().dispatchEvent(new Event('change', {bubbles:true})); });
  await submit('local-account', '22');
  check(failures.length === 1 && document.querySelector('.screenshot-empty') && document.querySelector('.screenshot-result')?.textContent.includes('fixture.bak'),
    'A failed account hint must allow the selected local library and display its backup path');
  await act(async () => picker.unmount());
  return { catalogReads, imageReads, submissions: actions.length };
};
`, resolveDir: resolve('.'), loader: 'tsx' }, outfile: join(directory, 'renderer.js'), bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"development"' }, logLevel: 'silent' })
    await writeFile(join(directory, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script src="renderer.js"></script></body></html>')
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
  window = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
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
    expect(JSON.parse(await readFile(resultPath, 'utf8'))).toEqual({ catalogReads: 7, imageReads: 6, submissions: 4, externalRequests: 0 })
  } finally {
    if (dirname(directory) !== temporary || !basename(directory).startsWith('xiaolan-screenshot-refresh-ui-') || await realpath(directory) !== directory) throw new Error('Unsafe screenshot fixture cleanup boundary')
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}, 60_000)
