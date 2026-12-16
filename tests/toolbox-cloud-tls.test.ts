import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { requestToolboxCloud } from '../src/main/toolbox-cloud-request'
import { readSyncJson } from '../src/main/services/list-sync-client'

it('limits the private CA to the exact packaged HTTPS origin and v2 routes while requiring standard certificate chain and IP SAN checks', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'toolbox-cloud-tls-'))
  const gitOpenSsl = join(process.env.ProgramFiles ?? 'C:/Program Files', 'Git', 'usr', 'bin', 'openssl.exe')
  const executable = process.platform === 'win32' && existsSync(gitOpenSsl) ? gitOpenSsl : 'openssl'
  const run = (...args: string[]) => execFileSync(executable, args, { cwd: directory, stdio: 'pipe', windowsHide: true })
  const read = (file: string) => readFileSync(join(directory, file), 'utf8')
  try {
    for (const name of ['root', 'other-root']) {
      run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=' + name,
        '-keyout', name + '.key', '-out', name + '.pem', '-addext', 'basicConstraints=critical,CA:TRUE')
    }
    run('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=toolbox-test',
      '-keyout', 'server.key', '-out', 'server.csr')
    const caPem = read('root.pem')
    for (const [name, san] of [['right', 'IP:127.0.0.1'], ['wrong-name', 'DNS:toolbox.fixture.invalid']] as const) {
      writeFileSync(join(directory, 'ext.cnf'), 'basicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\nsubjectAltName=' + san)
      run('x509', '-req', '-in', 'server.csr', '-CA', 'root.pem', '-CAkey', 'root.key', '-CAcreateserial',
        '-days', '1', '-extfile', 'ext.cnf', '-out', 'server.pem')
      const received: string[] = []
      const server = createServer({ key: read('server.key'), cert: read('server.pem') }, (req, res) => {
        received.push(req.url!)
        if (req.url === '/v2/redirect') res.writeHead(307, { Location: '/v2/unexpected' }).end()
        else if (req.url === '/v2/stall') res.writeHead(200, { 'Content-Type': 'application/json' }).write('[')
        else if (req.url === '/v2/too-large') res.writeHead(200, { 'Content-Type': 'application/json' }).end('x'.repeat(2048))
        else res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"version":1}')
      })
      await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
      const origin = 'https://127.0.0.1:' + (server.address() as AddressInfo).port
      const options = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"fixture":true}' }
      const url = new URL('/v2/auth/login', origin)
      try {
        if (name === 'wrong-name') {
          await expect(requestToolboxCloud(url, options, { origin, caPem })).rejects.toMatchObject({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' })
          expect(received).toEqual([])
          continue
        }
        await expect(requestToolboxCloud(url, options, { origin, caPem: read('other-root.pem') })).rejects.toThrow()
        expect(received).toEqual([])
        expect(await readSyncJson(await requestToolboxCloud(url, options, { origin, caPem }))).toEqual({ version: 1 })
        await expect(requestToolboxCloud(new URL('/v2/redirect', origin), options, { origin, caPem })).rejects.toThrow()
        expect(received).toEqual(['/v2/auth/login', '/v2/redirect'])
        const large = await requestToolboxCloud(new URL('/v2/too-large', origin), options, { origin, caPem })
        await expect(readSyncJson(large, 100)).rejects.toMatchObject({ code: 'listSync.error.tooLarge' })
        await large.body?.cancel()
        const stop = new AbortController()
        const stalled = await requestToolboxCloud(new URL('/v2/stall', origin), { ...options, signal: stop.signal }, { origin, caPem })
        const reading = readSyncJson(stalled)
        stop.abort()
        await expect(reading).rejects.toMatchObject({ code: 'listSync.error.connection' })
        const publicFetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
        vi.stubGlobal('fetch', publicFetch)
        for (const [route, deployment] of [[url, { origin }], [new URL('/v1/lists/1', origin), { origin, caPem }],
          [new URL('https://other.invalid/v2/settings'), { origin, caPem }]] as const) {
          expect((await requestToolboxCloud(route, options, deployment)).status).toBe(204)
        }
        expect(publicFetch).toHaveBeenCalledTimes(3)
      } finally {
        vi.unstubAllGlobals()
        server.closeAllConnections()
        await new Promise<void>(resolve => server.close(() => resolve()))
      }
    }
  } finally { rmSync(directory, { recursive: true, force: true }) }
}, 15_000)
