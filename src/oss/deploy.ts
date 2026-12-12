import oss from 'ali-oss'
import chalk from 'chalk'
import { resolve } from 'node:path'
import { mapWithConcurrency } from '../shared/concurrency'
import {
  finishDeployDisplay, logDeployError, prepareLocalFiles, printUploadedFiles, renderDeploymentStart, timed, uploadTotals, type DebugTimingEntry, type TerminalRow,
} from '../shared/deploy-output'
import { deploymentHashes, type HashContext } from '../shared/deploy-plugin'
import { cleanupUploadedFiles, resolveOutDirFile } from '../shared/fs'
import { compareCodeUnit, toError } from '../shared/path'
import { getLogSymbol } from '../shared/terminal'
import { TerminalReporter } from '../shared/terminal-reporter'
import { runUploadWithRetry, uploadBatch } from '../shared/upload-batch'
import { createObjectReader, manifestDigest, metadataConcurrency, resourceCache, unchangedVersion } from './incremental'
import { createManifestContents, deployOssManifest, prepareManifestResources } from './manifest'
import type { DeployOssOption, DeployOssResult, UploadResult, UploadTask } from './types'
import { normalizeObjectKey, normalizeOssUrlBase, normalizePathSegments, normalizeSlash, resolveManifests, resolveRemoteManifestUrl } from './utils/path'

