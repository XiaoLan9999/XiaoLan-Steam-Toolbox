import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, readFile, mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const repository = 'XiaoLan9999/XiaoLan-Steam-Toolbox'
const tag = 'steam-compatibility'
const assetName = 'steam-compatibility.json'
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const digest = value => createHash('sha256').update(value).digest('hex')
const gh = args => execFileSync('gh', args, { cwd: root, windowsHide: true, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 })

function findCompatibilityRelease() {
  try { return JSON.parse(gh(['api', `repos/${repository}/releases/tags/${tag}`])) }
  catch (error) {
    if (typeof error?.stderr !== 'string' || !error.stderr.includes('404')) throw new Error('Could not establish compatibility release state')
  }
  // GitHub's tag endpoint can omit an unpublished draft before its Git ref exists.
  const pages = JSON.parse(gh(['api', `repos/${repository}/releases?per_page=100`, '--paginate', '--slurp']))
  return selectCompatibilityDraft(pages.flat())
}

export function selectCompatibilityDraft(releases) {
  if (!Array.isArray(releases)) throw new Error('Invalid compatibility release inventory')
  const matches = releases.filter(release => release.tag_name === tag)
  if (matches.length > 1 || matches.some(release => !release.draft)) throw new Error('Inconsistent compatibility release state')
  return matches[0]
}

export function compatibilityPublicationPlan(next, nextDigest, previous, previousDigest) {
  if (!previous) return { changed: true }
  if (next.revision < previous.revision) throw new Error('Refusing to publish an older compatibility revision')
  if (next.revision === previous.revision) {
    if (nextDigest !== previousDigest) throw new Error('A published compatibility revision is immutable; increase revision')
    return { changed: false }
  }
  return { changed: true }
}

export async function publishSteamCompatibility(file, { dryRun = false } = {}) {
  file = resolve(file)
  if (basename(file) !== assetName) throw new Error('Compatibility publication requires the fixed asset filename')
  const info = await lstat(file)
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size < 1 || info.size > 384 * 1024) throw new Error('Invalid compatibility publication file')
  const bytes = await readFile(file)
  const validator = resolve(root, 'out/compatibility-publisher/validator.mjs')
  await build({ entryPoints: [resolve(root, 'src/main/steam-compatibility.ts')], outfile: validator, bundle: true, platform: 'node', format: 'esm', logLevel: 'silent' })
  const { verifySignedSteamCompatibilityCatalog } = await import(pathToFileURL(validator).href)
  const next = verifySignedSteamCompatibilityCatalog(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  let previous, previousDigest
  let release = findCompatibilityRelease()
  if (release) {
    if (release.tag_name !== tag || release.assets.some(asset => asset.name !== assetName) || release.assets.length > 1) throw new Error('Unexpected compatibility release assets')
    const asset = release.assets[0]
    if (asset) {
      if (asset.state !== 'uploaded' || asset.size < 1 || asset.size > 384 * 1024) throw new Error('Invalid existing compatibility asset')
      const text = gh(['api', `repos/${repository}/releases/assets/${asset.id}`, '-H', 'Accept: application/octet-stream'])
      previous = verifySignedSteamCompatibilityCatalog(text)
      previousDigest = digest(Buffer.from(text))
    }
  }
  const plan = compatibilityPublicationPlan(next, digest(bytes), previous, previousDigest)
  if (dryRun || !plan.changed && !release?.draft) return { revision: next.revision, profiles: next.profiles.length, changed: plan.changed, dryRun }
  const stagingRoot = resolve(root, 'out')
  await mkdir(stagingRoot, { recursive: true })
  const staging = await mkdtemp(join(stagingRoot, 'compatibility-publish-'))
  const stagedFile = join(staging, assetName)
  await writeFile(stagedFile, bytes, { flag: 'wx', mode: 0o600 })
  // The data channel is not a software release and never becomes Latest.
  if (!release) {
    const target = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true }).trim()
    gh(['release', 'create', tag, '--repo', repository, '--target', target, '--draft', '--latest=false', '--title', 'Steam compatibility profiles (signed data)', '--notes-file', resolve(root, 'docs/steam-compatibility-feed.md')])
    release = findCompatibilityRelease()
    if (!release) throw new Error('Created compatibility draft was not found')
  }
  if (plan.changed) gh(['release', 'upload', tag, stagedFile, '--repo', repository, ...(previous ? ['--clobber'] : [])])
  const uploaded = JSON.parse(gh(['api', `repos/${repository}/releases/${release.id}`]))
  const asset = uploaded.assets.find(value => value.name === assetName)
  if (!asset || uploaded.assets.length !== 1 || asset.size !== bytes.length || asset.digest !== `sha256:${digest(bytes)}`) throw new Error('Uploaded compatibility asset did not match the verified file')
  gh(['release', 'edit', tag, '--repo', repository, '--draft=false', '--latest=false'])
  const latest = JSON.parse(gh(['api', `repos/${repository}/releases/latest`]))
  if (latest.tag_name === tag) throw new Error('Compatibility data must not replace the Latest software release')
  return { revision: next.revision, profiles: next.profiles.length, sha256: digest(bytes), releaseUrl: `https://github.com/${repository}/releases/tag/${tag}`, changed: true }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const dryRun = args.includes('--dry-run')
  const files = args.filter(arg => arg !== '--dry-run')
  if (files.length > 1 || files.some(arg => arg.startsWith('--'))) { console.error('Usage: publish-steam-compatibility.mjs [signed-file] [--dry-run]'); process.exitCode = 1 }
  else publishSteamCompatibility(files[0] ?? resolve(root, 'dist', assetName), { dryRun }).then(result => console.log(JSON.stringify(result)), error => {
    console.error(error instanceof Error ? error.message : 'Compatibility publication failed'); process.exitCode = 1
  })
}
