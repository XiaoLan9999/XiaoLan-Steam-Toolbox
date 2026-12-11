import { execFile } from 'node:child_process'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { expect, it } from 'vitest'

it('registers independently, requires deliberate Steam links, and isolates sync controls across identities', async () => {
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
  const steamA = { id: 'local-a', steamId: '76561198000000001', displayName: 'Fixture A', avatarUrl: '',
    sessionState: 'authenticated', statusCheckState: 'verified' }
  const steamB = { ...steamA, id: 'local-b', steamId: '76561198000000002', displayName: 'Fixture B' }
  let session = empty, phase = '', linked = false, auto = false, expectConflict = false
  let rejectBind = false, sessionNumber = 0
  const linksByUser = new Map()
  const links = () => linksByUser.get(session.username) ?? []
  const calls = [], linkChanges = [], logins = []
  const check = (value, label) => { if (!value) throw Error(label) }
  const settings = { version: 1, theme: 'dark', language: 'en', windowCloseMode: 'tray', energySavingEnabled: true }
  const api = {
    state: async () => ok(session),
    authenticate: async (mode, input) => {
      calls.push(['auth', mode, input.origin, input.username, input.useCloudSettings])
      session = { ...empty, origin: input.origin, username: input.username, sessionId: 'fixture-' + ++sessionNumber, remembered: false }
      return ok(session)
    },
    logout: async () => { session = empty; linked = false; auto = false; return ok(session) },
    steamLinks: async id => {
      check(id && id === session.sessionId, 'wrong session fetching links')
      return ok({ links: links() })
    },
    bindSteam: async (id, accountId) => {
      linkChanges.push(['bind', id, accountId])
      if (rejectBind) return { ok: false, error: { code: 'CLOUD_LINK_UNVERIFIED', message: 'private-link-error' } }
      const account = [steamA, steamB].find(item => item.id === accountId)
      linksByUser.set(session.username, [...links(), { steamId: account.steamId, linkedAt: '2026-01-01T00:00:00.000Z' }])
      return ok({ links: links() })
    },
    unbindSteam: async (id, steamId) => {
      linkChanges.push(['unbind', id, steamId])
      linksByUser.set(session.username, links().filter(item => item.steamId !== steamId))
      return ok({ links: links() })
    },
    status: async target => ok({ linked: target.kind === 'settings' && linked, auto: target.kind === 'settings' && auto,
      saving: false, error: null }),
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
    onSteamLogin={target => logins.push(target?.id)} disabled={false} onBusy={() => {}}
    runAction={async (_label, action) => action()} /></I18nProvider>))
  const button = name => [...document.querySelectorAll('button')].find(e => e.textContent === name)
  const click = name => act(async () => { const e = button(name); if (!e || e.disabled) throw Error(name); e.click() })
  const control = name => document.querySelector('[data-action="' + name + '"]')
  const choose = name => act(async () => { const e = control(name); if (!e || e.matches(':disabled')) throw Error(name); e.click() })
  const input = (selector, value) => act(async () => {
    const element = document.querySelector(selector)
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(element, value)
    element.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await render(undefined)
  check(document.querySelector('#cloud-use-settings').checked, 'default cloud preferences missing')
  await click('Register')
  await act(async () => document.querySelector('#cloud-origin').closest('details').querySelector('summary').click())
  await input('#cloud-password', 'fixture-before-change')
  await input('#cloud-confirm', 'fixture-before-change')
  await input('#cloud-origin', 'https://sync.example.test')
  check(!document.querySelector('#cloud-password').value && !document.querySelector('#cloud-confirm').value, 'old password survived server change')
  await input('#cloud-username', 'fixture-user')
  await input('#cloud-password', 'fixture-after-change')
  await input('#cloud-confirm', 'fixture-mismatched')
  await act(async () => button('Create toolbox account').click())
  check(!calls.length && !document.querySelector('.cloud-account-name'), 'mismatched passwords reached registration')
  await input('#cloud-password', 'fixture-after-change')
  await input('#cloud-confirm', 'fixture-after-change')
  await click('Create toolbox account')
  check(document.querySelector('.cloud-account-name')?.textContent === 'fixture-user', 'not registered')
  check(calls.length === 1 && calls[0][1] === 'register' && calls[0][4] === true, 'missing registration preference choice')
  check(!button('Save settings to cloud') && !button('Preview cloud lists'), 'premature upload or Steam controls')
  await choose('login-steam')
  check(logins.length === 1 && logins[0] === undefined && !linkChanges.length, 'registration required or linked a Steam account')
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
  const callsBeforeLink = calls.length
  await render({ ...steamA, sessionState: 'expired' })
  check(!control('bind-steam') && !button('Preview cloud lists'), 'expired Steam session allowed binding')
  await choose('login-steam')
  check(logins.at(-1) === steamA.id, 'Steam login did not target the expired account')
  await render(steamA)
  await choose('bind-steam')
  check(control('confirm-bind') && document.body.textContent.includes(steamA.steamId), 'missing binding identity')
  await choose('cancel-link')
  await choose('bind-steam')
  await render(steamB)
  check(!control('confirm-bind') && !linkChanges.length, 'previous account binding survived a switch')
  await render(steamA)
  rejectBind = true
  await choose('bind-steam')
  await choose('confirm-bind')
  check(linkChanges.length === 1 && !button('Preview cloud lists') && !document.body.textContent.includes('private-link-error'),
    'failed verification unlocked lists or exposed service text')
  rejectBind = false
  await click('Refresh')
  await choose('bind-steam')
  await choose('confirm-bind')
  const [bind, cloudId, localId] = linkChanges.at(-1)
  check(linkChanges.length === 2 && bind === 'bind' && cloudId === session.sessionId && localId === steamA.id, 'wrong binding target')
  check(calls.length === callsBeforeLink && !button('Merge lists into cloud'), 'binding implicitly transferred list data')
  await click('Preview cloud lists')
  check(calls.at(-1)[2] === 'local-a', 'wrong list owner')
  check(document.body.textContent.includes('A download will remove locally: 0 blacklist entries, 0 groups, 2 memberships'), 'missing removal preview')
  await render(steamB)
  check(!button('Preview cloud lists') && !button('Merge lists into cloud'), 'Steam switch kept old list controls')
  await render({ ...steamA, sessionState: 'expired' })
  check(control('unbind-steam') && !control('bind-steam'), 'expired session lost its existing link')
  await choose('login-steam')
  check(logins.length === 3 && logins.at(-1) === steamA.id && linkChanges.length === 2, 'relogin changed the existing Steam link')
  await render(steamA)
  check(!button('Merge lists into cloud'), 'return to Steam account reused an old preview')
  await choose('unbind-steam')
  await choose('cancel-link')
  check(linkChanges.length === 2 && button('Preview cloud lists'), 'cancelled unlink removed the link')
  await choose('unbind-steam')
  await choose('confirm-unbind')
  const [unbind, unlinkId, owner] = linkChanges.at(-1)
  check(linkChanges.length === 3 && unbind === 'unbind' && unlinkId === session.sessionId && owner === steamA.steamId, 'wrong unlink target')
  check(!document.querySelector('[data-cloud-kind=lists]') && button('Preview cloud settings'), 'unlink affected wrong cloud controls')
  await choose('bind-steam')
  await choose('confirm-bind')
  await click('Sign out')
  check(!document.querySelector('[data-cloud-kind]') && !document.querySelector('.cloud-account-name'), 'signed-out data visible')
  await act(async () => document.querySelector('#cloud-use-settings').click())
  await input('#cloud-username', 'fixture-other-user')
  await input('#cloud-password', 'fixture-returning')
  await click('Sign in')
  check(calls.at(-1)[1] === 'login' && calls.at(-1)[4] === false, 'sign-in ignored preference opt-out')
  check(control('bind-steam') && !button('Preview cloud lists'), 'different toolbox account inherited the Steam link')
  await click('Sign out')
  await input('#cloud-username', 'fixture-user')
  await input('#cloud-password', 'fixture-after-change')
  await click('Sign in')
  check(button('Preview cloud lists') && !button('Merge lists into cloud') && linkChanges.length === 4, 'existing link failed to restore cleanly')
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
