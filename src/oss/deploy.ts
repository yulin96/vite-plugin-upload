import oss from 'ali-oss'
import chalk from 'chalk'
import { stat, unlink } from 'node:fs/promises'
import { isAbsolute, sep as pathSeparator, relative, resolve } from 'node:path'
import { printUploadedFiles, renderDebugPanel, renderDeploymentResult, renderDeploymentStart, uploadTotals, type DebugTimingEntry } from '../shared/deploy-output'
import { mapWithConcurrency } from '../shared/concurrency'
import { TerminalReporter } from '../shared/terminal-reporter'
import { uploadBatch } from '../shared/upload-batch'
import { isHtmlFile } from '../shared/upload-queue'
import { collectOssUploadFiles } from './files'
import { deployOssManifest, validateManifestFilePath } from './manifest'
import type { DeployOssOption, DeployOssResult, UploadResult, UploadTask } from './types'
import { removeEmptyDirectories } from './utils/file'
import {
  normalizeObjectKey,
  normalizeOssUrlBase,
  normalizePathSegments,
  normalizeSlash,
  resolveManifestFileName,
} from './utils/path'
import { getLogSymbol } from '../shared/terminal'

interface UploadBatchExecution {
  results: UploadResult[]
  debugEntries: DebugTimingEntry[]
}

const validateOptions = (
  option: DeployOssOption,
  runtimeOption: Pick<Required<DeployOssOption>, 'retryTimes' | 'concurrency' | 'multipartThreshold' | 'partSize' | 'multipartConcurrency'>,
): string[] => {
  const errors: string[] = []
  if (!option.accessKeyId) errors.push('accessKeyId is required')
  if (!option.accessKeySecret) errors.push('accessKeySecret is required')
  if (!option.bucket) errors.push('bucket is required')
  if (!option.region) errors.push('region is required')
  if (!option.uploadDir) errors.push('uploadDir is required')
  if (!Number.isInteger(runtimeOption.retryTimes) || runtimeOption.retryTimes < 1)
    errors.push('retryTimes must be >= 1')
  if (!Number.isInteger(runtimeOption.concurrency) || runtimeOption.concurrency < 1) {
    errors.push('concurrency must be >= 1')
  }
  if (!Number.isFinite(runtimeOption.multipartThreshold) || runtimeOption.multipartThreshold <= 0) {
    errors.push('multipartThreshold must be > 0')
  }
  if (!Number.isInteger(runtimeOption.partSize) || runtimeOption.partSize < 100 * 1024) {
    errors.push('partSize must be an integer >= 102400')
  }
  if (!Number.isInteger(runtimeOption.multipartConcurrency) || runtimeOption.multipartConcurrency < 1) {
    errors.push('multipartConcurrency must be >= 1')
  }
  try {
    resolveManifestFileName(option.manifest)
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error))
  }
  return errors
}

