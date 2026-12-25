import { checkbox, select } from '@inquirer/prompts'
import { Client } from 'basic-ftp'
import chalk from 'chalk'
import path from 'node:path'
import { retryAsync, sleep } from '../shared/concurrency'
import {
  finishDeployDisplay, logDeployError, prepareLocalFiles, renderDeploymentStart, timed, uploadTotals, type DebugTimingEntry,
} from '../shared/deploy-output'
import { deploymentHashes, type HashContext } from '../shared/deploy-plugin'
import { compareCodeUnit, normalizeSlash, normalizeUrlLikeBase, toError } from '../shared/path'
import { getLogSymbol } from '../shared/terminal'
import { TerminalReporter } from '../shared/terminal-reporter'
import { runUploadWithRetry, uploadBatch, type UploadCandidate, type UploadWorker } from '../shared/upload-batch'
import { createBackupFile, createSingleBackup, renderBackupPanel } from './backup'
import { planFtpUpload, stateFile } from './incremental'
import { createFtpTransfer, isTransferError, type FtpWrite } from './transfer'
import type { DeployFtpOption, DeployFtpResult, DeployTargetResult, FtpConfig, FtpConnectConfig, ValidFtpConfig } from './types'
import { getFtpUploadFiles, normalizeFtpUploadPath, normalizeRemotePath, resolveFtpPageUrls } from './utils/file'

type LocalFile = Omit<UploadCandidate, 'name'>

const isValidFtp = (c: FtpConfig): c is ValidFtpConfig => Boolean(c.host?.trim() && c.user?.trim() && c.password?.trim())

const connectWithRetry = async (client: Client, cfg: FtpConnectConfig, maxRetries: number, retryDelay: number, silent: boolean) => {
  try {
    await retryAsync(maxRetries, retryDelay, async () => {
      client.ftp.verbose = false
      await client.access({ ...cfg, secure: cfg.secure ?? false })
    }, (_err, attempt, waitMs) => {
      try { client.close() } catch {}
      if (!silent) console.log(chalk.yellow(`⚠ 连接失败，${waitMs}ms 后重试 (${attempt}/${maxRetries})`))
    })
  } catch (cause) { throw new Error(`❌ FTP 连接失败，已尝试 ${maxRetries} 次: ${toError(cause).message}`, { cause }) }
}

