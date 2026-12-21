import { lstat, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DomainError } from '../shared/domain'

function inside(directory: string, file: string): boolean {
  const part = relative(directory.toLowerCase(), file.toLowerCase())
  return part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part)
}

// The dedicated authenticator directory is created only on first use. Resolve
// its existing ancestors so aliases cannot be used to occupy the future path.
async function optionalRoot(directory: string): Promise<string> {
  try { return await realpath(directory) }
  catch (error) {
    const parent = dirname(directory)
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === directory) throw error
    return join(await optionalRoot(parent), basename(directory))
  }
}

export async function assertStorageExportPath(destination: string, userData: string, authenticatorDirectory?: string): Promise<void> {
  const invalid = new DomainError('INVALID_EXPORT_PATH', '请选择工具箱数据目录之外的普通文件，不能覆盖数据库、令牌或恢复文件')
  try {
    const protectedPaths = authenticatorDirectory === undefined ? [userData] : [userData, authenticatorDirectory]
    if (!isAbsolute(destination) || protectedPaths.some(path => !isAbsolute(path) || inside(path, destination))) throw invalid
    const target = resolve(destination)
    if (process.platform === 'win32' && (/^\\\\[?.]\\/.test(target) || /:|[ .]$/.test(basename(target)))) throw invalid

    // A new backup has no realpath yet. Resolve the parent to catch aliases and junctions.
    const [root, parent] = await Promise.all([realpath(userData), realpath(dirname(target))])
    const roots = [root]
    if (authenticatorDirectory !== undefined) roots.push(await optionalRoot(resolve(authenticatorDirectory)))
    if (roots.some(path => inside(path, join(parent, basename(target)))) || !(await stat(parent)).isDirectory()) throw invalid
    const existing = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
    // realpath alone cannot reveal a second hard link inside the protected tree.
    if (existing) {
      if (!existing.isFile() || existing.isSymbolicLink() || existing.nlink !== 1) throw invalid
      const actual = await realpath(target)
      if (roots.some(path => inside(path, actual))) throw invalid
    }
  } catch {
    throw invalid
  }
}
