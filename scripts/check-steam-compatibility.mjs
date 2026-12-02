import { readFile } from 'node:fs/promises'
import { resolve, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const modulePath = resolve(root, 'out/compatibility-check/validator.mjs')
await build({ entryPoints: [resolve(root, 'src/main/steam-compatibility.ts')], outfile: modulePath, bundle: true, platform: 'node', format: 'esm', logLevel: 'silent' })
const { parseSteamCompatibilityJson, validateSteamCompatibilityCatalog, verifySignedSteamCompatibilityCatalog } = await import(pathToFileURL(modulePath).href)
const version = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8')).version
const source = validateSteamCompatibilityCatalog(parseSteamCompatibilityJson(await readFile(resolve(root, 'resources/steam-compatibility/catalog.json'), 'utf8')), version)
const signed = verifySignedSteamCompatibilityCatalog(await readFile(resolve(root, 'resources/steam-compatibility/catalog.signed.json'), 'utf8'), version)
if (JSON.stringify(source) !== JSON.stringify(signed)) throw new Error('Bundled signed compatibility catalog is stale; sign the audited source before building')
console.log(`Steam compatibility catalog verified: revision ${signed.revision}, ${signed.profiles.length} profiles`)
