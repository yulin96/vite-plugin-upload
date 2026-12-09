import { constants } from 'node:fs'
import { lstat, mkdir, open, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, posix, relative, resolve, sep } from 'node:path'
import { mapWithConcurrency } from '../shared/concurrency'
import { timed, type DebugTimingEntry } from '../shared/deploy-output'
import { getFileMd5, resolveOutDirFile, scanOutputDirectory } from '../shared/fs'
import { injectManifestMeta, resolveBrowserEntry, writeGeneratedHtml } from './html'
import type { ManifestPayload, UploadResult, UploadTask } from './types'
import { encodeUrlPath, normalizeObjectKey, resolveManifests, resolveUploadedFileUrl } from './utils/path'

export const validateManifestFilePath = async (outDir: string, filePath: string, field = 'manifest.fileName'): Promise<void> => {
  const rel = relative(outDir, filePath)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`${field} must resolve inside outDir`)
  }
  let current = resolve(outDir)
  for (const segment of rel.split(sep)) {
    current = resolve(current, segment)
    try {
      if ((await lstat(current)).isSymbolicLink()) {
        throw new Error(`${field} must not traverse a symbolic link inside outDir`)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') break
      throw error
    }
  }
}

export async function prepareManifestResources(
  outDir: string, manifests: ReturnType<typeof resolveManifests>, ignore: string[],
  manifestLink: (fileName: string, page: string) => string,
): Promise<string[]> {
  const scanned = scanOutputDirectory(outDir, 'OSS', {
    includeDotFiles: false, ignore, excludeFiles: new Set(manifests.map(({ fileName }) => fileName)),
  })
  const generated = new Set(manifests.flatMap(({ entry }) => entry?.generate ? [entry.path] : []))
  for (const { fileName, run, entry } of manifests) {
    await validateManifestFilePath(outDir, resolveOutDirFile(outDir, fileName))
    if (!entry) continue
    const path = resolveOutDirFile(outDir, entry.path)
    await validateManifestFilePath(outDir, path, entry.field)
    const url = manifestLink(fileName, entry.path)
    if (entry.generate) {
      const { target, href } = resolveBrowserEntry(entry.path, run)
      if (!scanned.includes(target) || generated.has(target)) {
        throw new Error(`manifest.run must point to an existing output file: ${target}`)
      }
      await mkdir(dirname(path), { recursive: true })
      await validateManifestFilePath(outDir, path, entry.field)
      await writeGeneratedHtml(path, url, href)
    } else {
      if (!scanned.includes(entry.path)) throw new Error(`manifest.html was not found in outDir: ${entry.path}`)
      const original = await readFile(path, 'utf8')
      const updated = injectManifestMeta(original, url)
      if (updated === undefined) throw new Error(`manifest.html is missing a <head>: ${entry.path}`)
      if (original !== updated) await writeFile(path, updated, 'utf8')
    }
  }
  return [...new Set([...scanned, ...generated])]
}

export async function createManifestContents(
  resources: Array<Pick<UploadResult, 'file' | 'relativeFilePath' | 'name'> & { size?: number }>,
  concurrency: number, configBase?: string, alias?: string,
): Promise<Pick<ManifestPayload, 'version' | 'files'>> {
  const files = await mapWithConcurrency(resources, Math.max(concurrency, 16), async (r) => ({
    file: r.relativeFilePath,
    key: r.name,
    url: resolveUploadedFileUrl(r.relativeFilePath, r.name, configBase, alias),
    md5: await getFileMd5(r.file, r.size),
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

export async function writeLocalManifests(outDir: string, manifests: ReturnType<typeof resolveManifests>) {
  const files = await prepareManifestResources(outDir, manifests, [], (fileName, page) =>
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
    option.upload({ filePath, relativeFilePath: option.fileName, name: objectKey, size, cacheControl: 'no-cache, no-store, must-revalidate' }),
  { group: '清单处理', detail: option.fileName })
  if (!result.success) debugEntries.pop()

  return { result, url: resolveUploadedFileUrl(option.fileName, objectKey, option.configBase, option.alias), debugEntries }
}
