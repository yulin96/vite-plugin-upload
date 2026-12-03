import chalk from 'chalk'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Readable } from 'node:stream'
import yazl from 'yazl'
import type { TempDir } from '../types'
import { normalizeSlash } from './path'

export function getAllFiles(dirPath: string, arrayOfFiles: string[] = [], relativePath = '') {
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name)
    const relPath = path.join(relativePath, entry.name)
    if (entry.isDirectory() || (entry.isSymbolicLink() && fs.statSync(fullPath).isDirectory())) {
      getAllFiles(fullPath, arrayOfFiles, relPath)
    } else {
      arrayOfFiles.push(normalizeSlash(relPath))
    }
  }

  return arrayOfFiles
}

export function getFtpUploadFiles(outDir: string): string[] {
  let outDirStats: fs.Stats
  try {
    outDirStats = fs.statSync(outDir)
  } catch (error) {
    throw new Error(`FTP outDir does not exist or cannot be read: ${outDir}`, { cause: error })
  }
  if (!outDirStats.isDirectory()) throw new Error(`FTP outDir is not a directory: ${outDir}`)

  let files: string[]
  try {
    files = getAllFiles(outDir)
  } catch (error) {
    throw new Error(`Failed to scan FTP outDir: ${outDir}`, { cause: error })
  }
  if (files.length === 0) throw new Error(`FTP outDir contains no files to upload: ${outDir}`)
  return files
}

export function createTempDir(basePath: string): TempDir {
  const tempBaseDir = os.tmpdir()
  const tempParentDir = path.join(tempBaseDir, 'vite-plugin-deploy-ftp')
  const safeBasePath = basePath.replace(/[\\/]+/g, '-').replace(/[^a-zA-Z0-9._-]/g, '-') || 'temp'

  if (!fs.existsSync(tempParentDir)) {
    fs.mkdirSync(tempParentDir, { recursive: true })
  }

  const tempPath = fs.mkdtempSync(path.join(tempParentDir, `${safeBasePath}-`))

  return {
    path: tempPath,
    cleanup: () => {
      try {
        if (fs.existsSync(tempPath)) {
          fs.rmSync(tempPath, { recursive: true, force: true })
        }
      } catch (error) {
        console.warn(chalk.yellow(`⚠ 清理临时目录失败: ${tempPath}`), error)
      }
    },
  }
}

export async function createZipFile(sourceDir: string, outputPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(outputPath)
    const zipFile = new yazl.ZipFile()
    const zipOutput = zipFile.outputStream as Readable

    const handleError = (error: unknown) => {
      reject(error instanceof Error ? error : new Error(String(error)))
      zipOutput.destroy()
      output.destroy()
    }

    output.on('finish', resolve)
    output.on('error', handleError)
    zipFile.on('error', handleError)
    zipFile.outputStream.on('error', handleError)

    zipFile.outputStream.pipe(output)

    try {
      for (const relativePath of getAllFiles(sourceDir)) {
        const filePath = path.join(sourceDir, relativePath)
        zipFile.addFile(filePath, normalizeSlash(relativePath))
      }
      zipFile.end()
    } catch (error) {
      handleError(error)
    }
  })
}
