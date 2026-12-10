import { execFile } from 'node:child_process'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { expect, it } from 'vitest'

it('registers without Steam, previews before transfers, and clears cloud controls across identities', async () => {
  const temporary = await realpath(tmpdir())
  const dir = await realpath(await mkdtemp(join(temporary, 'xiaolan-toolbox-cloud-ui-')))
  try {
    await build({ stdin: { contents: `
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { ToolboxCloudPanel } from './src/renderer/src/components/ToolboxCloudPanel'
import { I18nProvider } from './src/renderer/src/i18n'
window.IS_REACT_ACT_ENVIRONMENT = true
window.runFixture = async () => {
  const root = createRoot(document.getElementById('root'))
  const ok = data => ({ ok: true, data })
  const empty = { origin: null, username: null, sessionId: null, expiresAt: null, remembered: false, defaultOrigin: 'http://127.0.0.1:47281' }
  let session = empty, phase = '', linked = false, auto = false, expectConflict = false
  const calls = []
  const settings = { version: 1, theme: 'dark', language: 'en', windowCloseMode: 'tray', energySavingEnabled: true }
  const api = {
    state: async () => ok(session),
    authenticate: async (mode, input) => {
      calls.push(['auth', mode, input.origin, input.username, input.useCloudSettings])
      session = { ...empty, origin: input.origin, username: input.username, sessionId: 'fixture-session', remembered: false }
      return ok(session)
    },
    logout: async () => { session = empty; linked = false; auto = false; return ok(session) },
    status: async () => ok({ linked, auto, saving: false, error: null }),
    inspect: async target => {
      calls.push(['inspect', target.kind, target.accountId])
      return ok({ revision: phase || null, settings, auto, removedMembers: target.kind === 'lists' ? 2 : 0 })
    },
    upload: async (target, revision) => {
      calls.push(['upload', target.kind, revision])
      if (expectConflict) return { ok: false, error: { code: 'CLOUD_PROFILE_CHANGED', message: 'private-response-text' } }
      linked = true; phase = 'updated'; return ok({ revision: phase, auto, settings })
    },
    auto: async (_target, enabled, revision) => {
      calls.push(['auto', enabled, revision]); auto = enabled; return ok({ revision, auto, settings })
    }
  }
  const render = async account => act(async () => root.render(<I18nProvider language="en"><ToolboxCloudPanel api={api} account={account}
    disabled={false} onBusy={() => {}} runAction={async (_label, action) => action()} /></I18nProvider>))
  const button = name => [...document.querySelectorAll('button')].find(e => e.textContent === name)
  const click = name => act(async () => { const e = button(name); if (!e || e.disabled) throw Error(name); e.click() })
  const input = (selector, value) => act(async () => {
    const element = document.querySelector(selector)
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(element, value)
    element.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const check = (value, label) => { if (!value) throw Error(label) }
  await render(undefined)
  check(document.querySelector('#cloud-use-settings').checked, 'default cloud preferences missing')
  await click('Register')
  await input('#cloud-password', 'fixture-before-change')
  await input('#cloud-origin', 'https://sync.example.test')
  check(document.querySelector('#cloud-password').value === '', 'old password survived server change')
  await input('#cloud-username', 'fixture-user')
  await input('#cloud-password', 'fixture-after-change')
  await click('Create toolbox account')
  check(document.querySelector('.cloud-account-name')?.textContent === 'fixture-user', 'not registered')
  check(calls.length === 1 && calls[0][1] === 'register' && calls[0][4] === true, 'missing registration preference choice')
  check(!button('Save settings to cloud') && !button('Preview cloud lists'), 'premature upload or Steam controls')
  await click('Preview cloud settings')
  check(!button('Apply cloud settings'), 'empty cloud was downloadable')
  await click('Save settings to cloud')
  check(calls.at(-1)[2] === null, 'initial upload lost absent condition')
  check(!button('Save settings to cloud'), 'successful transfer retained a consumed preview')
  await act(async () => document.querySelector('[data-cloud-kind=settings] input[type=checkbox]').click())
  check(calls.at(-1)[0] === 'auto' && calls.at(-1)[2] === 'updated', 'wrong auto scope')
  await click('Preview cloud settings')
  check(document.body.textContent.includes('energy saving on'), 'preference preview missing')
  expectConflict = true
  await click('Save settings to cloud')
  check(!button('Apply cloud settings') && !document.body.textContent.includes('private-response-text'), 'conflict left stale preview')
  await render({ id: 'local-a', steamId: '76561198000000001', displayName: 'A' })
  await click('Preview cloud lists')
  check(calls.at(-1)[2] === 'local-a', 'wrong list owner')
  check(document.body.textContent.includes('A download will remove locally: 0 blacklist entries, 0 groups, 2 memberships'), 'missing removal preview')
  await render({ id: 'local-b', steamId: '76561198000000002', displayName: 'B' })
  check(!button('Merge lists into cloud'), 'Steam switch kept old preview')
  await click('Sign out')
  check(!document.querySelector('[data-cloud-kind]') && !document.querySelector('.cloud-account-name'), 'signed-out data visible')
  await act(async () => document.querySelector('#cloud-use-settings').click())
  await input('#cloud-username', 'fixture-user')
  await input('#cloud-password', 'fixture-returning')
  await click('Sign in')
  check(calls.at(-1)[1] === 'login' && calls.at(-1)[4] === false, 'sign-in ignored preference opt-out')
  await act(async () => root.unmount())
  return true
}
`, resolveDir: resolve('.'), loader: 'tsx' }, outfile: join(dir, 'fixture.js'), bundle: true, platform: 'browser', format: 'iife',
      jsx: 'automatic', define: { 'process.env.NODE_ENV': '"development"' } })
    await writeFile(join(dir, 'index.html'), '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="fixture.js"></script>')
    await writeFile(join(dir, 'main.cjs'), `
const { app, BrowserWindow, session } = require('electron')
const { writeFileSync } = require('node:fs')
const { join } = require('node:path')
app.setPath('userData', join(__dirname, 'profile'))
app.setPath('sessionData', join(__dirname, 'session'))
app.whenReady().then(async () => {
  let requests = 0
  session.defaultSession.webRequest.onBeforeRequest((details, done) => {
    if (/^https?:|^wss?:/i.test(details.url)) { requests++; done({ cancel: true }) } else done({})
  })
  const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } })
  await win.loadFile(join(__dirname, 'index.html'))
  const ok = await win.webContents.executeJavaScript('window.runFixture()')
  writeFileSync(join(__dirname, 'result.json'), JSON.stringify({ ok, requests }))
  app.quit()
}).catch(error => { console.error(error.message); app.exit(1) })
`)
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    await promisify(execFile)(createRequire(import.meta.url)('electron') as string, [join(dir, 'main.cjs'), '--disable-gpu', '--disable-background-networking'],
      { cwd: dir, env, windowsHide: true, timeout: 30_000 })
    expect(JSON.parse(await readFile(join(dir, 'result.json'), 'utf8'))).toEqual({ ok: true, requests: 0 })
  } finally {
    if (dirname(dir) !== temporary || !basename(dir).startsWith('xiaolan-toolbox-cloud-ui-') || await realpath(dir) !== dir)
      throw new Error('Unsafe cloud UI fixture cleanup')
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}, 45_000)
