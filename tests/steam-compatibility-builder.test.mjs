import { generateKeyPairSync, verify } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join, basename, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { buildSteamCompatibility } from '../scripts/build-steam-compatibility.mjs'

const directories = []
afterEach(async () => {
  const root = await realpath(tmpdir())
  for (const path of directories.splice(0)) { expect(dirname(await realpath(path))).toBe(root); expect(basename(path).startsWith('steam-compat-builder-')).toBe(true); await rm(path, { recursive: true, force: true }) }
})
async function fixture() {
  const root = await realpath(await mkdtemp(join(await realpath(tmpdir()), 'steam-compat-builder-'))); directories.push(root)
  await mkdir(join(root, 'src/shared'), { recursive: true })
  const keys = generateKeyPairSync('ed25519'), publicKey = keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  await writeFile(join(root, 'src/shared/update-public-key.ts'), `export const UPDATE_KEY_ID = 'xiaolan-updates-2026-v1'\nexport const UPDATE_PUBLIC_KEY = '${publicKey}'\n`)
  const methods = Object.fromEntries([['CreatePipe', 0], ['ReleasePipe', 1], ['ConnectUser', 2], ['ReleaseUser', 4], ['GetUser', 5], ['LoggedOn', 1], ['SteamId', 2]].map(([key, slot], index) => [key, { vtableRva: ['LoggedOn', 'SteamId'].includes(key) ? 0x2000 : 0x1000, slot, functionRva: 0x10000 + index * 16 }]))
  const input = join(root, 'catalog.json'), output = join(root, 'signed.json'), keyFile = join(root, 'synthetic.key')
  await writeFile(input, JSON.stringify({ schema: 1, revision: 1, publishedAt: '2026-11-14T00:00:00.000Z', minToolboxVersion: '0.19.0', profiles: [{ sha256: '1'.repeat(64), fileVersion: '11.23.65.88', architecture: 'x64', abi: 'steam-public-v1', capabilities: ['identity'], methods, exports: { Steam_ReleaseThreadLocalMemory: 0x20000 } }] }))
  await writeFile(keyFile, keys.privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 })
  return { root, input, output, keyFile, keys }
}
describe('compatibility data-only signer with synthetic keys', () => {
  it('validates the catalog, pins the signer, and writes only the signed data envelope', async () => {
    const f = await fixture()
    const result = await buildSteamCompatibility({ root: f.root, input: f.input, output: f.output, keyFile: f.keyFile, privateKeyPem: undefined })
    const signed = JSON.parse(await readFile(f.output, 'utf8'))
    expect(Object.keys(signed).sort()).toEqual(['keyId', 'payload', 'schema', 'signature'])
    expect(verify(null, Buffer.from(signed.payload, 'base64'), f.keys.publicKey, Buffer.from(signed.signature, 'base64'))).toBe(true)
    expect(result).toMatchObject({ revision: 1, profiles: 1 })
    expect(JSON.stringify(signed)).not.toContain('PRIVATE KEY')
  })
  it('rejects a different private key and rejects duplicate catalog keys', async () => {
    const f = await fixture(), other = generateKeyPairSync('ed25519')
    await expect(buildSteamCompatibility({ root: f.root, input: f.input, output: f.output, privateKeyPem: other.privateKey.export({ format: 'pem', type: 'pkcs8' }) })).rejects.toThrow('does not match')
    const text = await readFile(f.input, 'utf8'); await writeFile(f.input, text.replace('"revision":1', '"revision":1,"revision":2'))
    await expect(buildSteamCompatibility({ root: f.root, input: f.input, output: f.output, keyFile: f.keyFile, privateKeyPem: undefined })).rejects.toThrow('compat.invalid')
  })
  it('will not overwrite input catalogs, signing keys, pinned source or release-key directories', async () => {
    const f = await fixture()
    const originalKey = await readFile(f.keyFile, 'utf8'), originalCatalog = await readFile(f.input, 'utf8')
    for (const output of [f.input, f.keyFile, join(f.root, 'src/shared/update-public-key.ts'), join(f.root, '.release-keys', 'accidental.json')]) {
      await expect(buildSteamCompatibility({ root: f.root, input: f.input, output, keyFile: f.keyFile, privateKeyPem: undefined })).rejects.toThrow('overlaps protected')
    }
    expect(await readFile(f.keyFile, 'utf8')).toBe(originalKey)
    expect(await readFile(f.input, 'utf8')).toBe(originalCatalog)
  })
})
