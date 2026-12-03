import { FileType, type Client, type FileInfo } from 'basic-ftp'
import chalk from 'chalk'
import dayjs from 'dayjs'
import fs from 'node:fs'
import path from 'node:path'
import type { TerminalReporter, TerminalSpinner } from '../shared/terminal-reporter'
import type { BackupSummary } from './types'
import { createTempDir, createZipFile } from './utils/file'
import { normalizeRemotePath, normalizeSelectionPath, resolveDisplayUrl } from './utils/path'
import { getPanelDot, renderPanel } from '../shared/terminal'

const backupArchivePattern = /^backup_\d{8}_\d{6}\.zip$/i

export const renderBackupPanel = (summary: BackupSummary): string => {
  const previewItems = summary.items.slice(0, 2)
  const rows = [
    { label: '结果:', value: chalk.green(`${summary.items.length} 个备份文件`) },
    ...previewItems.map((item, index) => ({
      label: `文件 ${index + 1}:`,
      value: chalk.cyan(item),
      preserveValue: true,
    })),
  ]

  if (summary.items.length > previewItems.length) {
    rows.push({
      label: '其余:',
      value: chalk.gray(`还有 ${summary.items.length - previewItems.length} 个备份项未展开`),
    })
  }

  return renderPanel(`${getPanelDot('success')} ${summary.title}`, rows, 'success')
}

const downloadRemoteFilesForBackup = async (
  client: Client,
  remoteDir: string,
  localDir: string,
  downloadedFiles: Array<{ remotePath: string; size: number }> = [],
) => {
  if (!fs.existsSync(localDir)) fs.mkdirSync(localDir, { recursive: true })
  const remoteEntries = await client.list(remoteDir)

  for (const entry of remoteEntries) {
    const remotePath = normalizeRemotePath(remoteDir, entry.name)
    const localPath = path.join(localDir, entry.name)

    if (entry.type === FileType.Directory) {
      await downloadRemoteFilesForBackup(client, remotePath, localPath, downloadedFiles)
      continue
    }
    if (entry.type === FileType.SymbolicLink || backupArchivePattern.test(entry.name)) continue
    if (entry.type === FileType.File) {
      await client.downloadTo(localPath, remotePath)
      downloadedFiles.push({ remotePath, size: entry.size })
      continue
    }

    try {
      await client.downloadTo(localPath, remotePath)
      downloadedFiles.push({ remotePath, size: entry.size })
    } catch (downloadError) {
      try {
        await downloadRemoteFilesForBackup(client, remotePath, localPath, downloadedFiles)
      } catch {
        throw downloadError
      }
    }
  }

  return downloadedFiles
}

export const createBackupFile = async (
  client: Client,
  dir: string,
  alias: string,
  showBackFile = false,
  reporter?: TerminalReporter,
): Promise<BackupSummary | null> => {
  const targetUrl = resolveDisplayUrl(alias, dir)
  const backupSpinner = reporter?.spinner(`创建备份文件中 ${chalk.yellow(`==> ${targetUrl}`)}`) ?? null
  const fileName = `backup_${dayjs().format('YYYYMMDD_HHmmss')}.zip`
  const tempDir = createTempDir('backup-download')
  const zipTempDir = createTempDir('backup-zip')
  const zipFilePath = path.join(zipTempDir.path, fileName)

  try {
    if (backupSpinner) backupSpinner.text = `下载远程文件中 ${chalk.yellow(`==> ${targetUrl}`)}`
    const downloadedFiles = await downloadRemoteFilesForBackup(client, dir, tempDir.path)

    if (downloadedFiles.length === 0) {
      backupSpinner?.warn('未找到可备份的远程文件')
      return null
    }

    if (showBackFile) {
      backupSpinner?.clear()
      console.log(chalk.cyan(`\n开始备份远程文件，共 ${downloadedFiles.length} 个文件:`))
      downloadedFiles.forEach((file) => console.log(chalk.gray(`  - ${file.remotePath} (${file.size} bytes)`)))
    }

    if (backupSpinner) backupSpinner.text = `下载远程文件成功 ${chalk.yellow(`==> ${targetUrl}`)}`
    await createZipFile(tempDir.path, zipFilePath)
    const backupRemotePath = normalizeRemotePath(dir, fileName)
    if (backupSpinner) {
      backupSpinner.text = `压缩完成, 准备上传 ${chalk.yellow(`==> ${resolveDisplayUrl(alias, backupRemotePath)}`)}`
    }
    await client.uploadFrom(zipFilePath, backupRemotePath)
    backupSpinner?.stop()
    return { title: '备份完成', items: [resolveDisplayUrl(alias, backupRemotePath)] }
  } catch (error) {
    backupSpinner?.fail('备份失败')
    throw error
  } finally {
    tempDir.cleanup()
    zipTempDir.cleanup()
  }
}

