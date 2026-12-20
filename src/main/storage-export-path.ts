import { lstat, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DomainError } from '../shared/domain'

function inside(directory: string, file: string): boolean {
  const part = relative(directory.toLowerCase(), file.toLowerCase())
  return part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part)
}

export async function assertStorageExportPath(destination: string, userData: string): Promise<void> {
  const invalid = new DomainError('INVALID_EXPORT_PATH', '请选择工具箱数据目录之外的普通文件，不能覆盖数据库、令牌或恢复文件')
  try {
    if (!isAbsolute(destination) || !isAbsolute(userData) || inside(userData, destination)) throw invalid
    const target = resolve(destination)
    if (process.platform === 'win32' && (/^\\\\[?.]\\/.test(target) || /:|[ .]$/.test(basename(target)))) throw invalid

    // A new backup has no realpath yet. Resolve the parent to catch aliases and junctions.
    const [root, parent] = await Promise.all([realpath(userData), realpath(dirname(target))])
    if (inside(root, join(parent, basename(target))) || !(await stat(parent)).isDirectory()) throw invalid
    const existing = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
    // realpath alone cannot reveal a second hard link inside the protected tree.
    if (existing && (!existing.isFile() || existing.isSymbolicLink() || existing.nlink !== 1 ||
        inside(root, await realpath(target)))) throw invalid
  } catch {
    throw invalid
  }
}
