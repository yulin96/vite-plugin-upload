import chalk from 'chalk'
import cliTruncate from 'cli-truncate'
import stringWidth from 'string-width'
import { stat } from 'node:fs/promises'
import { isAbsolute, relative } from 'node:path'
import { mapWithConcurrency } from './concurrency'
import { normalizeSlash, toError } from './path'
import { formatBytes, formatDuration, getLogSymbol, renderInlineStats } from './terminal'

export interface TerminalRow { label: string; value: string }
export interface DebugTimingEntry { label: string; durationMs: number; detail?: string; group?: string }
export interface CommonDeployOption { open?: boolean; debug?: boolean; fancy?: boolean; showUploadedFiles?: boolean; failOnError?: boolean; concurrency?: number }
export interface UploadResult { success: boolean; file: string; relativeFilePath: string; name: string; size: number; retries: number; error?: Error }

export const timed = async <T>(
  entries: DebugTimingEntry[], label: string, fn: () => Promise<T>,
  meta?: { group?: string; detail?: string | ((result: T) => string) },
): Promise<T> => {
  const start = Date.now(), value = await fn()
  const detail = typeof meta?.detail === 'function' ? meta.detail(value) : meta?.detail
  entries.push({ label, durationMs: Date.now() - start, ...(detail ? { detail } : {}), ...(meta?.group ? { group: meta.group } : {}) })
  return value
}

export const prepareLocalFiles = <T extends Record<string, unknown>>(
  files: string[], concurrency: number, build: (rel: string) => { filePath: string } & T,
) =>
  mapWithConcurrency(files, Math.max(concurrency, 32), async (relativeFilePath) => {
    const base = build(relativeFilePath)
    try { return { ...base, relativeFilePath, size: (await stat(base.filePath)).size } }
    catch (err) { return { ...base, relativeFilePath, size: 0, error: toError(err) } }
  })

const formatDisplayOutDir = (outDir: string): string => {
  const rel = normalizeSlash(relative(process.cwd(), outDir))
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : outDir
}

export const renderDeploymentStart = (tag: string, location: string, destination: string, fileCount: number, outDir: string) =>
  `  ${chalk.cyan.bold(tag)}  ${chalk.bold(location)} ${chalk.dim('→')} ${destination}  ${chalk.dim(`(${fileCount} 个文件 · ${formatDisplayOutDir(outDir)})`)}`

export const uploadTotals = (results: UploadResult[]) => {
  let uploadedBytes = 0, retryCount = 0, failedCount = 0
  for (const r of results) {
    if (r.success) uploadedBytes += r.size
    else failedCount++
    retryCount += r.retries
  }
  return { uploadedBytes, retryCount, failedCount }
}

export const renderDeploymentResult = (
  results: UploadResult[],
  { uploadedBytes, retryCount, failedCount }: ReturnType<typeof uploadTotals>,
  durationSeconds: number,
  extraRows: TerminalRow[] = [],
  successText = `${results.length}/${results.length}`,
) => {
  const speed = durationSeconds > 0 ? uploadedBytes / durationSeconds : 0
  const stats = renderInlineStats([
    failedCount ? chalk.yellow(`成功 ${results.length - failedCount} · 失败 ${failedCount}`) : chalk.green(successText),
    formatBytes(uploadedBytes),
    formatDuration(durationSeconds),
    speed > 0 && chalk.dim(`${formatBytes(speed)}/s`),
    retryCount > 0 && chalk.yellow(`${retryCount} 次重试`),
  ])
  const icon = failedCount ? chalk.yellow('⚠') : chalk.green('✓')
  const lines = [`  ${icon} ${chalk.dim('完成')}  ${stats}`]
  for (const row of extraRows) lines.push(`    ${chalk.dim(row.label)}  ${row.value}`)
  if (failedCount) {
    const failures = results.filter((r) => !r.success).slice(0, 2)
    failures.forEach((r) => lines.push(`    ${chalk.red('失败')}  ${chalk.red(r.name)} ${chalk.dim(`· ${r.error?.message || 'unknown error'}`)}`))
    if (failedCount > failures.length) lines.push(`    ${chalk.dim(`+ 还有 ${failedCount - failures.length} 个失败项`)}`)
  }
  return lines.join('\n')
}

const fmtMs = (ms: number) => (ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(ms >= 10_000 ? 1 : 2)}s`)

export const renderDebugPanel = (entries: DebugTimingEntry[]): string => {
  const compact: DebugTimingEntry[] = []
  for (const e of entries) {
    const prev = compact.at(-1)
    if (e.group && prev?.group === e.group) prev.durationMs += e.durationMs
    else compact.push({ ...e, label: e.group || e.label })
  }
  const width = Math.max(20, Math.min(84, (process.stdout.columns || 100) - 2))
  const labelWidth = compact.reduce((max, e) => Math.max(max, stringWidth(e.label)), 0)
  const available = Math.max(8, width - labelWidth - 4)
  const lines = [chalk.gray.bold('● 调试耗时')]
  for (const { label, durationMs, detail } of compact) {
    const prefix = `  ${label}${' '.repeat(labelWidth - stringWidth(label))}  `
    const value = detail ? `${fmtMs(durationMs)} · ${detail}` : fmtMs(durationMs)
    lines.push(chalk.gray(prefix) + chalk.cyan(cliTruncate(value, available, { position: 'middle' })))
  }
  return lines.join('\n')
}

export const printUploadedFiles = (results: UploadResult[]) => {
  const uploaded = results.filter((r) => r.success)
  if (!uploaded.length) return
  console.log(`${chalk.green('●')} ${chalk.green.bold('上传成功文件')}`)
  for (const r of uploaded) {
    console.log(`  ${chalk.green('•')} ${chalk.cyan(r.relativeFilePath)} ${chalk.gray(`· ${formatBytes(r.size)}`)} ${chalk.gray('->')} ${chalk.yellow(r.name)}`)
  }
  console.log()
}

export const finishDeployDisplay = (
  results: UploadResult[],
  totals: ReturnType<typeof uploadTotals>,
  startTime: number,
  opts: { showUploadedFiles: boolean; debug: boolean; debugEntries: DebugTimingEntry[]; extraRows?: TerminalRow[]; successText?: string },
) => {
  const durationSeconds = (Date.now() - startTime) / 1000
  console.log(renderDeploymentResult(results, totals, durationSeconds, opts.extraRows, opts.successText))
  if (opts.showUploadedFiles) printUploadedFiles(results)
  if (opts.debug) {
    opts.debugEntries.push({ label: '总耗时', durationMs: Date.now() - startTime })
    console.log(renderDebugPanel(opts.debugEntries))
  }
  return durationSeconds
}

export const logDeployError = (error: unknown, debug: boolean, debugEntries: DebugTimingEntry[], startTime: number) => {
  console.log(`\n${getLogSymbol('danger')} 上传过程中发生错误: ${error}\n`)
  if (debug && debugEntries.length) {
    debugEntries.push({ label: '失败前耗时', durationMs: Date.now() - startTime })
    console.log(renderDebugPanel(debugEntries))
  }
}