export const deployFtp = async (option: DeployFtpOption): Promise<DeployFtpResult> => {
  const safe = (option || {}) as DeployFtpOption & HashContext
  const {
    open = true, outDir: optOutDir = 'dist', uploadPath = '', singleBack = false, singleBackFiles = ['index.html'],
    showBackFile = false, showUploadedFiles = false, debug = false, maxRetries = 3, retryDelay = 1000, transferMode = 'auto',
    [deploymentHashes]: hashes, incremental = true, autoUpload = false, fancy = true, failOnError = true, concurrency = 4,
  } = safe
  const outDir = normalizeSlash(path.resolve(optOutDir))
  if (!open) return { success: true, targets: [], outDir, totalFiles: 0, failedCount: 0 }

  const isMulti = 'ftps' in safe
  const ftpConfigs: FtpConfig[] = isMulti ? safe.ftps || [] : [{ ...safe, name: safe.name || safe.alias || safe.host }]
  const defaultFtp = isMulti ? safe.defaultFtp : undefined
  const uploadPaths = Array.isArray(uploadPath) ? uploadPath : [uploadPath]
  const validConfigs = ftpConfigs.filter(isValidFtp)
  const defaults = defaultFtp ? ftpConfigs.filter((f) => f.name === defaultFtp) : []
  const defaultConfig = defaults[0]
  const validDefault = defaultConfig && isValidFtp(defaultConfig) ? defaultConfig : undefined

  const errors: string[] = []
  if (typeof optOutDir !== 'string' || !optOutDir.trim()) errors.push('outDir is required')
  if (!uploadPaths.length) errors.push('uploadPath is required')
  uploadPaths.forEach((p, i) => { if (typeof p !== 'string' || !p.trim()) errors.push(`uploadPath${uploadPaths.length > 1 ? `[${i}]` : ''} is required`) })
  if (!['auto', 'stable', 'direct'].includes(transferMode)) errors.push('transferMode must be auto, stable or direct')
  if (!Number.isInteger(maxRetries) || maxRetries < 1) errors.push('maxRetries must be >= 1')
  if (!Number.isFinite(retryDelay) || retryDelay < 0) errors.push('retryDelay must be >= 0')
  if (!Number.isInteger(concurrency) || concurrency < 1) errors.push('concurrency must be >= 1')
  for (const c of ftpConfigs) {
    if (c.port !== undefined && (!Number.isInteger(c.port) || c.port < 1 || c.port > 65535)) {
      errors.push(`port must be an integer between 1 and 65535${c.name ? ` (${c.name})` : ''}`)
    }
  }
  if (isMulti) {
    if (!ftpConfigs.length) errors.push('ftps is required and must not be empty')
    if (defaults.length > 1) errors.push(`defaultFtp "${defaultFtp}" matches multiple servers`)
    if (defaultFtp && !defaultConfig) errors.push(`defaultFtp "${defaultFtp}" does not match any ftp.name`)
    if (autoUpload && validConfigs.length > 1 && !defaultFtp) errors.push('autoUpload with multiple FTP servers requires defaultFtp')
    if (autoUpload && defaultFtp && !validDefault) errors.push('autoUpload requires a valid defaultFtp')
    if (!validConfigs.length) errors.push('at least one ftp config requires host, user and password')
  } else {
    for (const k of ['host', 'user', 'password'] as const) if (!ftpConfigs[0]?.[k]?.trim()) errors.push(`${k} is required`)
  }
  if (errors.length) throw new Error(`配置错误:\n${errors.map((e) => `  - ${e}`).join('\n')}`)

  const normalizedUploadPaths = Array.from(new Set(uploadPaths.map(normalizeFtpUploadPath)))
  const reporter = new TerminalReporter({ fancy })

  const localStart = Date.now()
  let localFiles: LocalFile[]
  try {
    const files = getFtpUploadFiles(outDir)
    if (files.some((file) => file.split('/')[0].toLowerCase() === stateFile)) throw new Error(`Reserved FTP state path: ${stateFile}`)
    localFiles = await prepareLocalFiles(files, concurrency, (rel) =>
      ({ filePath: normalizeSlash(path.resolve(outDir, rel)) }), incremental, hashes)
    localFiles.sort((a, b) => a.error || b.error ? Number(Boolean(b.error)) - Number(Boolean(a.error)) : compareCodeUnit(a.relativeFilePath, b.relativeFilePath))
  } catch (error) {
    const err = toError(error)
    console.log(`${getLogSymbol('danger')} ${err.message}`)
    if (failOnError) throw err
    return { success: false, outDir, totalFiles: 0, failedCount: 1, targets: [{ name: 'local output', totalFiles: 0, failedCount: 1, error: err }] }
  } finally { hashes?.clear() }
  const localPrepareMs = Date.now() - localStart

  const uploadFiles = async (
    connectConfig: FtpConnectConfig, targetDir: string, preflightClient: Client,
    candidates: UploadCandidate[], transfer: ReturnType<typeof createFtpTransfer>,
  ) => {
    const debugEntries: DebugTimingEntry[] = []
    const metrics = { connectMs: 0, rootDirMs: 0, switchDirMs: 0, uploadMs: 0 }
    const ensuredDirs = new Map<string, Promise<void>>()

    const runWorker = async (worker: UploadWorker<UploadCandidate>, seed?: Client) => {
      const client = seed ?? new Client()
      let connected = Boolean(seed), rooted = Boolean(seed), curDir = ''

      const ensureDir = async (remoteDir: string) => {
        if (!rooted) { const t = Date.now(); await client.cd(targetDir); rooted = true; curDir = ''; metrics.rootDirMs += Date.now() - t }
        const relDir = remoteDir === targetDir ? '' : remoteDir.slice(targetDir.length).replace(/^\/+/, '')
        if (curDir === relDir) return
        const t = Date.now()
        if (!relDir) {
          curDir = ''; await client.cd(targetDir)
        } else if (ensuredDirs.has(relDir)) {
          await ensuredDirs.get(relDir)!
          curDir = ''; await client.cd(remoteDir)
        } else {
          let ok!: () => void, fail!: (err: unknown) => void
          const pending = new Promise<void>((res, rej) => { ok = res; fail = rej })
          pending.catch(() => {})
          ensuredDirs.set(relDir, pending)
          try {
            if (curDir) { curDir = ''; await client.cd(targetDir) }
            await client.ensureDir(relDir)
            for (let i = relDir.indexOf('/'); i !== -1; i = relDir.indexOf('/', i + 1)) {
              const p = relDir.slice(0, i)
              if (!ensuredDirs.has(p)) ensuredDirs.set(p, Promise.resolve())
            }
            ok()
          } catch (err) { ensuredDirs.delete(relDir); fail(err); throw err }
        }
        curDir = relDir
        metrics.switchDirMs += Date.now() - t
      }

      try {
        await worker((task) => runUploadWithRetry(task, maxRetries, retryDelay, async () => {
          try {
            if (!connected) {
              const t = Date.now()
              await client.access({ ...connectConfig, secure: connectConfig.secure ?? false })
              connected = true; rooted = false; curDir = ''
              metrics.connectMs += Date.now() - t
            }
            const remoteDir = normalizeSlash(path.posix.dirname(task.name))
            if (remoteDir && remoteDir !== '.') await ensureDir(remoteDir)
            const t = Date.now()
            await transfer.upload(client, task.filePath, path.posix.basename(task.name), task.size, remoteDir)
            metrics.uploadMs += Date.now() - t
          } catch (error) {
            connected = false; rooted = false; curDir = ''
            try { client.close() } catch {}
            throw error
          }
        }, {
          onRetry: (_err, attempt) => !reporter.interactive && console.log(`${chalk.yellow('⚠')} ${task.filePath} 上传失败，正在重试 (${attempt}/${maxRetries})...`),
          onFail: (err) => !reporter.interactive && console.log(`${chalk.red('✗')} ${task.filePath} => ${err.message}`),
        }))
      } finally { if (!seed) client.close() }
    }

    const batch = await uploadBatch(candidates, transferMode === 'stable' ? 1 : concurrency, reporter, '文件上传完成', (worker, count) =>
      Promise.all(Array.from({ length: count }, (_, i) => runWorker(worker, i === 0 ? preflightClient : undefined))),
    )
    debugEntries.push(
      { label: '连接累计', durationMs: metrics.connectMs },
      { label: '目录准备累计', durationMs: metrics.rootDirMs, group: '目录操作累计' },
      { label: '目录切换累计', durationMs: metrics.switchDirMs, group: '目录操作累计' },
      { label: '文件传输合计', durationMs: metrics.uploadMs, detail: `${batch.taskCount} 个文件 · ${batch.workers} 路并发 worker 耗时之和` },
      { label: '上传墙钟耗时', durationMs: batch.durationMs },
    )
    return { results: batch.results, debugEntries }
  }

  const pageMapping = new Map<string, boolean>()
  const deployTarget = async (cfg: ValidFtpConfig, targetDir: string): Promise<DeployTargetResult> => {
    const { host, port = 21, user, password, alias = '', name, secure, secureOptions } = cfg
    const normalizedAlias = alias ? normalizeUrlLikeBase(alias) : ''
    const displayName = name || host
    const resultName = normalizedUploadPaths.length > 1 ? `${displayName} ${targetDir}` : displayName
    const startTime = Date.now()
    const debugEntries: DebugTimingEntry[] = [{ label: '准备本地文件', durationMs: localPrepareMs, detail: `${localFiles.length} 个文件 · 复用文件列表`, group: '前置操作' }]

    console.log()
    console.log(renderDeploymentStart('FTP', displayName, targetDir, localFiles.length, outDir))

    const connectConfig: FtpConnectConfig = { host, port, user, password, secure, secureOptions }
    const preflightClient = new Client()
    const transfer = createFtpTransfer(transferMode)
    // Backups and snapshots use absolute paths and run outside the worker retry loop.
    const write: FtpWrite = async (source, target) => {
      for (let attempt = 1; ; attempt++) {
        try {
          if (attempt > 1) {
            await preflightClient.access(connectConfig)
            await preflightClient.cd(targetDir)
          }
          await transfer.upload(preflightClient, source, target)
          return
        } catch (error) {
          if (attempt >= maxRetries || !isTransferError(error)) throw error
          preflightClient.close()
          await sleep(retryDelay * attempt)
        }
      }
    }
    const spinner = reporter.spinner(`连接到 ${displayName}...`)
    try {
      await timed(debugEntries, '预检连接', () => connectWithRetry(preflightClient, connectConfig, maxRetries, retryDelay, Boolean(spinner)), { group: '前置操作' })
      spinner?.stop()
      await timed(debugEntries, '确认目标目录', () => preflightClient.ensureDir(targetDir), { group: '前置操作', detail: targetDir })

      const candidates = localFiles.map((f) => ({ ...f, name: normalizeRemotePath(targetDir, f.relativeFilePath) }))
      const plan = await timed(debugEntries, '对比远端文件', () =>
        planFtpUpload(preflightClient, targetDir, candidates, incremental, write))
      if (plan.changed.length && (singleBack || !autoUpload)) {
        const fileList = plan.listing
        const backupFiles = !incremental ? singleBackFiles : singleBackFiles.filter((file) =>
          plan.changed.some((task) => task.name === normalizeRemotePath(targetDir, path.posix.normalize(normalizeSlash(file)))))
        const shouldBackup = fileList.length > 0 && (singleBack ? backupFiles.length > 0 : (await select({ message: `是否备份 ${displayName} 的远程文件`, choices: ['否', '是'], default: '否' })) === '是')
        if (shouldBackup) {
          const summary = await timed(debugEntries, '执行备份', () =>
            singleBack
              ? createSingleBackup(preflightClient, targetDir, normalizedAlias, backupFiles, showBackFile, reporter, fileList, write)
              : createBackupFile(preflightClient, targetDir, normalizedAlias, showBackFile, reporter, fileList, write),
          { group: '前置操作', detail: (s) => (s ? `${s.items.length} 个备份文件` : '未生成备份') })
          if (summary) console.log(renderBackupPanel(summary))
        } else if (debug) {
          debugEntries.push({ label: '执行备份', durationMs: 0, detail: fileList.length ? '手动跳过' : '远端为空，跳过', group: '前置操作' })
        }
      }

      await plan.invalidate()
      const { results, debugEntries: uploadDebug } = await uploadFiles(connectConfig, targetDir, preflightClient, candidates, transfer)
      if (debug) debugEntries.push(...uploadDebug)
      const totals = uploadTotals(results)
      if (!totals.failedCount) await plan.commit()
      const pageUrls = await resolveFtpPageUrls(normalizedAlias, targetDir, results, pageMapping)
      finishDeployDisplay(results, totals, startTime, {
        showUploadedFiles, debug, debugEntries,
        extraRows: pageUrls.map((url) => ({ label: '访问', value: chalk.cyan(url) })),
      })
      return { name: resultName, totalFiles: results.length, failedCount: totals.failedCount, skippedCount: results.length - plan.changed.length, uploadedBytes: totals.uploadedBytes }
    } catch (error) {
      spinner?.stop()
      logDeployError(error, debug, debugEntries, startTime)
      return { name: resultName, totalFiles: localFiles.length, failedCount: localFiles.length || 1, error: toError(error) }
    } finally {
      await transfer.cleanup(preflightClient, connectConfig)
      preflightClient.close()
    }
  }

  const selectConfigs = async (): Promise<ValidFtpConfig[]> => {
    if (!autoUpload) {
      console.log()
      if ((await select({ message: '是否上传FTP', choices: ['是', '否'], default: '是' })) === '否') return []
    }
    if (!isMulti) return validConfigs
    if (validDefault) return [validDefault]
    if (defaultConfig) console.log(chalk.yellow(`⚠ 默认FTP配置 "${defaultFtp}" 缺少必需参数，将进行手动选择`))
    const invalid = ftpConfigs.filter((c) => !isValidFtp(c))
    if (invalid.length) {
      console.log(chalk.yellow('\n以下FTP配置缺少必需参数，已从选择列表中排除:'))
      for (const c of invalid) console.log(chalk.yellow(`  - ${c.name || '未命名'}: 缺少 ${(['host', 'user', 'password'] as const).filter((k) => !c[k]?.trim()).join(', ')}`))
      console.log()
    }
    return autoUpload ? validConfigs : checkbox({
      message: '选择要上传的FTP服务器（可多选）',
      choices: validConfigs.map((ftp) => ({ name: ftp.name || ftp.host, value: ftp })),
      required: true,
    })
  }

  const targets: DeployTargetResult[] = []
  for (const cfg of await selectConfigs()) for (const targetDir of normalizedUploadPaths) targets.push(await deployTarget(cfg, targetDir))
  const failedTargets = targets.filter((t) => t.failedCount > 0)
  if (failedTargets.length && failOnError) { console.log(); throw new Error(`Failed to deploy ${failedTargets.length} of ${targets.length} FTP targets`) }
  if (!showUploadedFiles) console.log()
  return {
    success: failedTargets.length === 0, targets, outDir,
    skippedCount: targets.reduce((s, t) => s + (t.skippedCount ?? 0), 0),
    uploadedBytes: targets.reduce((s, t) => s + (t.uploadedBytes ?? 0), 0),
    totalFiles: targets.reduce((s, t) => s + t.totalFiles, 0),
    failedCount: targets.reduce((s, t) => s + t.failedCount, 0),
  }
}
