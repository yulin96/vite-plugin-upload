import { constants } from 'node:fs'
import { lstat, mkdir, open, stat } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { mapWithConcurrency } from '../shared/concurrency'
import { timed, type DebugTimingEntry } from '../shared/deploy-output'
import { getFileMd5, resolveOutDirFile } from '../shared/fs'
import type { ManifestPayload, UploadResult, UploadTask } from './types'
import { normalizeObjectKey, resolveUploadedFileUrl } from './utils/path'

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

export async function createManifestContents(
  results: UploadResult[], concurrency: number, configBase?: string, alias?: string,
): Promise<Pick<ManifestPayload, 'version' | 'files'>> {
  const files = await mapWithConcurrency(results.filter((r) => r.success), Math.max(concurrency, 16), async (r) => ({
    file: r.relativeFilePath,
    key: r.name,
    url: resolveUploadedFileUrl(r.relativeFilePath, r.name, configBase, alias),
    md5: await getFileMd5(r.file, r.size),
  }))
  return { version: Date.now(), files }
}

export const deployOssManifest = async (option: {
  payload: ManifestPayload; fileName: string; uploadDir: string
  configBase?: string; alias?: string; outDir: string
  upload: (task: UploadTask) => Promise<UploadResult>
}): Promise<{ result: UploadResult; url: string; debugEntries: DebugTimingEntry[] }> => {
  const filePath = resolveOutDirFile(option.outDir, option.fileName)
  const objectKey = normalizeObjectKey(option.uploadDir, option.fileName)
  const debugEntries: DebugTimingEntry[] = []

  await timed(debugEntries, '生成清单文件', async () => {
    await validateManifestFilePath(option.outDir, filePath)
    await mkdir(dirname(filePath), { recursive: true })
    await validateManifestFilePath(option.outDir, filePath)
    const handle = await open(filePath, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW || 0))
    try { await handle.writeFile(JSON.stringify(option.payload, null, 2), 'utf8') } finally { await handle.close() }
  }, { group: '清单处理', detail: option.fileName })

  const size = (await stat(filePath)).size
  const result = await timed(debugEntries, '上传清单文件', () =>
    option.upload({ filePath, relativeFilePath: option.fileName, name: objectKey, size, cacheControl: 'no-cache, no-store, must-revalidate' }),
  { group: '清单处理', detail: option.fileName })
  if (!result.success) debugEntries.pop()

  return { result, url: resolveUploadedFileUrl(option.fileName, objectKey, option.configBase, option.alias), debugEntries }
}
