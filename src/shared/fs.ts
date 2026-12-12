import { createHash } from 'node:crypto'
import fs, { createReadStream } from 'node:fs'
import { readdir, readFile, rmdir, stat, unlink } from 'node:fs/promises'
import { isAbsolute, posix, relative, resolve, sep } from 'node:path'
import { mapWithConcurrency } from './concurrency'
import { normalizeSlash } from './path'
import { getLogSymbol } from './terminal'

const METADATA_FILES = new Set(['thumbs.db', '.ds_store'])
const SMALL_MD5_BYTES = 1024 * 1024

export const resolveOutDirFile = (outDir: string, relativeFilePath: string): string => {
  const resolved = resolve(outDir, relativeFilePath)
  const rel = relative(outDir, resolved)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Path must resolve inside outDir: ${relativeFilePath}`)
  }
  return normalizeSlash(resolved)
}

export const createIgnoreMatcher = (ignore: string[]) => {
  const patterns = ignore.map((p) => normalizeSlash(p.trim()).replace(/^\.\//, '').replace(/\/+$/, '')).filter(Boolean)
  return (rel: string, isDir: boolean) =>
    patterns.some((p) => posix.matchesGlob(rel, p) || (isDir && posix.matchesGlob(`${rel}/`, p)))
}

export const walkDirectory = (
  rootDir: string,
  options: { includeDotFiles?: boolean; isIgnored?: ReturnType<typeof createIgnoreMatcher>; excludeFiles?: ReadonlySet<string>; keepBrokenSymlinks?: boolean } = {},
): string[] => {
  const { includeDotFiles = true, isIgnored, excludeFiles, keepBrokenSymlinks = false } = options
  const visited = new Set<string>()
  try { visited.add(fs.realpathSync(rootDir)) } catch {}
  const files: string[] = []
  const addFile = (rel: string) => { if (!excludeFiles?.has(rel) && !isIgnored?.(rel, false)) files.push(rel) }

  const walk = (dirPath: string, relDir: string) => {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (!includeDotFiles && entry.name.startsWith('.')) continue
      if (entry.name.includes('\\')) throw new Error(`Unsupported backslash in file name: ${entry.name}`)
      const fullPath = `${dirPath}/${entry.name}`, relPath = relDir ? `${relDir}/${entry.name}` : entry.name
      let info: fs.Dirent | fs.Stats = entry
      if (entry.isSymbolicLink()) {
        try { info = fs.statSync(fullPath) }
        catch { if (keepBrokenSymlinks) addFile(relPath); continue }
        if (info.isDirectory()) {
          const real = fs.realpathSync(fullPath)
          if (visited.has(real)) continue
          visited.add(real)
        }
      }
      if (info.isDirectory()) { if (!isIgnored?.(relPath, true)) walk(fullPath, relPath) }
      else if (info.isFile()) addFile(relPath)
    }
  }
  walk(normalizeSlash(rootDir), '')
  return files
}

export const scanOutputDirectory = (
  outDir: string,
  label: string,
  options?: Parameters<typeof walkDirectory>[1],
): string[] => {
  let stats: fs.Stats
  try { stats = fs.statSync(outDir) }
  catch (cause) { throw new Error(`${label} outDir does not exist or cannot be read: ${outDir}`, { cause }) }
  if (!stats.isDirectory()) throw new Error(`${label} outDir is not a directory: ${outDir}`)
  let files: string[]
  try { files = walkDirectory(outDir, options) }
  catch (cause) { throw new Error(`Failed to scan ${label} outDir: ${outDir} (${cause})`, { cause }) }
  if (!files.length) throw new Error(`${label} outDir contains no files to upload: ${outDir}`)
  return files
}

export const getFileMd5 = async (filePath: string, size?: number): Promise<string> => {
  if ((size ?? (await stat(filePath)).size) <= SMALL_MD5_BYTES) {
    return createHash('md5').update(await readFile(filePath)).digest('hex')
  }
  return new Promise((res, rej) => {
    const hash = createHash('md5')
    createReadStream(filePath).on('error', rej).on('data', (c) => hash.update(c)).on('end', () => res(hash.digest('hex')))
  })
}

export const cleanupUploadedFiles = async (
  outDir: string,
  results: Array<{ success: boolean; relativeFilePath: string; skipped?: boolean }>,
): Promise<void> => {
  const uploaded = new Map(results.map((r) => [r.relativeFilePath, r.success && !r.skipped]))

  // Only descend through real directories, even when uploads followed a symlink.
  const visit = async (dir: string, prefix: string): Promise<boolean> => {
    const entries = await readdir(dir, { withFileTypes: true })
    const metadata: string[] = []
    let keep = !prefix
    await mapWithConcurrency(entries, 16, async (entry) => {
      const path = resolve(dir, entry.name)
      const rel = prefix + entry.name
      if (entry.isDirectory()) {
        if (!await visit(path, rel + '/')) keep = true
      } else if (uploaded.get(rel)) {
        try { await unlink(path) }
        catch {
          keep = true
          console.warn(`${getLogSymbol('warning')} 删除本地文件失败: ${rel}`)
        }
      } else if (!uploaded.has(rel) && entry.isFile() && METADATA_FILES.has(entry.name.toLowerCase())) {
        metadata.push(path)
      } else keep = true
    })
    if (keep) return false
    for (const file of metadata) await unlink(file)
    await rmdir(dir)
    return true
  }
  try { await visit(outDir, '') }
  catch (error) { console.warn(`${getLogSymbol('warning')} 清理空目录失败: ${error}`) }
}
