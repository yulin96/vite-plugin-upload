import chalk from 'chalk'
import { formatBytes } from './progress'
import { getLogSymbol, renderInlineStats } from './terminal'
import type { TerminalReporter } from './terminal-reporter'
import { createUploadQueue, isHtmlFile } from './upload-queue'

interface UploadCandidate {
  filePath: string
  relativeFilePath: string
  name: string
  size: number
  error?: Error
}

interface UploadResult extends Omit<UploadCandidate, 'filePath'> {
  file: string
  success: boolean
  retries: number
}

export type UploadWorker<T> = (upload: (task: T) => Promise<UploadResult>) => Promise<void>

export async function uploadBatch<T extends UploadCandidate>(
  candidates: T[],
  concurrency: number,
  reporter: TerminalReporter,
  successMessage: string,
  runWorkers: (worker: UploadWorker<T>, count: number) => Promise<unknown>,
) {
  const results: UploadResult[] = []
  const tasks: T[] = []
  const failure = (task: T, error: Error): UploadResult => ({
    file: task.filePath, relativeFilePath: task.relativeFilePath, name: task.name,
    size: task.size, success: false, retries: 0, error,
  })
  for (const candidate of candidates) {
    if (candidate.error) results.push(failure(candidate, candidate.error))
    else tasks.push(candidate)
  }

  const totalFiles = candidates.length
  const totalBytes = tasks.reduce((sum, task) => sum + task.size, 0)
  const isEntry = (task: T) => isHtmlFile(task.relativeFilePath)
  const entryCount = tasks.filter(isEntry).length
  const workers = Math.max(1, Math.min(concurrency, Math.max(entryCount, tasks.length - entryCount)))
  const queue = createUploadQueue(tasks, isEntry, results.length > 0)
  const startAt = Date.now()
  let uploadedBytes = 0
  let failed = results.length
  let frameIndex = 0
  const reportEvery = Math.max(1, Math.ceil(totalFiles / 6))
  let lastReportedCompleted = -1

  const updateProgress = () => {
    const completed = results.length
    const elapsedSeconds = (Date.now() - startAt) / 1000
    if (reporter.interactive) {
      reporter.progress({ completed, totalFiles, uploadedBytes, totalBytes, elapsedSeconds, frameIndex })
    } else if (
      (completed !== 0 || totalFiles === 0) && completed !== lastReportedCompleted &&
      (completed === totalFiles || completed % reportEvery === 0)
    ) {
      const percentage = totalFiles > 0 ? Math.round(completed / totalFiles * 100) : 100
      const speed = elapsedSeconds > 0 ? uploadedBytes / elapsedSeconds : 0
      console.log(`${chalk.gray('上传进度')} ${renderInlineStats([
        chalk.bold(`${completed}/${totalFiles}`), `${percentage}%`,
        `${formatBytes(uploadedBytes)}/${formatBytes(totalBytes)}`, `${formatBytes(speed)}/s`,
      ])}`)
      lastReportedCompleted = completed
    }
  }

  const timer = reporter.interactive ? setInterval(() => {
    frameIndex++
    updateProgress()
  }, 120) : undefined
  try {
    updateProgress()
    await runWorkers(async (upload) => {
      while (true) {
        const task = await queue.next()
        if (!task) return
        const result = await upload(task)
        queue.complete(task, result.success)
        if (result.success) uploadedBytes += result.size
        else failed++
        results.push(result)
        updateProgress()
      }
    }, workers)
    for (const task of queue.skippedEntries()) {
      results.push(failure(task, new Error('HTML upload skipped because an asset failed')))
      failed++
    }
    updateProgress()
    if (!reporter.interactive) {
      console.log(failed > 0
        ? `${getLogSymbol('warning')} 文件上传结束，成功 ${results.length - failed}/${totalFiles}，失败 ${failed}`
        : `${getLogSymbol('success')} ${successMessage} (${totalFiles}/${totalFiles})`)
    }
    return { results, workers, taskCount: tasks.length, durationMs: Date.now() - startAt }
  } finally {
    if (timer) clearInterval(timer)
    reporter.clear()
  }
}
