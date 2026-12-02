import { execFile } from 'node:child_process'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { expect, it } from 'vitest'

it('keeps compatibility checks manual, single-flight and honest in a real isolated bilingual themed renderer', async () => {
  const temporary = await realpath(tmpdir())
  const directory = await realpath(await mkdtemp(join(temporary, 'xiaolan-compatibility-panel-test-')))
  try {
    const output = join(directory, 'result.json'), script = join(directory, 'fixture.cjs')
    await build({ stdin: { contents: String.raw`
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { SteamCompatibilityPanel } from './src/renderer/src/components/SteamCompatibilityPanel';
import { I18nProvider } from './src/renderer/src/i18n';
import './src/renderer/src/styles.css';
import './src/renderer/src/theme.css';
window.IS_REACT_ACT_ENVIRONMENT = true;
const check = (value, message) => { if (!value) throw new Error(message); };
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const blank = () => ({ phase: 'idle', revision: null, checkedAt: null, sourceRouteId: null, error: null,
  cachePath: 'C:\\PRIVATE_CACHE_PATH\\DO_NOT_DISPLAY', accountName: 'PRIVATE_ACCOUNT_NAME',
  profiles: [{ sha256: 'a'.repeat(64), fileVersion: '11.23.65.88', capabilities: ['presence','identity','screenshots'] }] });
let root, state, language, response, requests = 0, stateCalls = 0, actionMode = 'normal';
const bridge = { state: async () => { stateCalls++; return { ok: true, data: state }; },
  check: async () => { requests++; return response.promise; } };
window.steamCommenter = { steamCompatibility: bridge };
const paint = async patch => {
  state = { ...state, ...patch };
  await act(async () => root.render(<I18nProvider language={language}><div className="settings-modal">
    <SteamCompatibilityPanel state={state} runAction={async (_label, action) => actionMode === 'cancel' ? null : action()} />
  </div></I18nProvider>));
};
const click = async node => { check(node, 'Missing compatibility control'); await act(async () => node.click()); };
const button = () => document.querySelector('.steam-compatibility-actions button');
const html = () => document.body.textContent;
window.exercise = async () => {
  const observations = [];
  for (const theme of ['light','dark']) for (language of ['zh-CN','en']) {
    document.documentElement.dataset.theme = theme;
    document.documentElement.lang = language;
    root = createRoot(document.getElementById('root'));
    state = blank(); actionMode = 'normal'; window.steamCommenter = { steamCompatibility: bridge };
    const started = requests;
    await paint({});
    const panel = document.querySelector('.steam-compatibility-panel');
    check(requests === started && stateCalls === 0, 'Opening compatibility settings must not dispatch or poll');
    check(!html().includes('PRIVATE_CACHE_PATH') && !html().includes('PRIVATE_ACCOUNT_NAME'), 'Unrelated private fields leaked');
    const details = panel.querySelector('details'), item = details.querySelector('li');
    check(!details.open && !item.checkVisibility(), 'Compatibility versions must start folded');
    await click(details.querySelector('summary'));
    check(details.open && item.checkVisibility() && item.textContent.includes('11.23.65.88'), 'Profile details did not expand');
    response = deferred();
    await act(async () => { button().click(); button().click(); });
    check(requests === started + 1 && button().disabled, 'Compatibility checks are not single-flight');
    await paint({ phase: 'checking' });
    await act(async () => response.resolve({ ok: true, data: { ...blank(), phase: 'ready', revision: 2, checkedAt: '2026-11-15T01:02:03Z' } }));
    check(!button().disabled && html().includes('#2'), 'Manual result did not update after Main checking event');
    check(details.open, 'Check progress collapsed user-opened details');
    await paint({ phase: 'ready', revision: 2, checkedAt: '2026-11-15T01:02:03Z' });
    response = deferred(); await click(button());
    await act(async () => response.resolve({ ok: false, error: { code: 'compat.signature', message: 'SECRET_COOKIE C:\\PRIVATE_CACHE_PATH\\secret.json' } }));
    check(!!panel.querySelector('[role="alert"]') && !html().includes('SECRET_COOKIE') && !html().includes('PRIVATE_CACHE_PATH'), 'Signature error not handled safely');
    check(html().includes('11.23.65.88'), 'A failed fetch hid existing profile metadata');
    actionMode = 'cancel'; await click(button());
    check(html().includes(language === 'en' ? 'did not confirm completion' : '未确认完成'), 'Cancelled operation falsely claimed success');
    window.steamCommenter = {}; await paint({ phase: 'idle', revision: null });
    check(button().disabled && html().includes(language === 'en' ? 'bridge is unavailable' : '连接未就绪'), 'Missing bridge must be visible and disabled');
    const color = getComputedStyle(panel).color;
    check(color === (theme === 'dark' ? 'rgb(224, 237, 245)' : 'rgb(45, 65, 77)'), 'Compatibility text did not follow theme');
    check(document.documentElement.scrollWidth <= innerWidth && panel.scrollWidth <= panel.clientWidth, 'Compatibility layout overflow');
    observations.push({ theme, language, color });
    await act(async () => root.unmount());
  }
  return { combinations: observations.length, checks: requests, stateCalls, observedThemes: [...new Set(observations.map(item => item.color))], realDom: true };
};
`, resolveDir: resolve('.'), loader: 'tsx' }, outfile: join(directory, 'renderer.js'), bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"development"' }, logLevel: 'silent' })
    await writeFile(join(directory, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="renderer.css"></head><body><div id="root"></div><script src="renderer.js"></script></body></html>')
    await writeFile(script, `
const { app, BrowserWindow, session } = require('electron');
const { writeFileSync } = require('node:fs');
app.setPath('userData', ${JSON.stringify(join(directory, 'user-data'))});
app.setPath('sessionData', ${JSON.stringify(join(directory, 'session-data'))});
let window, requests = 0;
app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest((details, done) => {
    if (/^https?:|^wss?:/i.test(details.url)) { requests++; done({ cancel: true }); } else done({});
  });
  window = new BrowserWindow({ show: false, focusable: false, skipTaskbar: true, width: 1040, height: 800,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
  await window.loadFile(${JSON.stringify(join(directory, 'index.html'))});
  const result = await window.webContents.executeJavaScript('window.exercise()');
  if (requests) throw new Error('Isolated compatibility fixture tried network access');
  writeFileSync(${JSON.stringify(output)}, JSON.stringify({ ...result, externalRequests: requests }));
  window.destroy(); app.quit();
}).catch(error => { writeFileSync(${JSON.stringify(output)}, JSON.stringify({ failure: error.stack || String(error), requests })); if (window && !window.isDestroyed()) window.destroy(); app.exit(1); });
`)
    const require = createRequire(import.meta.url)
    const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: 'true' }; delete env.ELECTRON_RUN_AS_NODE
    try { await promisify(execFile)(require('electron') as string, [script], { cwd: directory, env, windowsHide: true, timeout: 45_000, maxBuffer: 1_048_576 }) }
    catch (error) { throw new Error(`${await readFile(output, 'utf8').catch(() => 'No fixture result')}\n${String(error)}`) }
    expect(JSON.parse(await readFile(output, 'utf8'))).toEqual({ combinations: 4, checks: 8, stateCalls: 0,
      observedThemes: ['rgb(45, 65, 77)', 'rgb(224, 237, 245)'], realDom: true, externalRequests: 0 })
  } finally {
    if (dirname(directory) !== temporary || !basename(directory).startsWith('xiaolan-compatibility-panel-test-') || await realpath(directory) !== directory) throw new Error('Unsafe compatibility fixture cleanup boundary')
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}, 60_000)
