import { checkbox, select } from '@inquirer/prompts'
import { Client } from 'basic-ftp'
import chalk from 'chalk'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { mapWithConcurrency } from '../shared/concurrency'
import { uploadBatch, type UploadWorker } from '../shared/upload-batch'
import { printUploadedFiles, renderDebugPanel, renderDeploymentResult, renderDeploymentStart, uploadTotals, type DebugTimingEntry } from '../shared/deploy-output'
import { TerminalReporter } from '../shared/terminal-reporter'
import { createBackupFile, createSingleBackup, renderBackupPanel } from './backup'
import type {
  DeployFtpOption,
  DeployFtpResult,
  DeployTargetResult,
  FtpConfig,
  FtpConnectConfig,
  UploadResult,
  ValidFtpConfig,
} from './types'
import { getFtpUploadFiles } from './utils/file'
import { connectWithRetry, sleep, validateFtpConfig } from './utils/ftp'
import { getLogSymbol } from '../shared/terminal'
import {
  normalizeFtpUploadPath,
  normalizeRemotePath,
  normalizeSlash,
  normalizeUrlLikeBase,
  resolveDisplayUrl,
} from './utils/path'

interface UploadDebugMetrics {
  connectMs: number
  rootDirMs: number
  switchDirMs: number
  uploadMs: number
}

interface UploadBatchExecution {
  results: UploadResult[]
  debugEntries: DebugTimingEntry[]
}

interface LocalUploadFile {
  filePath: string
  relativeFilePath: string
  size: number
  error?: Error
}

interface FtpUploadTask extends LocalUploadFile {
  name: string
}