export const createSingleBackup = async (
  client: Client,
  dir: string,
  alias: string,
  singleBackFiles: string[],
  showBackFile = false,
  reporter?: TerminalReporter,
  remoteFiles?: FileInfo[],
): Promise<BackupSummary | null> => {
  const timestamp = dayjs().format('YYYYMMDD_HHmmss')
  const backupSpinner = reporter?.spinner(`备份指定文件中 ${chalk.yellow(`==> ${resolveDisplayUrl(alias, dir)}`)}`) ?? null
  const tempDir = createTempDir('single-backup')
  let backupProgressSpinner: TerminalSpinner | null = null

  try {
    const normalizedSingleBackFiles = singleBackFiles
      .map((fileName) => normalizeSelectionPath(fileName))
      .map((fileName) => fileName.split('/').filter((segment) => segment && segment !== '.').join('/'))
      .filter((fileName) => !fileName.split('/').includes('..'))
      .filter(Boolean)
    const backupTasks = Array.from(new Set(normalizedSingleBackFiles)).map((fileName) => ({ fileName }))

    if (backupTasks.length === 0) {
      backupSpinner?.warn('未找到需要备份的文件')
      return null
    }

    backupSpinner?.stop()
    if (showBackFile) {
      console.log(chalk.cyan(`\n开始单文件备份，共 ${backupTasks.length} 个文件:`))
      backupTasks.forEach((task) => console.log(chalk.gray(`  - ${task.fileName}`)))
    }
    backupProgressSpinner = reporter?.spinner('正在备份文件...') ?? null

    const backedUpFiles: string[] = []
    const directoryListings = new Map<string, FileInfo[]>()
    if (remoteFiles) directoryListings.set(dir, remoteFiles)
    const listDirectory = async (remoteDir: string) => {
      let entries = directoryListings.get(remoteDir)
      if (!entries) {
        entries = await client.list(remoteDir)
        directoryListings.set(remoteDir, entries)
      }
      return entries
    }
    for (const { fileName } of backupTasks) {
      try {
        const parts = fileName.split('/')
        let remoteDir = dir
        let parentExists = true
        for (const segment of parts.slice(0, -1)) {
          if (!(await listDirectory(remoteDir)).some((entry) => entry.name === segment && entry.type === FileType.Directory)) {
            parentExists = false
            break
          }
          remoteDir = normalizeRemotePath(remoteDir, segment)
        }
        if (!parentExists || !(await listDirectory(remoteDir)).some((entry) => entry.name === parts.at(-1))) continue
        const localTempPath = path.join(tempDir.path, fileName)
        const localTempDir = path.dirname(localTempPath)
        if (!fs.existsSync(localTempDir)) fs.mkdirSync(localTempDir, { recursive: true })
        const fileDir = path.posix.dirname(fileName)
        const fileBaseName = path.posix.basename(fileName)
        const extIndex = fileBaseName.lastIndexOf('.')
        const name = extIndex > -1 ? fileBaseName.slice(0, extIndex) : fileBaseName
        const ext = extIndex > -1 ? fileBaseName.slice(extIndex) : ''
        const backupFileName = `${name}.${timestamp}${ext}`
        const backupRelativePath = fileDir === '.' ? backupFileName : normalizeRemotePath(fileDir, backupFileName)
        const sourceRemotePath = normalizeRemotePath(dir, fileName)
        const backupRemotePath = normalizeRemotePath(dir, backupRelativePath)

        await client.downloadTo(localTempPath, sourceRemotePath)
        await client.uploadFrom(localTempPath, backupRemotePath)
        backedUpFiles.push(resolveDisplayUrl(alias, backupRemotePath))
      } catch (error) {
        throw new Error(`Failed to back up ${fileName}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
      }
    }

    if (backedUpFiles.length > 0) {
      backupProgressSpinner?.stop()
      return { title: '备份完成', items: backedUpFiles }
    }
    backupProgressSpinner?.warn('未找到可备份的远程文件')
    return null
  } catch (error) {
    if (backupProgressSpinner) backupProgressSpinner.fail('备份过程中发生错误')
    else backupSpinner?.fail('备份过程中发生错误')
    throw error
  } finally {
    tempDir.cleanup()
  }
}
