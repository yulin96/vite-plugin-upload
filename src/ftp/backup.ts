import { FileType, type Client, type FileInfo } from 'basic-ftp'
import chalk from 'chalk'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { resolveOutDirFile } from '../shared/fs'
import { formatTimestamp, normalizePathSegments, toError } from '../shared/path'
import type { TerminalReporter } from '../shared/terminal-reporter'
import type { BackupSummary } from './types'
import { createTempDir, createZipFile, normalizeRemotePath, resolveDisplayUrl } from './utils/file'

const BACKUP_ZIP_RE = /^backup_\d{8}_\d{6}(?:_\d+)?\.zip$/i
const isSafeName = (name: string) => Boolean(name) && name !== '.' && name !== '..' && !/[\\/\0]|^[a-zA-Z]:/.test(name)

const listedNames = (entries: FileInfo[]) => new Set(entries.map(({ name }) => name.toLowerCase()))

function availableBackupName(names: Set<string>, stem: string, extension: string): string {
  let candidate = stem + extension
  for (let i = 1; names.has(candidate.toLowerCase()); i++) candidate = `${stem}_${i}${extension}`
  return candidate
}

export const renderBackupPanel = (summary: BackupSummary): string => {
  if (summary.items.length === 1) return `  ${chalk.green('✓')} ${chalk.dim('备份')}  ${chalk.cyan(summary.items[0])}`
  const preview = summary.items.slice(0, 2)
  const lines = [
    `  ${chalk.green('✓')} ${chalk.dim('备份')}  ${chalk.green(`${summary.items.length} 个文件`)}`,
    ...preview.map((item) => `          ${chalk.cyan(item)}`),
  ]
  if (summary.items.length > preview.length) lines.push(`          ${chalk.dim(`+ 还有 ${summary.items.length - preview.length} 项`)}`)
  return lines.join('\n')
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
  write: (file: string, target: string) => Promise<unknown> = client.uploadFrom.bind(client),
): Promise<BackupSummary | null> => {
  const targetUrl = resolveDisplayUrl(alias, dir)
  const spinner = reporter?.spinner(`下载远程文件中 ${chalk.yellow(`==> ${targetUrl}`)}`) ?? null
  const tempDir = createTempDir('backup')
  const dlDir = path.join(tempDir.path, 'download')
  try {
    const entries = remoteFiles ?? await client.list(dir)
    const fileName = availableBackupName(listedNames(entries), `backup_${formatTimestamp()}`, '.zip')
    const downloaded = await downloadRemoteTree(client, dir, dlDir, [], entries)
    if (!downloaded.length) { spinner?.warn('未找到可备份的远程文件'); return null }
    if (showBackFile) {
      spinner?.clear()
      console.log(chalk.cyan(`\n开始备份远程文件，共 ${downloaded.length} 个文件:`))
      downloaded.forEach((f) => console.log(chalk.gray(`  - ${f.remotePath} (${f.size} bytes)`)))
    }
    const zipPath = path.join(tempDir.path, fileName)
    const remotePath = normalizeRemotePath(dir, fileName)
    await createZipFile(dlDir, zipPath)
    if (spinner) spinner.text = `压缩完成, 准备上传 ${chalk.yellow(`==> ${resolveDisplayUrl(alias, remotePath)}`)}`
    await write(zipPath, remotePath)
    spinner?.stop()
    return { title: '备份完成', items: [resolveDisplayUrl(alias, remotePath)] }
  } catch (error) {
    spinner?.fail('备份失败')
    throw error
  } finally {
    tempDir.cleanup()
  }
}

export const createSingleBackup = async (
  client: Client, dir: string, alias: string, singleBackFiles: string[], showBackFile = false, reporter?: TerminalReporter, remoteFiles?: FileInfo[],
  write: (file: string, target: string) => Promise<unknown> = client.uploadFrom.bind(client),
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

    const listings = new Map<string, { types: Map<string, FileType>; names: Set<string> }>()
    const listDir = async (remoteDir: string) => {
      let listing = listings.get(remoteDir)
      if (!listing) {
        const entries = remoteDir === dir && remoteFiles ? remoteFiles : await client.list(remoteDir)
        listing = { types: new Map(entries.map((e) => [e.name, e.type])), names: listedNames(entries) }
        listings.set(remoteDir, listing)
      }
      return listing
    }
    const backedUp: string[] = []
    for (const fileName of tasks) {
      try {
        const parts = fileName.split('/')
        let remoteDir = dir, ok = true
        for (const seg of parts.slice(0, -1)) {
          const type = (await listDir(remoteDir)).types.get(seg)
          if (type !== FileType.Directory && type !== FileType.Unknown) { ok = false; break }
          remoteDir = normalizeRemotePath(remoteDir, seg)
        }
        if (!ok) continue
        const { types, names } = await listDir(remoteDir)
        const type = types.get(path.posix.basename(fileName))
        if (type === undefined || type === FileType.Directory || type === FileType.SymbolicLink) continue

        const localPath = resolveOutDirFile(tempDir.path, fileName)
        await mkdir(path.dirname(localPath), { recursive: true })
        const { name, ext } = path.posix.parse(fileName)
        const backupBase = availableBackupName(names, `${name}.${timestamp}`, ext)
        const backupRemote = normalizeRemotePath(remoteDir, backupBase)

        await client.downloadTo(localPath, normalizeRemotePath(dir, fileName))
        await write(localPath, backupRemote)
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
