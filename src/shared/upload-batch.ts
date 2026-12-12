import chalk from 'chalk'
import { retryAsync } from './concurrency'
import type { UploadResult } from './deploy-output'
import { toError } from './path'
import { formatBytes, getLogSymbol, renderInlineStats } from './terminal'
import type { TerminalReporter } from './terminal-reporter'
import { createUploadQueue, isHtmlFile } from './upload-queue'

export interface UploadCandidate { filePath: string; relativeFilePath: string; name: string; size: number; md5?: string; skipped?: boolean; error?: Error }
export type UploadWorker<T> = (upload: (task: T) => Promise<UploadResult>) => Promise<void>

const toResult = (t: UploadCandidate, success: boolean, retries: number, error?: Error): UploadResult =>
  ({ file: t.filePath, relativeFilePath: t.relativeFilePath, name: t.name, size: t.size, success, retries, ...(error ? { error } : {}) })

export const runUploadWithRetry = async (
  task: UploadCandidate, maxAttempts: number, delayMs: number, run: () => Promise<void>,
  hooks?: { onRetry?: (error: unknown, attempt: number) => void; onFail?: (error: Error) => void },
): Promise<UploadResult> => {
  try {
    const { retries } = await retryAsync(maxAttempts, delayMs, run, hooks?.onRetry)
    return toResult(task, true, retries)
  } catch (error) {
    const err = toError(error)
    hooks?.onFail?.(err)
    return toResult(task, false, maxAttempts - 1, err)
  }
}

export async function uploadBatch<T extends UploadCandidate>(
  candidates: T[], concurrency: number, reporter: TerminalReporter, successMessage: string,
  runWorkers: (worker: UploadWorker<T>, count: number) => Promise<unknown>,
) {
  const results: UploadResult[] = [], tasks: T[] = []
  const unchanged: UploadResult[] = []
  for (const c of candidates) {
    if (c.error) results.push(toResult(c, false, 0, c.error))
    else if (c.skipped) unchanged.push({ ...toResult(c, true, 0), skipped: true })
    else tasks.push(c)
  }

  const totalFiles = candidates.length - unchanged.length
  if (!totalFiles) return { results: unchanged, workers: 0, taskCount: 0, durationMs: 0 }
  const totalBytes = tasks.reduce((sum, t) => sum + t.size, 0)
  const queue = createUploadQueue(tasks, (t) => isHtmlFile(t.relativeFilePath), results.length > 0)
  const workers = Math.min(concurrency, queue.maxWorkers)
  const startAt = Date.now()
  let uploadedBytes = 0, failed = results.length, frameIndex = 0, lastReported = -1, lastTtyRender = 0
  const reportEvery = Math.max(1, Math.ceil(totalFiles / 6))

  const updateProgress = (force = false) => {
    const completed = results.length, now = Date.now(), elapsedSeconds = (now - startAt) / 1000
    if (reporter.interactive) {
      if (!force && completed < totalFiles && now - lastTtyRender < 60) return
      lastTtyRender = now
      reporter.progress({ completed, totalFiles, uploadedBytes, totalBytes, elapsedSeconds, frameIndex })
    } else if ((completed !== 0 || totalFiles === 0) && completed !== lastReported && (completed === totalFiles || completed % reportEvery === 0)) {
      const pct = totalFiles > 0 ? Math.round((completed / totalFiles) * 100) : 100
      const speed = elapsedSeconds > 0 ? uploadedBytes / elapsedSeconds : 0
      console.log(`${chalk.gray('上传进度')} ${renderInlineStats([chalk.bold(`${completed}/${totalFiles}`), `${pct}%`, `${formatBytes(uploadedBytes)}/${formatBytes(totalBytes)}`, `${formatBytes(speed)}/s`])}`)
      lastReported = completed
    }
  }

  const timer = reporter.interactive ? setInterval(() => { frameIndex++; updateProgress(true) }, 120).unref() : undefined
  try {
    updateProgress(true)
    if (workers > 0) {
      await runWorkers(async (upload) => {
        for (let task = await queue.next(); task; task = await queue.next()) {
          const result = await upload(task)
          queue.complete(task, result.success)
          if (result.success) uploadedBytes += result.size
          else failed++
          results.push(result)
          updateProgress()
        }
      }, workers)
    }
    for (const task of queue.skippedEntries()) { results.push(toResult(task, false, 0, new Error('HTML upload skipped because an asset failed'))); failed++ }
    updateProgress(true)
    if (!reporter.interactive) {
      console.log(failed > 0
        ? `${getLogSymbol('warning')} 文件上传结束，成功 ${results.length - failed}/${totalFiles}，失败 ${failed}`
        : `${getLogSymbol('success')} ${successMessage} (${totalFiles}/${totalFiles})`)
    }
    return { results: results.concat(unchanged), workers, taskCount: tasks.length, durationMs: Date.now() - startAt }
  } finally {
    if (timer) clearInterval(timer)
    reporter.clear()
  }
}
