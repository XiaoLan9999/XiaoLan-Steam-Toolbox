import { execFile } from 'node:child_process'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { expect, it } from 'vitest'

it('uses account quick actions and double-click switching without real Steam or confirmation dialogs', async () => {
  const temporary = await realpath(tmpdir())
  const directory = await realpath(await mkdtemp(join(temporary, 'xiaolan-cache-switch-ui-test-')))
  try {
    const resultPath = join(directory, 'result.json'), script = join(directory, 'fixture.cjs')
    await build({ stdin: { contents: String.raw`
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { SteamCachedAccountsPanel } from './src/renderer/src/components/SteamCachedAccountsPanel';
import { I18nProvider } from './src/renderer/src/i18n';
import './src/renderer/src/styles.css';
import './src/renderer/src/theme.css';
window.IS_REACT_ACT_ENVIRONMENT = true;
const check = (value, message) => { if (!value) throw new Error(message); };
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const accounts = [
  { steamId: '76561198000000001', accountName: 'fixture-first', displayName: 'First fixture', remembered: true, mostRecent: true, lastLoginAt: null },
  { steamId: '76561198000000002', accountName: 'fixture-second', displayName: 'Second fixture', remembered: true, mostRecent: false, lastLoginAt: null }
];
const snapshot = revision => ({ revision, accounts, steamPath: 'D:/SyntheticSteam', steamRunning: true, busy: false, status: 'idle', error: null });
window.exercise = async () => {
  let combinations = 0, totalSwitches = 0, totalQuickActions = 0, totalClientOpens = 0;
  window.confirm = () => { throw new Error('Unexpected confirmation dialog'); };
  for (const theme of ['light', 'dark']) for (const language of ['zh-CN', 'en']) {
    document.documentElement.dataset.theme = theme;
    document.documentElement.lang = language;
    let current = snapshot('revision-A'), reads = 0, pending, pendingFolder, opening;
    const switches = [], quickActions = [], opens = [];
    const api = {
      state: async () => { reads++; return structuredClone(current); },
      openClient: (...args) => { opens.push(args); opening = deferred(); return opening.promise; },
      switchAccount: input => { switches.push(input); pending = deferred(); return pending.promise; },
      action: input => {
        quickActions.push(input);
        if (input.action === 'userdata') { pendingFolder = deferred(); return pendingFolder.promise; }
        return Promise.resolve({ performed: true });
      }
    };
    const root = createRoot(document.getElementById('root'));
    await act(async () => root.render(<I18nProvider language={language}><SteamCachedAccountsPanel api={api} /></I18nProvider>));
    const card = index => document.querySelectorAll('.steam-account-select')[index];
    const double = async index => { await act(async () => {
      const button = card(index), target = button.querySelector('.steam-account-name');
      button.click(); button.click();
      target.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, button: 0, detail: 2 }));
      target.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, button: 0, detail: 2 }));
    }); };
    const switchButton = index => document.querySelectorAll('.steam-account-card-actions > .primary')[index];
    check(reads === 1 && switches.length === 0, 'Mount must only read the list once');
    check(document.querySelector('.steam-account-switch-help').tagName === 'DIV', 'Steam exit guidance must not be hidden in a disclosure');
    const fast = document.querySelectorAll('.steam-account-card')[1].querySelectorAll('.steam-account-quick');
    await act(async () => { fast[1].click(); fast[1].click(); });
    check(quickActions.length === 1 && quickActions[0].action === 'userdata' && quickActions[0].steamId === accounts[1].steamId, 'userdata must open once for the selected card');
    check(!fast[0].disabled && !switchButton(0).disabled, 'Opening the folder must not hold the card list busy');
    await act(async () => fast[0].click());
    check(quickActions.length === 2 && quickActions[1].action === 'copy-id' && quickActions[1].steamId === accounts[1].steamId, 'Clicking SteamID64 must copy the selected card');
    await act(async () => pendingFolder.resolve({ performed: true }));
    check(reads === 1 && switches.length === 0, 'Quick actions must not refresh or switch');
    await act(async () => card(1).click());
    check(card(1).getAttribute('aria-pressed') === 'true' && switches.length === 0, 'A single click must only select');
    await double(1);
    check(switches.length === 1 && switches[0].steamId === accounts[1].steamId && switches[0].revision === 'revision-A', 'Double-click must dispatch one switch');
    check(switchButton(0).disabled, 'Switch must remain single-flight');
    current = { ...snapshot('revision-B'), status: 'awaiting-login' };
    await act(async () => pending.resolve(structuredClone(current)));
    check(reads === 1 && !switchButton(0).disabled, 'Fresh completed snapshot must not add an expensive refresh');
    await double(0);
    check(switches.length === 2 && switches[1].revision === 'revision-B', 'Second switch must use returned revision without manual refresh');
    current = snapshot('revision-C');
    await act(async () => pending.reject({ code: 'STEAM_CACHE_CHANGED', message: 'SYNTHETIC_PRIVATE_RAW_ERROR' }));
    check(reads === 2 && switches.length === 2 && !document.body.textContent.includes('SYNTHETIC_PRIVATE'), 'Failure must refresh once without resending or leaking raw details');
    await double(1);
    check(switches.length === 3 && switches[2].revision === 'revision-C', 'Switch after failure must use refreshed revision');
    current = { ...snapshot('revision-D'), status: 'awaiting-login' };
    await act(async () => pending.resolve({ ...snapshot('legacy-busy'), busy: true, status: 'switching' }));
    check(reads === 3 && !switchButton(0).disabled, 'Legacy busy result must be refreshed automatically');
    await act(async () => {
      switchButton(0).click();
      check(switches.length === 4 && reads === 3, 'Switch must dispatch within the first click, without another read');
    });
    check(switches.length === 4 && switches[3].revision === 'revision-D', 'Explicit keyboard-accessible switch control must remain usable');
    check(document.querySelector('[role=status]')?.textContent.includes(language === 'en' ? 'Switching Steam accounts' : '正在切换 Steam 账号'), 'Switching must immediately replace the previous launch status');
    await act(async () => pending.resolve(structuredClone(current)));
    check(document.querySelectorAll('.steam-account-select')[0].getAttribute('aria-pressed') === 'true', 'Switching with a button must also select its account card');
    await act(async () => document.querySelectorAll('.steam-account-card')[1].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 400, clientY: 200 })));
    const offline = [...document.querySelectorAll('[role="menuitem"]')].find(node => node.textContent === (language === 'en' ? 'Start in offline mode' : '离线方式启动'));
    await act(async () => offline.click());
    check(switches.length === 5 && switches[4].steamId === accounts[1].steamId && switches[4].mode === 'offline', 'Offline context menu must use the same switch path');
    await act(async () => pending.resolve(structuredClone(current)));
    const buttonWithText = text => [...document.querySelectorAll('button')].find(button => button.textContent === text);
    const addText = language === 'en' ? 'Add account' : '新增账号';
    const refreshText = language === 'en' ? 'Refresh list' : '刷新列表';
    const guide = language === 'en' ? 'account chooser' : '账号选择页';
    check(!buttonWithText(addText).disabled && opens.length === 0, 'A populated account list must offer an explicit Add account action');
    check(document.documentElement.scrollWidth <= innerWidth, 'Populated cached-account layout overflow');
    const add = buttonWithText(addText);
    const warning = document.getElementById(add.getAttribute('aria-describedby'));
    check(warning && warning.offsetWidth && warning.offsetHeight && warning.textContent.includes(language === 'en' ? 'exit normally' : '正常退出'), 'Before adding an account, Steam exit guidance must be visible and linked to the button');
    check(switchButton(0).getAttribute('aria-describedby') === warning.id && warning.textContent.includes(language === 'en' ? 'Save your game' : '保存游戏进度'), 'Switch and Add must share a visible reminder to save game progress');
    check(document.body.textContent.includes(language === 'en' ? 'Confirm any prompts in Steam' : '请在客户端确认'), 'Users should know where to handle exit prompts');
    await act(async () => {
      add.click();
      check(opens.length === 1 && reads === 3, 'Add must dispatch within the first click, without another read');
      add.click();
    });
    check(opens.length === 1 && !opens[0].length && add.disabled && switchButton(0).disabled && buttonWithText(refreshText).disabled, 'Add must hold one restart and block conflicting operations');
    check(!document.body.textContent.includes(guide), 'Do not show sign-in steps before Steam launches');
    current = snapshot('after-failed-restart');
    await act(async () => opening.reject({ code: 'STEAM_CACHE_EXIT_UNCONFIRMED', message: 'SYNTHETIC_PRIVATE' }));
    check(document.querySelector('[role=alert]')?.textContent.includes(language === 'en' ? 'Exit Steam manually' : '手动退出 Steam'), 'An unconfirmed exit needs specific guidance');
    check(!add.disabled && !document.body.textContent.includes(guide) && !document.body.textContent.includes('SYNTHETIC_PRIVATE'), 'Failed restart must not show sign-in steps or raw errors');
    await act(async () => add.click());
    await act(async () => opening.resolve());
    check(opens.length === 2 && document.body.textContent.includes(guide) && !document.querySelector('[role=alert]'), 'Existing profiles can launch the Steam account chooser and retry safely');
    current = { ...snapshot('empty-cache'), accounts: [], steamRunning: false };
    await act(async () => buttonWithText(refreshText).click());
    check(!card(0) && !buttonWithText(addText).disabled, 'A new profile must expose the same Add account entry');
    const readsBeforeOpen = reads;
    await act(async () => buttonWithText(addText).click());
    check(!document.body.textContent.includes(guide), 'Retry cleared previous guidance');
    await act(async () => opening.resolve());
    check(opens.length === 3 && opens.every(args => !args.length) && reads === readsBeforeOpen && !card(0), 'Opening Steam must not invent a cached account');
    check(document.body.textContent.includes(guide), 'First sign-in must use the same Steam chooser');
    check(!document.querySelector('input[type="password"]'), 'Only the Steam client collects sign-in details');
    current = { ...snapshot('cache-after-manual-sign-in'), accounts: [{ ...accounts[0], steamId: '76561198000000003', accountName: 'fixture-added', displayName: 'New fixture' }] };
    await act(async () => buttonWithText(refreshText).click());
    check(card(0).textContent.includes('fixture-added') && !card(1), 'The new account must appear after refreshing the Steam cache');
    check(!document.body.textContent.includes(guide), 'New Steam identity cleared sign-in guidance');
    check(switches.length === 5 && quickActions.length === 2, 'Adding an account must not force a switch or act on another account');
    check(document.documentElement.scrollWidth <= innerWidth, 'Cached-account layout overflow');
    combinations++; totalSwitches += switches.length; totalQuickActions += quickActions.length; totalClientOpens += opens.length;
    await act(async () => root.unmount());
  }
  return { combinations, totalSwitches, totalQuickActions, totalClientOpens, realDom: true, realSteamAccess: false };
};
`, resolveDir: resolve('.'), loader: 'tsx' }, outfile: join(directory, 'renderer.js'), bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"development"' }, logLevel: 'silent' })
    await writeFile(join(directory, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="renderer.css"></head><body><div id="root"></div><script src="renderer.js"></script></body></html>')
    await writeFile(script, `
const { app, BrowserWindow, session } = require('electron');
const { writeFileSync } = require('node:fs');
app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.setPath('userData', ${JSON.stringify(join(directory, 'user-data'))});
app.setPath('sessionData', ${JSON.stringify(join(directory, 'session-data'))});
let window, requests = 0;
app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest((details, done) => {
    if (/^https?:|^wss?:/i.test(details.url)) { requests++; done({ cancel: true }); } else done({});
  });
  window = new BrowserWindow({ show: false, width: 1040, height: 800, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
  await window.loadFile(${JSON.stringify(join(directory, 'index.html'))});
  const result = await window.webContents.executeJavaScript('window.exercise()');
  if (requests) throw new Error('Offline fixture attempted network access');
  writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({ ...result, externalRequests: requests }));
  window.destroy(); app.quit();
}).catch(error => { writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({ failure: error.stack || String(error), requests })); if (window && !window.isDestroyed()) window.destroy(); app.exit(1); });
`)
    const require = createRequire(import.meta.url), env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: 'true' }
    delete env.ELECTRON_RUN_AS_NODE
    try { await promisify(execFile)(require('electron') as string, [script], { cwd: directory, env, windowsHide: true, timeout: 45_000, maxBuffer: 1_048_576 }) }
    catch (error) { throw new Error(`${await readFile(resultPath, 'utf8').catch(() => 'No fixture result')}\n${String(error)}`) }
    expect(JSON.parse(await readFile(resultPath, 'utf8'))).toEqual({ combinations: 4, totalSwitches: 20, totalQuickActions: 8, totalClientOpens: 12, realDom: true, realSteamAccess: false, externalRequests: 0 })
  } finally {
    if (dirname(directory) !== temporary || !basename(directory).startsWith('xiaolan-cache-switch-ui-test-') || await realpath(directory) !== directory) throw new Error('Unsafe cached-account fixture cleanup boundary')
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}, 60_000)
