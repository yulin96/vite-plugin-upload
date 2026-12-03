import { FileType, type Client, type FileInfo } from 'basic-ftp'
import chalk from 'chalk'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { resolveOutDirFile } from '../shared/fs'
import { formatTimestamp, normalizePathSegments, toError } from '../shared/path'
import { getPanelDot, renderPanel } from '../shared/terminal'
import type { TerminalReporter } from '../shared/terminal-reporter'
import type { BackupSummary } from './types'
import { createTempDir, createZipFile, normalizeRemotePath, resolveDisplayUrl } from './utils/file'

const BACKUP_ZIP_RE = /^backup_\d{8}_\d{6}\.zip$/i
const isSafeName = (name: string) => Boolean(name) && name !== '.' && name !== '..' && !/[\\/\0]|^[a-zA-Z]:/.test(name)

export const renderBackupPanel = (summary: BackupSummary): string => {
  const preview = summary.items.slice(0, 2)
  return renderPanel(`${getPanelDot('success')} ${summary.title}`, [
    { label: '结果:', value: chalk.green(`${summary.items.length} 个备份文件`) },
    ...preview.map((item, i) => ({ label: `文件 ${i + 1}:`, value: chalk.cyan(item), preserveValue: true })),
    ...(summary.items.length > preview.length
      ? [{ label: '其余:', value: chalk.gray(`还有 ${summary.items.length - preview.length} 个备份项未展开`) }]
      : []),
  ], 'success')
}

const downloadRemoteTree = async (
  client: Client, remoteDir: string, localDir: string, out: Array<{ remotePath: string; size: number }> = [], prefetched?: FileInfo[],
) => {
  await mkdir(localDir, { recursive: true })
  for (const entry of prefetched ?? (await client.list(remoteDir))) {
    if (!isSafeName(entry.name) || entry.type === FileType.SymbolicLink || BACKUP_ZIP_RE.test(entry.name)) continue
    const remotePath = normalizeRemotePath(remoteDir, entry.name)
    const localPath = resolveOutDirFile(localDir, entry.name)
    if (entry.type === FileType.Directory) { await downloadRemoteTree(client, remotePath, localPath, out); continue }
    try {
      await client.downloadTo(localPath, remotePath)
      out.push({ remotePath, size: entry.size })
    } catch (downloadErr) {
      if (entry.type === FileType.File) throw downloadErr
      try { await downloadRemoteTree(client, remotePath, localPath, out) } catch { throw downloadErr }
    }
  }
  return out
}

export const createBackupFile = async (
  client: Client, dir: string, alias: string, showBackFile = false, reporter?: TerminalReporter, remoteFiles?: FileInfo[],
): Promise<BackupSummary | null> => {
  const targetUrl = resolveDisplayUrl(alias, dir)
  const spinner = reporter?.spinner(`下载远程文件中 ${chalk.yellow(`==> ${targetUrl}`)}`) ?? null
  const fileName = `backup_${formatTimestamp()}.zip`
  const dlDir = createTempDir('backup-download')
  const zipDir = createTempDir('backup-zip')
  try {
    const downloaded = await downloadRemoteTree(client, dir, dlDir.path, [], remoteFiles)
    if (!downloaded.length) { spinner?.warn('未找到可备份的远程文件'); return null }
    if (showBackFile) {
      spinner?.clear()
      console.log(chalk.cyan(`\n开始备份远程文件，共 ${downloaded.length} 个文件:`))
      downloaded.forEach((f) => console.log(chalk.gray(`  - ${f.remotePath} (${f.size} bytes)`)))
    }
    const zipPath = path.join(zipDir.path, fileName)
    const remotePath = normalizeRemotePath(dir, fileName)
    await createZipFile(dlDir.path, zipPath)
    if (spinner) spinner.text = `压缩完成, 准备上传 ${chalk.yellow(`==> ${resolveDisplayUrl(alias, remotePath)}`)}`
    await client.uploadFrom(zipPath, remotePath)
    spinner?.stop()
    return { title: '备份完成', items: [resolveDisplayUrl(alias, remotePath)] }
  } catch (error) {
    spinner?.fail('备份失败')
    throw error
  } finally {
    dlDir.cleanup()
    zipDir.cleanup()
  }
}

export const createSingleBackup = async (
  client: Client, dir: string, alias: string, singleBackFiles: string[], showBackFile = false, reporter?: TerminalReporter, remoteFiles?: FileInfo[],
): Promise<BackupSummary | null> => {
  const timestamp = formatTimestamp()
  const tempDir = createTempDir('single-backup')
  let spinner = reporter?.spinner(`备份指定文件中 ${chalk.yellow(`==> ${resolveDisplayUrl(alias, dir)}`)}`) ?? null
  try {
    const tasks = Array.from(new Set(
      singleBackFiles
        .filter((n) => !/^[a-zA-Z]:|\0/.test(n.trim()))
        .map((n) => normalizePathSegments(n).split('/').filter((s) => s && s !== '.').join('/'))
        .filter((n) => Boolean(n) && !n.split('/').includes('..')),
    ))
    if (!tasks.length) { spinner?.warn('未找到需要备份的文件'); return null }
    spinner?.stop()
    if (showBackFile) {
      console.log(chalk.cyan(`\n开始单文件备份，共 ${tasks.length} 个文件:`))
      tasks.forEach((f) => console.log(chalk.gray(`  - ${f}`)))
    }
    spinner = reporter?.spinner('正在备份文件...') ?? null

    const listings = new Map<string, FileInfo[]>(remoteFiles ? [[dir, remoteFiles]] : [])
    const listDir = async (remoteDir: string) => {
      let entries = listings.get(remoteDir)
      if (!entries) { entries = await client.list(remoteDir); listings.set(remoteDir, entries) }
      return entries
    }
    const backedUp: string[] = []
    for (const fileName of tasks) {
      try {
        const parts = fileName.split('/')
        let remoteDir = dir, ok = true
        for (const seg of parts.slice(0, -1)) {
          const entries = await listDir(remoteDir)
          if (!entries.some((e) => e.name === seg && (e.type === FileType.Directory || e.type === FileType.Unknown))) { ok = false; break }
          remoteDir = normalizeRemotePath(remoteDir, seg)
        }
        if (!ok || !(await listDir(remoteDir)).some((e) => e.name === parts.at(-1) && e.type !== FileType.Directory && e.type !== FileType.SymbolicLink)) continue

        const localPath = resolveOutDirFile(tempDir.path, fileName)
        await mkdir(path.dirname(localPath), { recursive: true })
        const fileDir = path.posix.dirname(fileName), base = path.posix.basename(fileName)
        const dot = base.lastIndexOf('.')
        const backupBase = dot > 0 ? `${base.slice(0, dot)}.${timestamp}${base.slice(dot)}` : `${base}.${timestamp}`
        const backupRemote = normalizeRemotePath(dir, fileDir === '.' ? backupBase : normalizeRemotePath(fileDir, backupBase))

        await client.downloadTo(localPath, normalizeRemotePath(dir, fileName))
        await client.uploadFrom(localPath, backupRemote)
        backedUp.push(resolveDisplayUrl(alias, backupRemote))
      } catch (error) {
        throw new Error(`Failed to back up ${fileName}: ${toError(error).message}`, { cause: error })
      }
    }
    if (backedUp.length) { spinner?.stop(); return { title: '备份完成', items: backedUp } }
    spinner?.warn('未找到可备份的远程文件')
    return null
  } catch (error) {
    spinner?.fail('备份过程中发生错误')
    throw error
  } finally {
    tempDir.cleanup()
  }
}
