import { createHash } from 'node:crypto'
import fs, { createReadStream } from 'node:fs'
import { readdir, readFile, rm, stat, unlink } from 'node:fs/promises'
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

export const walkDirectory = (
  rootDir: string,
  options: { includeDotFiles?: boolean; ignore?: string[]; excludeFiles?: ReadonlySet<string>; keepBrokenSymlinks?: boolean } = {},
): string[] => {
  const { includeDotFiles = true, ignore = [], excludeFiles, keepBrokenSymlinks = false } = options
  const patterns = ignore.map((p) => normalizeSlash(p.trim()).replace(/^\.\//, '').replace(/\/+$/, '')).filter(Boolean)
  const isIgnored = (rel: string, isDir: boolean) =>
    patterns.some((p) => posix.matchesGlob(rel, p) || (isDir && posix.matchesGlob(`${rel}/`, p)))
  const visited = new Set<string>()
  try { visited.add(fs.realpathSync(rootDir)) } catch {}
  const files: string[] = []
  const addFile = (rel: string) => { if (!excludeFiles?.has(rel) && !isIgnored(rel, false)) files.push(rel) }

  const walk = (dirPath: string, relDir: string) => {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (!includeDotFiles && entry.name.startsWith('.')) continue
      const fullPath = `${dirPath}/${entry.name}`, relPath = relDir ? `${relDir}/${entry.name}` : entry.name
      let isDir = entry.isDirectory()
      if (entry.isSymbolicLink()) {
        try { isDir = fs.statSync(fullPath).isDirectory() }
        catch { if (keepBrokenSymlinks) addFile(relPath); continue }
        if (isDir) {
          const real = fs.realpathSync(fullPath)
          if (visited.has(real)) continue
          visited.add(real)
        }
      }
      if (isDir) { if (!isIgnored(relPath, true)) walk(fullPath, relPath) }
      else addFile(relPath)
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
  catch (cause) { throw new Error(`Failed to scan ${label} outDir: ${outDir}`, { cause }) }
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

export const removeEmptyDirectories = async (rootDir: string): Promise<string[]> => {
  const deleted: string[] = []
  const visit = async (dirPath: string, isRoot = false): Promise<boolean> => {
    let keep = false
    const removed = await Promise.all(
      (await readdir(dirPath, { withFileTypes: true })).map(async (e) => {
        if (e.isDirectory()) return visit(resolve(dirPath, e.name))
        if (!METADATA_FILES.has(e.name.toLowerCase())) keep = true
        return true
      }),
    )
    if (keep || isRoot || removed.some((r) => !r)) return false
    await rm(dirPath, { recursive: true, force: true })
    deleted.push(dirPath)
    return true
  }
  await visit(resolve(rootDir), true)
  return deleted
}

export const cleanupUploadedFiles = async (
  outDir: string,
  results: Array<{ success: boolean; file: string; relativeFilePath: string }>,
): Promise<void> => {
  await mapWithConcurrency(results.filter((r) => r.success), 16, async (r) => {
    try { await unlink(r.file) }
    catch { console.warn(`${getLogSymbol('warning')} 删除本地文件失败: ${r.relativeFilePath}`) }
  })
  try { await removeEmptyDirectories(outDir) }
  catch (error) { console.warn(`${getLogSymbol('warning')} 清理空目录失败: ${error}`) }
}
