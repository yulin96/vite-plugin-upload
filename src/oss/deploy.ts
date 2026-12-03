import oss from 'ali-oss'
import chalk from 'chalk'
import { unlink } from 'node:fs/promises'
import { resolve } from 'node:path'
import {
  finishDeployDisplay, logDeployError, prepareLocalFiles, printUploadedFiles, renderDeploymentStart, timed, uploadTotals, type DebugTimingEntry,
} from '../shared/deploy-output'
import { removeEmptyDirectories, resolveOutDirFile, scanOutputDirectory } from '../shared/fs'
import { toError } from '../shared/path'
import { getLogSymbol } from '../shared/terminal'
import { TerminalReporter } from '../shared/terminal-reporter'
import { runUploadWithRetry, uploadBatch } from '../shared/upload-batch'
import { isHtmlFile } from '../shared/upload-queue'
import { deployOssManifest, validateManifestFilePath } from './manifest'
import type { DeployOssOption, DeployOssResult, UploadResult, UploadTask } from './types'
import { normalizeObjectKey, normalizeOssUrlBase, normalizePathSegments, normalizeSlash, resolveManifestFileName } from './utils/path'

export const deployOss = async (option: DeployOssOption): Promise<DeployOssResult> => {
  const raw = option || ({} as DeployOssOption)
  const {
    accessKeyId, accessKeySecret, region, bucket, configBase, uploadDir, alias, skip = '**/index.html',
    overwrite = true, secure = true, autoDelete = false, open = true, debug = false, fancy = true,
    showUploadedFiles = false, noCache = false, failOnError = true, concurrency = 5, retryTimes = 3,
    multipartThreshold = 10 * 1024 * 1024, partSize = 1024 * 1024,
    multipartConcurrency = Math.max(1, Math.min(concurrency, 4)), manifest = false, outDir = 'dist', ...props
  } = raw

  const resolvedOutDir = normalizeSlash(resolve(outDir))
  if (!open) return { success: true, results: [], outDir: resolvedOutDir, durationSeconds: 0, uploadedBytes: 0, retryCount: 0 }

  const errors: string[] = []
  if (typeof outDir !== 'string' || !outDir.trim()) errors.push('outDir is required')
  for (const [k, v] of [['accessKeyId', accessKeyId], ['accessKeySecret', accessKeySecret], ['bucket', bucket], ['region', region], ['uploadDir', uploadDir]] as const) {
    if (!v?.trim()) errors.push(`${k} is required`)
  }
  if (!Number.isInteger(retryTimes) || retryTimes < 1) errors.push('retryTimes must be >= 1')
  if (!Number.isInteger(concurrency) || concurrency < 1) errors.push('concurrency must be >= 1')
  if (!Number.isFinite(multipartThreshold) || multipartThreshold <= 0) errors.push('multipartThreshold must be > 0')
  if (!Number.isInteger(partSize) || partSize < 100 * 1024) errors.push('partSize must be an integer >= 102400')
  if (!Number.isInteger(multipartConcurrency) || multipartConcurrency < 1) errors.push('multipartConcurrency must be >= 1')
  let manifestFileName: string | null = null
  try { manifestFileName = resolveManifestFileName(manifest) } catch (e) { errors.push(toError(e).message) }
  if (errors.length) throw new Error(`vite-plugin-deploy-oss 配置错误:\n${errors.map((e) => `  - ${e}`).join('\n')}`)

  const normalizedUploadDir = normalizePathSegments(uploadDir)
  const normalizedAlias = alias ? normalizeOssUrlBase(alias).join('') : undefined
  const effectiveAutoDelete = manifestFileName ? false : autoDelete
  const effectiveSkip = manifestFileName ? [] : Array.isArray(skip) ? skip : [skip]
  const reporter = new TerminalReporter({ fancy })
  const startTime = Date.now()
  const debugEntries: DebugTimingEntry[] = []

  let files: string[]
  try {
    files = await timed(debugEntries, '扫描本地文件', async () => {
      const scanned = scanOutputDirectory(resolvedOutDir, 'OSS', { includeDotFiles: false, ignore: effectiveSkip, excludeFile: manifestFileName })
      if (manifestFileName) await validateManifestFilePath(resolvedOutDir, resolveOutDirFile(resolvedOutDir, manifestFileName))
      return scanned
    }, { group: '前置操作', detail: (list) => `${list.length} 个文件` })
  } catch (error) {
    const err = toError(error)
    console.log(`${getLogSymbol('danger')} ${err.message}`)
    if (!showUploadedFiles) console.log()
    if (failOnError) throw err
    return { success: false, results: [], outDir: resolvedOutDir, durationSeconds: (Date.now() - startTime) / 1000, uploadedBytes: 0, retryCount: 0 }
  }

  const client = new oss({ region, accessKeyId, accessKeySecret, secure, bucket, ...props })
  console.log()
  console.log(renderDeploymentStart(
    `${bucket} · ${region}`,
    normalizedAlias ? `${normalizedUploadDir || '/'} · ${normalizedAlias}` : normalizedUploadDir || '/',
    files.length, resolvedOutDir,
    [`并发 ${concurrency}`, `覆盖 ${overwrite ? '允许' : '禁止'}`, manifestFileName ? `清单 ${manifestFileName}` : '清单关闭', `最多尝试 ${retryTimes} 次`],
  ))

  const uploadOne = (task: UploadTask, silentLogs: boolean): Promise<UploadResult> => {
    const useMultipart = task.size >= multipartThreshold
    let checkpoint: oss.Checkpoint | undefined
    const headers = {
      'x-oss-storage-class': 'Standard',
      'x-oss-object-acl': 'default',
      'Cache-Control': task.cacheControl || (noCache || isHtmlFile(task.relativeFilePath) ? 'no-cache' : 'public, max-age=86400, immutable'),
      'x-oss-forbid-overwrite': overwrite ? 'false' : 'true',
    }
    return runUploadWithRetry(task, retryTimes, 1000, async () => {
      const res = useMultipart
        ? await client.multipartUpload(task.name, task.filePath, {
            timeout: 600000, partSize, parallel: multipartConcurrency, checkpoint, headers,
            progress: async (_pct: number, cp: oss.Checkpoint) => { checkpoint = cp },
          })
        : await client.put(task.name, task.filePath, { timeout: 600000, headers })
      if (res.res.status !== 200) throw new Error(`Upload failed with status: ${res.res.status}`)
    }, {
      onRetry: (error, attempt) => {
        const err = error as { name?: string; code?: string }
        if (err?.name === 'abort' || err?.code === 'NoSuchUpload') checkpoint = undefined
        if (!silentLogs) console.log(`${getLogSymbol('warning')} ${task.relativeFilePath}  正在重试 (${attempt}/${retryTimes})`)
      },
      onSuccess: async () => {
        if (effectiveAutoDelete) {
          try { await unlink(task.filePath) } catch { console.warn(`${getLogSymbol('warning')} 删除本地文件失败: ${task.relativeFilePath}`) }
        }
      },
      onFail: (err) => { if (!silentLogs) console.log(`${getLogSymbol('danger')} ${task.relativeFilePath}  ${err.message}`) },
    })
  }

  let completedResults: UploadResult[] = []
  try {
    const candidates = await timed(debugEntries, '生成上传任务', () =>
      prepareLocalFiles(files, concurrency, (rel) => ({ filePath: resolveOutDirFile(resolvedOutDir, rel), name: normalizeObjectKey(normalizedUploadDir, rel) })),
    { group: '前置操作', detail: `${files.length} 个文件` })

    const batch = await uploadBatch(candidates, concurrency, reporter, '所有文件上传完成', (worker, count) =>
      Promise.all(Array.from({ length: count }, () => worker((task) => uploadOne(task, reporter.interactive)))),
    )
    if (debug) debugEntries.push({ label: '上传文件', durationMs: batch.durationMs, detail: `${batch.taskCount} 个成功候选 · 并发 ${batch.workers}` })

    const { results } = batch
    completedResults = results
    const failedFiles = results.filter((r) => !r.success).length
    if (failedFiles && failOnError) {
      if (showUploadedFiles) printUploadedFiles(results)
      throw new Error(`Failed to upload ${failedFiles} of ${results.length} files`)
    }

    let manifestUrl: string | undefined
    let finalResults = results
    if (manifestFileName && !failedFiles) {
      const deployed = await deployOssManifest({
        results, fileName: manifestFileName, run: typeof manifest === 'object' ? manifest.run : undefined,
        uploadDir: normalizedUploadDir, configBase, alias: normalizedAlias, debug, outDir: resolvedOutDir, concurrency,
        upload: (task) => uploadOne(task, false),
      })
      finalResults = [...results, deployed.result]
      completedResults = finalResults
      if (debug) debugEntries.push(...deployed.debugEntries)
      if (!deployed.result.success) throw deployed.result.error || new Error(`Failed to upload manifest: ${manifestFileName}`)
      manifestUrl = deployed.url
    } else if (manifestFileName && failedFiles) {
      console.warn(`${getLogSymbol('warning')} 有文件上传失败，已跳过清单文件`)
    }

    const totals = uploadTotals(finalResults)
    if (effectiveAutoDelete) {
      try { await timed(debugEntries, '清理空目录', () => removeEmptyDirectories(resolvedOutDir)) }
      catch (error) { console.warn(`${getLogSymbol('warning')} 清理空目录失败: ${error}`) }
    }

    const durationSeconds = finishDeployDisplay(finalResults, totals, startTime, {
      showUploadedFiles, debug, debugEntries,
      extraRow: manifestUrl ? { label: '清单', value: chalk.cyan(manifestUrl), preserveValue: true, wrapValue: false } : undefined,
      successText: manifestUrl ? `${results.length} 个产物 + 1 个清单 · 全部成功` : undefined,
    })
    if (!showUploadedFiles) console.log()
    return {
      success: totals.failedCount === 0, results: finalResults, outDir: resolvedOutDir,
      durationSeconds, uploadedBytes: totals.uploadedBytes, retryCount: totals.retryCount, manifestUrl,
    }
  } catch (error) {
    logDeployError(error, debug, debugEntries, startTime)
    if (failOnError) { console.log(); throw toError(error) }
    if (showUploadedFiles) printUploadedFiles(completedResults)
    const { uploadedBytes, retryCount } = uploadTotals(completedResults)
    console.log()
    return { success: false, results: completedResults, outDir: resolvedOutDir, durationSeconds: (Date.now() - startTime) / 1000, uploadedBytes, retryCount }
  }
}