export const deployOss = async (option: DeployOssOption): Promise<DeployOssResult> => {
  const raw = (option || {}) as DeployOssOption & HashContext
  const {
    accessKeyId, accessKeySecret, region, bucket, configBase, uploadDir, alias, skip,
    incremental = true, overwrite = true, secure = true, autoDelete = false, open = true, debug = false, fancy = true,
    showUploadedFiles = false, noCache = false, failOnError = true, concurrency = 5, retryTimes = 3,
    multipartThreshold = 10 * 1024 * 1024, partSize = 1024 * 1024,
    multipartConcurrency = Math.max(1, Math.min(concurrency, 4)), manifest = false, outDir = 'dist', [deploymentHashes]: hashes, ...props
  } = raw

  hashes?.clear()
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
  let manifests: ReturnType<typeof resolveManifests> = []
  try { manifests = resolveManifests(manifest) } catch (e) { errors.push(toError(e).message) }
  if (errors.length) throw new Error(`vite-plugin-deploy-oss 配置错误:\n${errors.map((e) => `  - ${e}`).join('\n')}`)

  const normalizedUploadDir = normalizePathSegments(uploadDir)
  const normalizedAlias = alias ? normalizeOssUrlBase(alias).join('') : undefined
  const effectiveAutoDelete = manifests.length ? false : autoDelete
  const reporter = new TerminalReporter({ fancy })
  const startTime = Date.now()
  const debugEntries: DebugTimingEntry[] = []
  const publicUrl = (fileName: string) => resolveRemoteManifestUrl(fileName, normalizedUploadDir, configBase, normalizedAlias)

  let files: string[]
  try {
    files = await timed(debugEntries, '扫描本地文件', () =>
      prepareManifestResources(resolvedOutDir, manifests, skip, publicUrl),
    { group: '前置操作', detail: (list) => `${list.length} 个文件` })
  } catch (error) {
    const err = toError(error)
    console.log(`${getLogSymbol('danger')} ${err.message}`)
    if (!showUploadedFiles) console.log()
    if (failOnError) throw err
    return { success: false, results: [], outDir: resolvedOutDir, durationSeconds: (Date.now() - startTime) / 1000, uploadedBytes: 0, retryCount: 0 }
  }

  const client = new oss({ region, accessKeyId, accessKeySecret, secure, bucket, ...props })
  console.log()
  console.log(renderDeploymentStart('OSS', `${bucket} · ${region}`, normalizedUploadDir || '/', files.length, resolvedOutDir))

  const readObject = createObjectReader(client, retryTimes)
  const uploadOne = (task: UploadTask & { md5?: string; version?: number }, silentLogs: boolean): Promise<UploadResult> => {
    const useMultipart = task.size >= multipartThreshold
    let checkpoint: oss.Checkpoint | undefined
    const headers = {
      'x-oss-storage-class': 'Standard',
      'x-oss-object-acl': 'default',
      'Cache-Control': task.cacheControl || resourceCache(task.relativeFilePath, noCache),
      ...(incremental && task.md5 ? { 'x-oss-meta-vite-md5': task.md5 } : {}),
      ...(task.version ? { 'x-oss-meta-vite-version': String(task.version) } : {}),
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
      onFail: (err) => { if (!silentLogs) console.log(`${getLogSymbol('danger')} ${task.relativeFilePath}  ${err.message}`) },
    })
  }

  let completedResults: UploadResult[] = []
  const manifestUrls: string[] = []
  const manifestRows: TerminalRow[] = []
  try {
    const candidates = await timed(debugEntries, '生成上传任务', () =>
      prepareLocalFiles(files, concurrency, (rel) => ({ filePath: resolveOutDirFile(resolvedOutDir, rel), name: normalizeObjectKey(normalizedUploadDir, rel) }), incremental || Boolean(hashes), hashes),
    { group: '前置操作', detail: `${files.length} 个文件` })

    const planned = incremental ? await timed(debugEntries, '增量对比', () =>
      mapWithConcurrency(candidates, metadataConcurrency, async (file) => {
        if (!file.md5) return file
        const remote = await readObject(file.name)
        const skipped = remote?.md5 === file.md5 && remote.size === file.size && remote.cache === resourceCache(file.relativeFilePath, noCache)
        return { ...file, skipped }
      })) : candidates
    const batch = await uploadBatch(planned, concurrency, reporter, '所有文件上传完成', (worker, count) =>
      Promise.all(Array.from({ length: count }, () => worker((task) => uploadOne(task, reporter.interactive)))),
    )
    if (debug) debugEntries.push({ label: '上传文件', durationMs: batch.durationMs, detail: `${batch.taskCount} 个成功候选 · 并发 ${batch.workers}` })

    const { results } = batch
    completedResults = results
    if (effectiveAutoDelete) {
      await timed(debugEntries, '清理本地文件', () => cleanupUploadedFiles(resolvedOutDir, results))
    }
    const failedFiles = results.reduce((count, r) => count + Number(!r.success), 0)
    if (failedFiles && failOnError) {
      if (showUploadedFiles) printUploadedFiles(results)
      throw new Error(`Failed to upload ${failedFiles} of ${results.length} files`)
    }

    const resourceCount = results.length
    if (manifests.length && !failedFiles) {
      const contents = await timed(debugEntries, '计算清单校验值', () =>
        createManifestContents(candidates.map((f) => ({ ...f, file: f.filePath })), concurrency, configBase, normalizedAlias), { group: '清单处理' })
      if (incremental) contents.files.sort((a, b) => compareCodeUnit(a.file, b.file))
      const version = incremental ? await unchangedVersion(readObject,
        manifests.map(({ fileName, run }) => ({ key: normalizeObjectKey(normalizedUploadDir, fileName), run })),
        contents.files) : undefined
      if (version) contents.version = version
      for (const { fileName, run } of manifests) {
        const payload = { ...contents, run }
        const deployed = await deployOssManifest({
          payload, fileName,
          uploadDir: normalizedUploadDir, configBase, alias: normalizedAlias, outDir: resolvedOutDir,
          upload: async (task) => version
            ? { file: task.filePath, relativeFilePath: task.relativeFilePath, name: task.name, size: task.size, success: true, skipped: true, retries: 0 }
            : uploadOne(incremental ? { ...task, md5: manifestDigest(payload).md5, version: payload.version } : task, false),
        })
        results.push(deployed.result)
        if (debug) debugEntries.push(...deployed.debugEntries)
        if (!deployed.result.success) throw deployed.result.error || new Error(`Failed to upload manifest: ${fileName}`)
        const manifestUrl = configBase?.trim() || normalizedAlias?.trim()
          ? deployed.url
          : client.generateObjectUrl(deployed.result.name)
        manifestUrls.push(manifestUrl)
        manifestRows.push({ label: '清单', value: chalk.cyan(manifestUrl) })
      }
    } else if (manifests.length && failedFiles) {
      console.warn(`${getLogSymbol('warning')} 有文件上传失败，已跳过清单文件`)
    }

    const totals = uploadTotals(results)
    const durationSeconds = finishDeployDisplay(results, totals, startTime, {
      showUploadedFiles, debug, debugEntries,
      extraRows: manifestRows,
      successText: manifestUrls.length ? `${resourceCount} 个产物 + ${manifestUrls.length} 个清单` : undefined,
    })
    if (!showUploadedFiles) console.log()
    return {
      success: totals.failedCount === 0, results, outDir: resolvedOutDir,
      durationSeconds, uploadedBytes: totals.uploadedBytes, retryCount: totals.retryCount,
      manifestUrl: manifestUrls[0], ...(manifestUrls.length ? { manifestUrls } : {}),
    }
  } catch (error) {
    logDeployError(error, debug, debugEntries, startTime)
    for (const { label, value } of manifestRows) console.log(`    ${chalk.dim(label)}  ${value}`)
    if (failOnError) { console.log(); throw toError(error) }
    if (showUploadedFiles) printUploadedFiles(completedResults)
    const { uploadedBytes, retryCount } = uploadTotals(completedResults)
    console.log()
    return {
      success: false, results: completedResults, outDir: resolvedOutDir, durationSeconds: (Date.now() - startTime) / 1000, uploadedBytes, retryCount,
      ...(manifestUrls.length ? { manifestUrl: manifestUrls[0], manifestUrls } : {}),
    }
  }
}
