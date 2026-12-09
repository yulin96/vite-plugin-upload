import chalk from 'chalk'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Readable } from 'node:stream'
import yazl from 'yazl'
import { scanOutputDirectory, walkDirectory } from '../../shared/fs'
import { compareCodeUnit, normalizePathSegments, normalizeSlash, normalizeUrlLikeBase, toError } from '../../shared/path'
import { isHtmlFile } from '../../shared/upload-queue'
import type { TempDir, UploadResult } from '../types'

export const normalizeFtpUploadPath = (targetPath: string): string => {
  const normalized = normalizePathSegments(targetPath.trim())
  return normalized ? `/${normalized}` : '/'
}

export const normalizeRemotePath = (targetDir: string, relativeFilePath: string): string => {
  const root = normalizeFtpUploadPath(targetDir), rel = normalizePathSegments(relativeFilePath)
  return !rel ? root : root === '/' ? `/${rel}` : `${root}/${rel}`
}

export const resolveDisplayUrl = (alias: string | undefined, targetPath: string): string => {
  const target = normalizeFtpUploadPath(targetPath)
  if (!alias) return target
  const base = normalizeUrlLikeBase(alias).replace(/\/+$/, ''), rel = normalizePathSegments(target)
  return !rel ? base : base ? `${base}/${rel}` : `/${rel}`
}

export async function resolveFtpPageUrls(alias: string, targetDir: string, results: UploadResult[]): Promise<string[]> {
  if (!alias) return []
  const pages = results.filter(({ relativeFilePath }) => isHtmlFile(relativeFilePath))
  if (!pages.length) return [resolveDisplayUrl(alias, targetDir)]

  const mapped = (await Promise.all(pages.map(async (page) => {
    const html = await fs.promises.readFile(page.file, 'utf8').catch(() => '')
    return html.includes('<meta name="vite-plugin-upload-manifest"') ? page : null
  }))).filter((page) => page !== null)

  return (mapped.length ? mapped : pages)
    .filter(({ success }) => success)
    .sort((a, b) => Number(b.relativeFilePath === 'index.html') - Number(a.relativeFilePath === 'index.html')
      || compareCodeUnit(a.relativeFilePath, b.relativeFilePath))
    .map(({ name }) => {
      const encoded = name.split('/').map(encodeURIComponent).join('/')
      return resolveDisplayUrl(alias, encoded).replace(/\/index\.html$/, '/')
    })
}

export const getFtpUploadFiles = (outDir: string): string[] =>
  scanOutputDirectory(outDir, 'FTP', { includeDotFiles: true, keepBrokenSymlinks: true })

export function createTempDir(basePath: string): TempDir {
  const parent = path.join(os.tmpdir(), 'vite-plugin-deploy-ftp')
  const safe = basePath.replace(/[\\/]+/g, '-').replace(/[^a-zA-Z0-9._-]/g, '-') || 'temp'
  fs.mkdirSync(parent, { recursive: true })
  const tempPath = fs.mkdtempSync(path.join(parent, `${safe}-`))
  return {
    path: tempPath,
    cleanup: () => {
      try { fs.rmSync(tempPath, { recursive: true, force: true }) }
      catch (error) { console.warn(chalk.yellow(`⚠ 清理临时目录失败: ${tempPath}`), error) }
    },
  }
}

export async function createZipFile(sourceDir: string, outputPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(outputPath), zipFile = new yazl.ZipFile(), zipOutput = zipFile.outputStream as Readable
    const onError = (error: unknown) => { reject(toError(error)); zipOutput.destroy(); output.destroy() }
    output.on('finish', resolve).on('error', onError)
    zipFile.on('error', onError)
    zipOutput.on('error', onError)
    zipOutput.pipe(output)
    try { for (const rel of walkDirectory(sourceDir)) zipFile.addFile(path.join(sourceDir, rel), normalizeSlash(rel)); zipFile.end() }
    catch (error) { onError(error) }
  })
}