export const deployOss = async (option: DeployOssOption): Promise<DeployOssResult> => {
  const rawOption = option || ({} as DeployOssOption)
  const {
    accessKeyId,
    accessKeySecret,
    region,
    bucket,
    configBase,
    skip = '**/index.html',
    uploadDir,
    overwrite = true,
    secure = true,
    autoDelete = false,
    alias,
    open = true,
    debug = false,
    fancy = true,
    showUploadedFiles = false,
    noCache = false,
    failOnError = true,
    concurrency = 5,
    retryTimes = 3,
    multipartThreshold = 10 * 1024 * 1024,
    partSize = 1024 * 1024,
    multipartConcurrency = Math.min(concurrency, 4),
    manifest = false,
    outDir = 'dist',
    ...props
  } = rawOption

  if (!open) {
    return {
      success: true,
      results: [],
      outDir: normalizeSlash(resolve(outDir)),
      durationSeconds: 0,
      uploadedBytes: 0,
      retryCount: 0,
    }
  }

  const validationErrors = validateOptions(rawOption, {
    retryTimes,
    concurrency,
    multipartThreshold,
    partSize,
    multipartConcurrency,
  })
  if (validationErrors.length > 0) {
    throw new Error(`vite-plugin-deploy-oss 配置错误:\n${validationErrors.map((err) => `  - ${err}`).join('\n')}`)
  }

  const normalizedUploadDir = normalizePathSegments(uploadDir)
  const normalizedAlias = alias ? normalizeOssUrlBase(alias).join('') : undefined
  const manifestFileName = resolveManifestFileName(manifest)
  const manifestRun = typeof manifest === 'object' ? manifest.run : undefined
  const effectiveAutoDelete = manifestFileName ? false : autoDelete
  const effectiveSkip =
    manifestFileName ? []
    : Array.isArray(skip) ? skip
    : [skip]
  const resolvedOutDir = normalizeSlash(resolve(outDir))
  const resolveOutDirFile = (relativeFilePath: string): string => {
    const resolvedFilePath = resolve(resolvedOutDir, relativeFilePath)
    const relativeToOutDir = relative(resolvedOutDir, resolvedFilePath)

    if (
      !relativeToOutDir ||
      relativeToOutDir === '..' ||
      relativeToOutDir.startsWith(`..${pathSeparator}`) ||
      isAbsolute(relativeToOutDir)
    ) {
      throw new Error(`Path must resolve inside outDir: ${relativeFilePath}`)
    }

    return normalizeSlash(resolvedFilePath)
  }
  const reporter = new TerminalReporter({ fancy })

  const uploadFileWithRetry = async (
    client: oss,
    task: UploadTask,
    silentLogs: boolean,
  ): Promise<UploadResult> => {
    const shouldUseMultipart = task.size >= multipartThreshold
    let checkpoint: oss.Checkpoint | undefined
    const headers = {
      'x-oss-storage-class': 'Standard',
      'x-oss-object-acl': 'default',
      'Cache-Control':
        task.cacheControl || (noCache || isHtmlFile(task.relativeFilePath) ? 'no-cache' : 'public, max-age=86400, immutable'),
      'x-oss-forbid-overwrite': overwrite ? 'false' : 'true',
    }

    const file = { file: task.filePath, relativeFilePath: task.relativeFilePath, name: task.name, size: task.size }
    for (let attempt = 1; ; attempt++) {
      try {
        const result =
          shouldUseMultipart ?
            await client.multipartUpload(task.name, task.filePath, {
              timeout: 600000,
              partSize,
              parallel: multipartConcurrency,
              checkpoint,
              progress: async (_percentage: number, currentCheckpoint: oss.Checkpoint) => { checkpoint = currentCheckpoint },
              headers,
            })
          : await client.put(task.name, task.filePath, {
              timeout: 600000,
              headers,
            })

        if (result.res.status === 200) {
          if (effectiveAutoDelete) {
            try {
              await unlink(task.filePath)
            } catch {
              console.warn(`${getLogSymbol('warning')} 删除本地文件失败: ${task.relativeFilePath}`)
            }
          }

          return { ...file, success: true, retries: attempt - 1 }
        }

        throw new Error(`Upload failed with status: ${result.res.status}`)
      } catch (error) {
        const uploadError = error as { name?: string; code?: string }
        if (uploadError?.name === 'abort' || uploadError?.code === 'NoSuchUpload') checkpoint = undefined
        if (attempt === retryTimes) {
          if (!silentLogs) {
            const reason = error instanceof Error ? error.message : String(error)
            console.log(`${getLogSymbol('danger')} ${task.relativeFilePath}  ${reason}`)
          }
          return { ...file, success: false, retries: attempt - 1, error: error as Error }
        }

        if (!silentLogs) {
          console.log(`${getLogSymbol('warning')} ${task.relativeFilePath}  正在重试 (${attempt}/${retryTimes})`)
        }
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 1000 * attempt))
      }
    }
  }

  const uploadFilesInBatches = async (client: oss, files: string[]): Promise<UploadBatchExecution> => {
    const debugEntries: DebugTimingEntry[] = []
    const taskPrepareStartedAt = Date.now()
    const taskCandidates = await mapWithConcurrency(
      files,
      concurrency,
      async (relativeFilePath) => {
        const filePath = resolveOutDirFile(relativeFilePath)
        const name = normalizeObjectKey(normalizedUploadDir, relativeFilePath)

        try {
          return { filePath, relativeFilePath, name, size: (await stat(filePath)).size }
        } catch (error) {
          return { filePath, relativeFilePath, name, size: 0, error: error instanceof Error ? error : new Error(String(error)) }
        }
      },
    )
    debugEntries.push({
      label: '生成上传任务',
      durationMs: Date.now() - taskPrepareStartedAt,
      detail: `${files.length} 个文件`,
      group: '前置操作',
    })

    const batch = await uploadBatch(taskCandidates, concurrency, reporter, '所有文件上传完成', (worker, count) =>
      Promise.all(Array.from({ length: count }, () => worker((task) => uploadFileWithRetry(client, task, reporter.interactive)))),
    )
    debugEntries.push({
      label: '上传文件',
      durationMs: batch.durationMs,
      detail: `${batch.taskCount} 个成功候选 · 并发 ${batch.workers}`,
    })

    return { results: batch.results, debugEntries }
  }

  const startTime = Date.now()
  const debugEntries: DebugTimingEntry[] = []
  const localOutputFailure = (error: Error): DeployOssResult => {
    console.log(`${getLogSymbol('danger')} ${error.message}`)
    if (!showUploadedFiles) console.log()
    if (failOnError) throw error

    return {
      success: false,
      results: [],
      outDir: resolvedOutDir,
      durationSeconds: (Date.now() - startTime) / 1000,
      uploadedBytes: 0,
      retryCount: 0,
    }
  }

  const collectFilesStartedAt = Date.now()
  let files: string[]
  try {
    files = await collectOssUploadFiles(resolvedOutDir, effectiveSkip, manifestFileName)
    if (manifestFileName) await validateManifestFilePath(resolvedOutDir, resolveOutDirFile(manifestFileName))
  } catch (error) {
    return localOutputFailure(error instanceof Error ? error : new Error(String(error)))
  }
  debugEntries.push({
    label: '扫描本地文件',
    durationMs: Date.now() - collectFilesStartedAt,
    detail: `${files.length} 个文件`,
    group: '前置操作',
  })

  const client = new oss({ region, accessKeyId, accessKeySecret, secure, bucket, ...props })

  console.log()
  console.log(renderDeploymentStart(
    `${bucket} · ${region}`,
    normalizedAlias ? `${normalizedUploadDir || '/'} · ${normalizedAlias}` : normalizedUploadDir || '/',
    files.length, resolvedOutDir, [
      `并发 ${concurrency}`,
      `覆盖 ${overwrite ? '允许' : '禁止'}`,
      manifestFileName ? `清单 ${manifestFileName}` : '清单关闭',
      `最多尝试 ${retryTimes} 次`,
    ],
  ))

  let completedResults: UploadResult[] = []

  try {
    const uploadExecution = await uploadFilesInBatches(client, files)
    const { results, debugEntries: uploadDebugEntries } = uploadExecution
    completedResults = results
    if (debug) {
      debugEntries.push(...uploadDebugEntries)
    }

    const uploadedFileFailedCount = results.filter((result) => !result.success).length
    let manifestUrl: string | undefined
    let finalResults = results

    if (uploadedFileFailedCount > 0 && failOnError) {
      if (showUploadedFiles) {
        printUploadedFiles(results)
      }
      throw new Error(`Failed to upload ${uploadedFileFailedCount} of ${results.length} files`)
    }

    if (manifestFileName && uploadedFileFailedCount === 0) {
      const manifestDeployment = await deployOssManifest({
        results,
        fileName: manifestFileName,
        run: manifestRun,
        uploadDir: normalizedUploadDir,
        configBase,
        alias: normalizedAlias,
        debug,
        outDir: resolvedOutDir,
        concurrency,
        resolveOutDirFile,
        upload: (task) => uploadFileWithRetry(client, task, false),
      })
      finalResults = [...results, manifestDeployment.result]
      completedResults = finalResults
      if (debug) debugEntries.push(...manifestDeployment.debugEntries)
      if (!manifestDeployment.result.success) {
        throw manifestDeployment.result.error || new Error(`Failed to upload manifest: ${manifestFileName}`)
      }
      manifestUrl = manifestDeployment.url
    } else if (manifestFileName && uploadedFileFailedCount > 0) {
      console.warn(`${getLogSymbol('warning')} 有文件上传失败，已跳过清单文件`)
    }

    const totals = uploadTotals(finalResults)
    const durationSeconds = (Date.now() - startTime) / 1000

    if (effectiveAutoDelete) {
      try {
        const cleanupStartedAt = Date.now()
        await removeEmptyDirectories(resolvedOutDir)
        if (debug) {
          debugEntries.push({
            label: '清理空目录',
            durationMs: Date.now() - cleanupStartedAt,
          })
        }
      } catch (error) {
        console.warn(`${getLogSymbol('warning')} 清理空目录失败: ${error}`)
      }
    }

    console.log(renderDeploymentResult(finalResults, totals, durationSeconds,
      manifestUrl ? { label: '清单', value: chalk.cyan(manifestUrl), preserveValue: true, wrapValue: false } : undefined,
      manifestUrl ? `${results.length} 个产物 + 1 个清单 · 全部成功` : undefined,
    ))

    if (showUploadedFiles) {
      printUploadedFiles(finalResults)
    }

    if (debug) {
      debugEntries.push({
        label: '总耗时',
        durationMs: Date.now() - startTime,
      })
      console.log(renderDebugPanel(debugEntries))
    }

    if (!showUploadedFiles) console.log()
    return {
      success: totals.failedCount === 0,
      results: finalResults,
      outDir: resolvedOutDir,
      durationSeconds,
      uploadedBytes: totals.uploadedBytes,
      retryCount: totals.retryCount,
      manifestUrl,
    }
  } catch (error) {
    console.log(`\n${getLogSymbol('danger')} 上传过程中发生错误: ${error}\n`)
    if (debug && debugEntries.length > 0) {
      debugEntries.push({
        label: '失败前耗时',
        durationMs: Date.now() - startTime,
      })
      console.log(renderDebugPanel(debugEntries))
    }
    if (failOnError) {
      console.log()
      throw error instanceof Error ? error : new Error(String(error))
    }

    if (showUploadedFiles) {
      printUploadedFiles(completedResults)
    }

    const { uploadedBytes, retryCount } = uploadTotals(completedResults)

    console.log()
    return {
      success: false,
      results: completedResults,
      outDir: resolvedOutDir,
      durationSeconds: (Date.now() - startTime) / 1000,
      uploadedBytes,
      retryCount,
    }
  }
}
