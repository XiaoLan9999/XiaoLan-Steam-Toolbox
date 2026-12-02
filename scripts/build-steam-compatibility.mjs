import { createHash, createPrivateKey, createPublicKey, randomUUID, sign } from 'node:crypto'
import { lstat, mkdir, open, readFile, realpath, rename, unlink } from 'node:fs/promises'
import { basename, dirname, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pathKey = path => process.platform === 'win32' ? path.toLowerCase() : path
async function canonical(path) {
  try { return await realpath(resolve(path)) }
  catch (error) { if (error?.code !== 'ENOENT') throw error; const parent = dirname(resolve(path)); if (parent === resolve(path)) throw error; return resolve(await canonical(parent), basename(path)) }
}

export async function buildSteamCompatibility({ root = projectRoot, input = resolve(root, 'resources/steam-compatibility/catalog.json'),
  output = resolve(root, 'dist/steam-compatibility.json'), keyFile, privateKeyPem = process.env.UPDATE_SIGNING_PRIVATE_KEY } = {}) {
  if (keyFile && privateKeyPem) throw new Error('Provide either UPDATE_SIGNING_PRIVATE_KEY or --key-file, not both')
  const pinnedSource = resolve(root, 'src/shared/update-public-key.ts')
  const destination = pathKey(await canonical(output))
  const protectedPaths = await Promise.all([input, keyFile, pinnedSource].filter(Boolean).map(async path => pathKey(await canonical(path))))
  if (protectedPaths.includes(destination) || destination.split(sep).some(part => part.toLowerCase() === '.release-keys')) throw new Error('Compatibility output overlaps protected signing inputs')
  const compilerOutput = resolve(projectRoot, 'out/compatibility-builder/validator.mjs')
  await build({ entryPoints: [resolve(projectRoot, 'src/main/steam-compatibility.ts')], outfile: compilerOutput,
    bundle: true, platform: 'node', format: 'esm', logLevel: 'silent' })
  const { parseSteamCompatibilityJson, validateSteamCompatibilityCatalog, STEAM_COMPATIBILITY_PAYLOAD_LIMIT } = await import(pathToFileURL(compilerOutput).href)
  const info = await lstat(input)
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size < 1 || info.size > STEAM_COMPATIBILITY_PAYLOAD_LIMIT) throw new Error('Compatibility catalog must be a bounded regular JSON file')
  const bytes = await readFile(input), after = await lstat(input)
  if (bytes.length !== info.size || after.ino !== info.ino || after.dev !== info.dev || after.size !== info.size || after.mtimeMs !== info.mtimeMs) throw new Error('Compatibility catalog changed while reading')
  const catalog = validateSteamCompatibilityCatalog(parseSteamCompatibilityJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes), STEAM_COMPATIBILITY_PAYLOAD_LIMIT))
  if (keyFile) {
    try {
      const stat = await lstat(keyFile)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size < 1 || stat.size > 16 * 1024) throw new Error()
      privateKeyPem = await readFile(keyFile, 'utf8')
    } catch { throw new Error('Could not read compatibility signing material') }
  }
  if (!privateKeyPem) throw new Error('Set UPDATE_SIGNING_PRIVATE_KEY or provide --key-file')
  let key
  try { key = createPrivateKey(privateKeyPem) } catch { throw new Error('Compatibility signing private key is invalid') }
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Compatibility signing key must use Ed25519')
  const source = await readFile(pinnedSource, 'utf8')
  const keyId = source.match(/^export const UPDATE_KEY_ID = '([^']+)'\s*$/m)?.[1]
  const publicKey = source.match(/^export const UPDATE_PUBLIC_KEY = '([A-Za-z0-9+/=]+)'\s*$/m)?.[1]
  if (!keyId || !publicKey) throw new Error('Pinned update signing constants are unavailable')
  if (createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64') !== publicKey) throw new Error('Compatibility signing key does not match the pinned public key')
  const payload = Buffer.from(JSON.stringify(catalog), 'utf8')
  const envelope = JSON.stringify({ schema: 1, keyId, payload: payload.toString('base64'), signature: sign(null, payload, key).toString('base64') }, null, 2) + '\n'
  await mkdir(dirname(output), { recursive: true })
  const temporary = `${output}.${randomUUID()}.tmp`
  try {
    const file = await open(temporary, 'wx', 0o600)
    try { await file.writeFile(envelope, 'utf8'); await file.sync() } finally { await file.close() }
    try {
      const old = await lstat(output)
      if (!old.isFile() || old.isSymbolicLink() || old.nlink !== 1) throw new Error('Compatibility output must be a regular file')
    } catch (error) { if (error?.code !== 'ENOENT') throw error }
    await rename(temporary, output)
  } finally { await unlink(temporary).catch(() => undefined) }
  return { revision: catalog.revision, profiles: catalog.profiles.length, bytes: Buffer.byteLength(envelope), sha256: createHash('sha256').update(envelope).digest('hex'), output }
}

function options(args) {
  const result = {}
  for (let index = 0; index < args.length; index++) {
    const flag = args[index]
    if (!['--input', '--output', '--key-file'].includes(flag) || !args[index + 1] || args[index + 1].startsWith('--')) throw new Error('Invalid compatibility builder argument')
    const key = flag === '--key-file' ? 'keyFile' : flag.slice(2)
    if (result[key]) throw new Error('Duplicate compatibility builder argument')
    result[key] = resolve(process.cwd(), args[++index])
  }
  return result
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildSteamCompatibility(options(process.argv.slice(2))).then(result => console.log(JSON.stringify(result)), error => {
    console.error(error instanceof Error ? error.message : 'Compatibility catalog build failed')
    process.exitCode = 1
  })
}