export const deployFtp = async (option: DeployFtpOption): Promise<DeployFtpResult> => {
  const safeOption = (option || {}) as DeployFtpOption
  const {
    open = true,
    outDir: optionOutDir = 'dist',
    uploadPath = '',
    singleBack = false,
    singleBackFiles = ['index.html'],
    showBackFile = false,
    showUploadedFiles = false,
    debug = false,
    maxRetries = 3,
    retryDelay = 1000,
    autoUpload = false,
    fancy = true,
    failOnError = true,
    concurrency = 8,
  } = safeOption

  const isMultiFtp = 'ftps' in safeOption
  const ftpConfigs: FtpConfig[] =
    isMultiFtp ?
      safeOption.ftps || []
    : [{ ...safeOption, name: safeOption.name || safeOption.alias || safeOption.host }]
  const defaultFtp = isMultiFtp ? safeOption.defaultFtp : undefined
  const uploadPaths = Array.isArray(uploadPath) ? uploadPath : [uploadPath]
  const normalizedUploadPaths = Array.from(
    new Set(
      uploadPaths.map((targetPath) => (typeof targetPath === 'string' ? normalizeFtpUploadPath(targetPath) : '/')),
    ),
  )

  const outDir = normalizeSlash(path.resolve(optionOutDir))

  const reporter = new TerminalReporter({ fancy })

  if (!open) {
    return {
      success: true,
      targets: [],
      outDir,
      totalFiles: 0,
      failedCount: 0,
    }
  }

  const validConfigs = ftpConfigs.filter(validateFtpConfig)
  const defaultConfig = defaultFtp ? ftpConfigs.find((ftp) => ftp.name === defaultFtp) : undefined
  const validDefault = defaultConfig && validateFtpConfig(defaultConfig) ? defaultConfig : undefined
  const validateOptions = (): string[] => {
    const errors: string[] = []

    if (uploadPaths.length === 0) {
      errors.push('uploadPath is required')
    }

    uploadPaths.forEach((targetPath, index) => {
      if (typeof targetPath !== 'string' || targetPath.trim() === '') {
        errors.push(`uploadPath${uploadPaths.length > 1 ? `[${index}]` : ''} is required`)
      }
    })
    if (!Number.isInteger(maxRetries) || maxRetries < 1) errors.push('maxRetries must be >= 1')
    if (!Number.isFinite(retryDelay) || retryDelay < 0) errors.push('retryDelay must be >= 0')
    if (!Number.isInteger(concurrency) || concurrency < 1) errors.push('concurrency must be >= 1')

    if (isMultiFtp) {
      if (!ftpConfigs.length) {
        errors.push('ftps is required and must not be empty')
      }

      if (defaultFtp && !defaultConfig) {
        errors.push(`defaultFtp "${defaultFtp}" does not match any ftp.name`)
      }

      if (autoUpload && validConfigs.length > 1 && !defaultFtp) {
        errors.push('autoUpload with multiple FTP servers requires defaultFtp')
      }
      if (autoUpload && defaultFtp && !validDefault) {
        errors.push('autoUpload requires a valid defaultFtp')
      }
      if (validConfigs.length === 0) {
        errors.push('at least one ftp config requires host, user and password')
      }
    } else {
      const singleConfig = ftpConfigs[0]
      if (!singleConfig?.host) errors.push('host is required')
      if (!singleConfig?.user) errors.push('user is required')
      if (!singleConfig?.password) errors.push('password is required')
    }

    return errors
  }

  const uploadFileWithRetry = async (
    task: FtpUploadTask,
    context: {
      client: Client
      ensureConnected: () => Promise<void>
      ensureRemoteDir: (remoteDir: string) => Promise<void>
      markDisconnected: () => void
      debugMetrics: UploadDebugMetrics
    },
  ): Promise<UploadResult> => {
    const file = { file: task.filePath, relativeFilePath: task.relativeFilePath, name: task.name, size: task.size }
    for (let attempt = 1; ; attempt++) {
      try {
        await context.ensureConnected()

        const remoteDir = normalizeSlash(path.posix.dirname(task.name))
        if (remoteDir && remoteDir !== '.') {
          await context.ensureRemoteDir(remoteDir)
        }

        const uploadStartedAt = Date.now()
        await context.client.uploadFrom(task.filePath, path.posix.basename(task.name))
        context.debugMetrics.uploadMs += Date.now() - uploadStartedAt
        return { ...file, success: true, retries: attempt - 1 }
      } catch (error) {
        context.markDisconnected()
        try {
          context.client.close()
        } catch {
          // ignore close errors
        }

        if (attempt === maxRetries) {
          if (!reporter.interactive) {
            console.log(
              `${chalk.red('✗')} ${task.filePath} => ${error instanceof Error ? error.message : String(error)}`,
            )
          }

          return { ...file, success: false, retries: attempt - 1, error: error as Error }
        }

        if (!reporter.interactive) {
          console.log(`${chalk.yellow('⚠')} ${task.filePath} 上传失败，正在重试 (${attempt}/${maxRetries})...`)
        }
        await sleep(retryDelay * attempt)
      }
    }
  }

  const uploadFilesInBatches = async (context: {
    connectConfig: FtpConnectConfig
    files: LocalUploadFile[]
    targetDir: string
    preflightClient: Client
  }): Promise<UploadBatchExecution> => {
    const { connectConfig, files, targetDir, preflightClient } = context
    const taskPrepareStartedAt = Date.now()
    const candidates = files.map((file) => ({ ...file, name: normalizeRemotePath(targetDir, file.relativeFilePath) }))
    const debugEntries: DebugTimingEntry[] = [{
      label: '生成上传任务',
      durationMs: Date.now() - taskPrepareStartedAt,
      detail: `${files.filter((file) => !file.error).length} 个文件`,
      group: '前置操作',
    }]
    candidates.sort((left, right) => left.error || right.error
      ? Number(Boolean(right.error)) - Number(Boolean(left.error))
      : left.name.localeCompare(right.name))
    const normalizedTargetDir = normalizeFtpUploadPath(targetDir)
    const debugMetrics: UploadDebugMetrics = {
      connectMs: 0,
      rootDirMs: 0,
      switchDirMs: 0,
      uploadMs: 0,
    }

    const ensuredRelativeDirs = new Set<string>()

    const runWorker = async (worker: UploadWorker<FtpUploadTask>, seed?: Client) => {
      const client = seed ?? new Client()
      let connected = Boolean(seed)
      let currentRelativeDir = ''
      let rooted = Boolean(seed)

      const ensureConnected = async () => {
        if (connected) return
        const connectStartedAt = Date.now()
        await client.access({ ...connectConfig, secure: connectConfig.secure ?? false })
        connected = true
        rooted = false
        currentRelativeDir = ''
        debugMetrics.connectMs += Date.now() - connectStartedAt
      }

      const ensureRootDir = async () => {
        if (rooted) return
        const rootStartedAt = Date.now()
        await client.cd(normalizedTargetDir)
        rooted = true
        currentRelativeDir = ''
        debugMetrics.rootDirMs += Date.now() - rootStartedAt
      }

      const ensureRemoteDir = async (remoteDir: string) => {
        await ensureRootDir()
        const relativeDir =
          remoteDir === normalizedTargetDir ? '' : remoteDir.slice(normalizedTargetDir.length).replace(/^\/+/, '')
        if (currentRelativeDir === relativeDir) return

        const switchStartedAt = Date.now()
        if (currentRelativeDir) await client.cd(normalizedTargetDir)
        if (relativeDir) {
          if (!ensuredRelativeDirs.has(relativeDir)) {
            await client.ensureDir(relativeDir)
            ensuredRelativeDirs.add(relativeDir)
          } else {
            await client.cd(relativeDir)
          }
        }
        currentRelativeDir = relativeDir
        debugMetrics.switchDirMs += Date.now() - switchStartedAt
      }

      const markDisconnected = () => {
        connected = false
        rooted = false
        currentRelativeDir = ''
      }

      try {
        await worker((task) => uploadFileWithRetry(task, {
          client, ensureConnected, ensureRemoteDir, markDisconnected,
          debugMetrics,
        }))
      } finally {
        if (!seed) client.close()
      }
    }

    const batch = await uploadBatch(candidates, concurrency, reporter, '文件上传完成', (worker, count) =>
      Promise.all(Array.from({ length: count }, (_, index) => runWorker(worker, index === 0 ? preflightClient : undefined))),
    )

    debugEntries.push(
      {
        label: '连接累计',
        durationMs: debugMetrics.connectMs,
      },
      {
        label: '目录准备累计',
        durationMs: debugMetrics.rootDirMs,
        group: '目录操作累计',
      },
      {
        label: '目录切换累计',
        durationMs: debugMetrics.switchDirMs,
        group: '目录操作累计',
      },
      {
        label: '文件传输合计',
        durationMs: debugMetrics.uploadMs,
        detail: `${batch.taskCount} 个文件 · ${batch.workers} 路并发 worker 耗时之和`,
      },
      {
        label: '上传墙钟耗时',
        durationMs: batch.durationMs,
      },
    )

    return { results: batch.results, debugEntries }
  }

  const deploySingleTarget = async (
    ftpConfig: ValidFtpConfig,
    normalizedUploadPath: string,
  ): Promise<DeployTargetResult> => {
    const { host, port = 21, user, password, alias = '', name, secure, secureOptions } = ftpConfig
    const normalizedAlias = alias ? normalizeUrlLikeBase(alias) : ''

    const displayName = name || host
    const resultName = normalizedUploadPaths.length > 1 ? `${displayName} ${normalizedUploadPath}` : displayName
    const startTime = Date.now()
    const debugEntries: DebugTimingEntry[] = []
    const allFiles = localFiles
    debugEntries.push({
      label: '准备本地文件',
      durationMs: localPrepareMs,
      detail: `${allFiles.length} 个文件 · 复用文件列表`,
      group: '前置操作',
    })
    const totalFiles = allFiles.length

    console.log(renderDeploymentStart(
      `${displayName} · ${port === 21 ? host : `${host}:${port}`}`,
      normalizedAlias ? `${normalizedUploadPath} · ${normalizedAlias}` : normalizedUploadPath,
      totalFiles, outDir, [
        `并发 ${concurrency}`,
        singleBack ? `备份 ${singleBackFiles.join(', ')}` : '按需完整备份',
        `最多尝试 ${maxRetries} 次`,
      ],
    ))

    const connectConfig: FtpConnectConfig = { host, port, user, password, secure, secureOptions }
    const preflightClient = new Client()
    const preflightSpinner = reporter.spinner(`连接到 ${displayName}...`)

    try {
      const preflightConnectStartedAt = Date.now()
      await connectWithRetry(preflightClient, connectConfig, maxRetries, retryDelay, Boolean(preflightSpinner))
      debugEntries.push({
        label: '预检连接',
        durationMs: Date.now() - preflightConnectStartedAt,
        group: '前置操作',
      })
      if (preflightSpinner) preflightSpinner.stop()

      const ensureTargetStartedAt = Date.now()
      await preflightClient.ensureDir(normalizedUploadPath)
      debugEntries.push({
        label: '确认目标目录',
        durationMs: Date.now() - ensureTargetStartedAt,
        detail: normalizedUploadPath,
        group: '前置操作',
      })

      if (singleBack || !autoUpload) {
        const listRemoteStartedAt = Date.now()
        const fileList = await preflightClient.list()
        debugEntries.push({
          label: '读取远端文件',
          durationMs: Date.now() - listRemoteStartedAt,
          detail: `${fileList.length} 个`,
          group: '前置操作',
        })
        const shouldBackup = fileList.length > 0 && (singleBack || (await select({
          message: `是否备份 ${displayName} 的远程文件`,
          choices: ['否', '是'],
          default: '否',
        })) === '是')
        if (shouldBackup) {
          const backupStartedAt = Date.now()
          const summary = singleBack
            ? await createSingleBackup(preflightClient, normalizedUploadPath, normalizedAlias, singleBackFiles, showBackFile, reporter, fileList)
            : await createBackupFile(preflightClient, normalizedUploadPath, normalizedAlias, showBackFile, reporter)
          debugEntries.push({
            label: '执行备份',
            durationMs: Date.now() - backupStartedAt,
            detail: summary ? `${summary.items.length} 个备份文件` : '未生成备份',
            group: '前置操作',
          })
          if (summary) console.log(renderBackupPanel(summary))
        } else if (debug) {
          debugEntries.push({
            label: '执行备份',
            durationMs: 0,
            detail: fileList.length > 0 ? '手动跳过' : '远端为空，跳过',
            group: '前置操作',
          })
        }
      }

      const uploadExecution = await uploadFilesInBatches({
        connectConfig,
        files: allFiles,
        targetDir: normalizedUploadPath,
        preflightClient,
      })
      const { results, debugEntries: uploadDebugEntries } = uploadExecution
      if (debug) {
        debugEntries.push(...uploadDebugEntries)
      }

      const totals = uploadTotals(results)
      const durationSeconds = (Date.now() - startTime) / 1000
      const accessUrl = normalizedAlias ? resolveDisplayUrl(normalizedAlias, normalizedUploadPath) : ''
      console.log(renderDeploymentResult(results, totals, durationSeconds,
        accessUrl ? { label: '访问', value: chalk.cyan(accessUrl), preserveValue: true } : undefined,
      ))

      if (showUploadedFiles) {
        printUploadedFiles(results)
      }

      if (debug) {
        debugEntries.push({
          label: '总耗时',
          durationMs: Date.now() - startTime,
        })
        console.log(renderDebugPanel(debugEntries))
      }

      return { name: resultName, totalFiles: results.length, failedCount: totals.failedCount }
    } catch (error) {
      if (preflightSpinner) preflightSpinner.stop()

      console.log(`\n${getLogSymbol('danger')} 上传过程中发生错误: ${error}\n`)
      if (debug && debugEntries.length > 0) {
        debugEntries.push({
          label: '失败前耗时',
          durationMs: Date.now() - startTime,
        })
        console.log(renderDebugPanel(debugEntries))
      }
      return {
        name: resultName,
        totalFiles,
        failedCount: totalFiles > 0 ? totalFiles : 1,
        error: error instanceof Error ? error : new Error(String(error)),
      }
    } finally {
      preflightClient.close()
    }
  }

  const selectFtpConfigs = async (): Promise<ValidFtpConfig[]> => {
    if (!autoUpload) {
      console.log()
      const answer = await select({ message: '是否上传FTP', choices: ['是', '否'], default: '是' })
      if (answer === '否') return []
    }
    if (!isMultiFtp) return validConfigs
    if (validDefault) {
      console.log(chalk.blue(`使用默认FTP配置: ${defaultFtp}`))
      return [validDefault]
    }
    if (defaultConfig) {
      console.log(chalk.yellow(`⚠ 默认FTP配置 "${defaultFtp}" 缺少必需参数，将进行手动选择`))
    }
    const invalidConfigs = ftpConfigs.filter((config) => !validateFtpConfig(config))
    if (invalidConfigs.length > 0) {
      console.log(chalk.yellow('\n以下FTP配置缺少必需参数，已从选择列表中排除:'))
      for (const config of invalidConfigs) {
        const missing = (['host', 'user', 'password'] as const).filter((key) => !config[key])
        console.log(chalk.yellow(`  - ${config.name || '未命名'}: 缺少 ${missing.join(', ')}`))
      }
      console.log()
    }
    return autoUpload ? validConfigs : checkbox({
      message: '选择要上传的FTP服务器（可多选）',
      choices: validConfigs.map((ftp) => ({ name: ftp.name || ftp.host, value: ftp })),
      required: true,
    })
  }

  const deployToFtp = async (): Promise<DeployTargetResult[]> => {
    const selectedConfigs = await selectFtpConfigs()
    const deployResults: DeployTargetResult[] = []

    for (const ftpConfig of selectedConfigs) {
      for (const normalizedUploadPath of normalizedUploadPaths) {
        const targetResult = await deploySingleTarget(ftpConfig, normalizedUploadPath)
        deployResults.push(targetResult)
      }
    }

    return deployResults
  }

  const validationErrors = validateOptions()
  if (validationErrors.length > 0) {
    throw new Error(`配置错误:\n${validationErrors.map((err) => `  - ${err}`).join('\n')}`)
  }

  let localOutputError: Error | undefined
  let localFiles: LocalUploadFile[] = []
  const localPrepareStartedAt = Date.now()
  try {
    localFiles = await mapWithConcurrency(getFtpUploadFiles(outDir), concurrency, async (relativeFilePath) => {
      const filePath = normalizeSlash(path.resolve(outDir, relativeFilePath))
      try {
        return { relativeFilePath, filePath, size: (await stat(filePath)).size }
      } catch (error) {
        return { relativeFilePath, filePath, size: 0, error: error instanceof Error ? error : new Error(String(error)) }
      }
    })
  } catch (error) {
    localOutputError = error instanceof Error ? error : new Error(String(error))
  }

  if (localOutputError) {
    console.log(`${getLogSymbol('danger')} ${localOutputError.message}`)
    if (failOnError) throw localOutputError

    return {
      success: false,
      targets: [
        {
          name: 'local output',
          totalFiles: 0,
          failedCount: 1,
          error: localOutputError,
        },
      ],
      outDir,
      totalFiles: 0,
      failedCount: 1,
    }
  }

  const localPrepareMs = Date.now() - localPrepareStartedAt
  const deployResults = await deployToFtp()
  const failedTargets = deployResults.filter((target) => target.failedCount > 0)
  const totalFiles = deployResults.reduce((sum, target) => sum + target.totalFiles, 0)
  const failedCount = deployResults.reduce((sum, target) => sum + target.failedCount, 0)

  if (failedTargets.length > 0 && failOnError) {
    console.log()
    throw new Error(`Failed to deploy ${failedTargets.length} of ${deployResults.length} FTP targets`)
  }

  if (!showUploadedFiles) console.log()
  return {
    success: failedTargets.length === 0,
    targets: deployResults,
    outDir,
    totalFiles,
    failedCount,
  }
}
