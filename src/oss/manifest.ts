import { constants } from 'node:fs'
import { lstat, mkdir, open, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, posix, relative, resolve, sep } from 'node:path'
import { mapWithConcurrency } from '../shared/concurrency'
import { timed, type DebugTimingEntry } from '../shared/deploy-output'
import { createIgnoreMatcher, getFileMd5, resolveOutDirFile, scanOutputDirectory } from '../shared/fs'
import { injectManifestMeta } from '../shared/manifest-meta'
import { prepareGeneratedHtml, resolveBrowserEntry } from './html'
import { manifestCache } from './incremental'
import type { DeployOssOption, ManifestPayload, UploadResult, UploadTask } from './types'
import { encodeUrlPath, normalizeObjectKey, resolveManifests, resolveUploadedFileUrl } from './utils/path'

export const validateManifestFilePath = async (outDir: string, filePath: string, field = 'manifest.fileName'): Promise<void> => {
  const rel = relative(outDir, filePath)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`${field} must resolve inside outDir`)
  }
  const target = resolve(filePath)
  let current = resolve(outDir)
  for (const segment of rel.split(sep)) {
    current = resolve(current, segment)
    try {
      const info = await lstat(current)
      if (info.isSymbolicLink()) {
        throw new Error(`${field} must not traverse a symbolic link inside outDir`)
      }
      if (current === target) {
        if (!info.isFile()) throw new Error(`${field} must point to a regular file`)
        if (info.nlink > 1) throw new Error(`${field} must not overwrite a hard link`)
      } else if (!info.isDirectory()) throw new Error(`${field} must not traverse a file`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') break
      throw error
    }
  }
}

export async function prepareManifestResources(
  outDir: string, manifests: ReturnType<typeof resolveManifests>, skip: DeployOssOption['skip'],
  manifestLink: (fileName: string, page: string) => string,
): Promise<string[]> {
  const patterns = skip ?? (manifests.length ? [] : ['**/index.html'])
  const isIgnored = createIgnoreMatcher(Array.isArray(patterns) ? patterns : [patterns])
  // Generated pages may not exist yet. Check their parents just as the directory scan does.
  for (const { entry } of manifests) {
    if (!entry) continue
    let path = entry.path
    while (path !== '.') {
      if (isIgnored(path, path !== entry.path)) throw new Error(`skip excludes ${entry.field}: ${entry.path}`)
      path = posix.dirname(path)
    }
  }
  const scanned = scanOutputDirectory(outDir, 'OSS', {
    includeDotFiles: false, isIgnored, excludeFiles: new Set(manifests.map(({ fileName }) => fileName)),
  })
  if (!manifests.length) return scanned
  const resources = new Set(scanned)
  const generated = new Set(manifests.flatMap(({ entry }) => entry?.generate ? [entry.path] : []))
  const changes: Array<{ path: string; field: string; html: string; create: boolean }> = []
  for (const { fileName, run, entry } of manifests) {
    await validateManifestFilePath(outDir, resolveOutDirFile(outDir, fileName))
    if (!entry) continue
    const path = resolveOutDirFile(outDir, entry.path)
    await validateManifestFilePath(outDir, path, entry.field)
    const url = manifestLink(fileName, entry.path)
    if (entry.generate) {
      const { target, href } = resolveBrowserEntry(entry.path, run)
      if (!resources.has(target) || generated.has(target)) {
        throw new Error(`manifest.run must point to an existing output file: ${target}`)
      }
      const change = await prepareGeneratedHtml(path, url, href)
      if (change) changes.push({ path, field: entry.field, ...change })
    } else {
      if (!resources.has(entry.path)) throw new Error(`manifest.html was not found in outDir: ${entry.path}`)
      const original = await readFile(path, 'utf8')
      const updated = injectManifestMeta(original, url)
      if (updated === undefined) throw new Error(`manifest.html is missing a <head>: ${entry.path}`)
      if (original !== updated) changes.push({ path, field: entry.field, html: updated, create: false })
    }
  }
  for (const { path, field, html, create } of changes) {
    if (create) await mkdir(dirname(path), { recursive: true })
    await validateManifestFilePath(outDir, path, field)
    await writeFile(path, html, { encoding: 'utf8', flag: create ? 'wx' : 'w' })
  }
  for (const page of generated) resources.add(page)
  return [...resources]
}

export async function createManifestContents(
  resources: Array<Pick<UploadResult, 'file' | 'relativeFilePath' | 'name'> & { size?: number; md5?: string }>,
  concurrency: number, configBase?: string, alias?: string,
): Promise<Pick<ManifestPayload, 'version' | 'files'>> {
  const files = await mapWithConcurrency(resources, Math.max(concurrency, 16), async (r) => ({
    file: r.relativeFilePath,
    key: r.name,
    url: resolveUploadedFileUrl(r.relativeFilePath, r.name, configBase, alias),
    md5: r.md5 ?? await getFileMd5(r.file, r.size),
  }))
  return { version: Date.now(), files }
}

async function writeManifestFile(outDir: string, filePath: string, payload: ManifestPayload) {
  await validateManifestFilePath(outDir, filePath)
  await mkdir(dirname(filePath), { recursive: true })
  await validateManifestFilePath(outDir, filePath)
  const handle = await open(filePath, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW || 0))
  try { await handle.writeFile(JSON.stringify(payload, null, 2), 'utf8') } finally { await handle.close() }
}

export async function writeLocalManifests(
  outDir: string, manifests: ReturnType<typeof resolveManifests>, skip: DeployOssOption['skip'],
) {
  const files = await prepareManifestResources(outDir, manifests, skip, (fileName, page) =>
    encodeUrlPath(posix.relative(posix.dirname(page), fileName)),
  )
  const contents = await createManifestContents(files.map((file) => ({
    file: resolveOutDirFile(outDir, file), relativeFilePath: file, name: file,
  })), 16, '.')
  for (const { fileName, run } of manifests) {
    await writeManifestFile(outDir, resolveOutDirFile(outDir, fileName), { ...contents, run })
  }
}

export const deployOssManifest = async (option: {
  payload: ManifestPayload; fileName: string; uploadDir: string
  configBase?: string; alias?: string; outDir: string
  upload: (task: UploadTask) => Promise<UploadResult>
}): Promise<{ result: UploadResult; url: string; debugEntries: DebugTimingEntry[] }> => {
  const filePath = resolveOutDirFile(option.outDir, option.fileName)
  const objectKey = normalizeObjectKey(option.uploadDir, option.fileName)
  const debugEntries: DebugTimingEntry[] = []

  await timed(debugEntries, '生成清单文件', () => writeManifestFile(option.outDir, filePath, option.payload),
    { group: '清单处理', detail: option.fileName })

  const size = (await stat(filePath)).size
  const result = await timed(debugEntries, '上传清单文件', () =>
    option.upload({ filePath, relativeFilePath: option.fileName, name: objectKey, size, cacheControl: manifestCache }),
  { group: '清单处理', detail: option.fileName })
  if (!result.success) debugEntries.pop()

  return { result, url: resolveUploadedFileUrl(option.fileName, objectKey, option.configBase, option.alias), debugEntries }
}
