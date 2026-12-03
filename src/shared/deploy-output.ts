import chalk from 'chalk'
import { stat } from 'node:fs/promises'
import { mapWithConcurrency } from './concurrency'
import { toError } from './path'
import { formatBytes, formatDuration, getLogSymbol, getPanelDot, renderInlineStats, renderPanel, type TerminalRow } from './terminal'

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

export const renderDeploymentStart = (location: string, destination: string, fileCount: number, outDir: string, strategy: string[]) =>
  renderPanel(`${getPanelDot('info')} 准备部署`, [
    { label: '位置', value: chalk.green(location) },
    { label: '目标', value: chalk.yellow(destination), preserveValue: true },
    { label: '文件', value: chalk.blue(`${fileCount} 个 · ${outDir}`), preserveValue: true },
    { label: '策略', value: renderInlineStats(strategy) },
  ])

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
  extraRow?: TerminalRow,
  successText = `${results.length}/${results.length} 全部成功`,
) => {
  const speed = durationSeconds > 0 ? uploadedBytes / durationSeconds : 0
  const rows: TerminalRow[] = [
    { label: '结果', value: failedCount ? chalk.yellow(`成功 ${results.length - failedCount} 个，失败 ${failedCount} 个`) : chalk.green(successText) },
    { label: '统计', value: renderInlineStats([`${retryCount} 次重试`, formatBytes(uploadedBytes), `平均速度 ${formatBytes(speed)}/s`, formatDuration(durationSeconds)]) },
    ...(extraRow ? [extraRow] : []),
  ]
  if (failedCount) {
    const failures = results.filter((r) => !r.success).slice(0, 2)
    failures.forEach((r, i) => rows.push({ label: `失败 ${i + 1}`, value: chalk.red(`${r.name} · ${r.error?.message || 'unknown error'}`), preserveValue: true }))
    if (failedCount > failures.length) rows.push({ label: '其余', value: chalk.gray(`还有 ${failedCount - failures.length} 个失败项未展开`) })
  }
  const tone = failedCount ? 'warning' : 'success'
  return renderPanel(`${getPanelDot(tone)} 部署完成`, rows, tone)
}

const fmtMs = (ms: number) => (ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(ms >= 10_000 ? 1 : 2)}s`)

export const renderDebugPanel = (entries: DebugTimingEntry[]): string => {
  const compact: DebugTimingEntry[] = []
  for (const e of entries) {
    const prev = compact.at(-1)
    if (e.group && prev?.group === e.group) prev.durationMs += e.durationMs
    else compact.push({ ...e, label: e.group || e.label })
  }
  return renderPanel(`${getPanelDot('muted')} 调试耗时`, compact.map((e) => ({
    label: `${e.label}:`, value: chalk.cyan(e.detail ? `${fmtMs(e.durationMs)} · ${e.detail}` : fmtMs(e.durationMs)),
  })), 'muted')
}

export const printUploadedFiles = (results: UploadResult[]) => {
  const uploaded = results.filter((r) => r.success)
  if (!uploaded.length) return
  console.log(`${getPanelDot('success')} ${chalk.green.bold('上传成功文件')}`)
  for (const r of uploaded) {
    console.log(`  ${chalk.green('•')} ${chalk.cyan(r.relativeFilePath)} ${chalk.gray(`· ${formatBytes(r.size)}`)} ${chalk.gray('->')} ${chalk.yellow(r.name)}`)
  }
  console.log()
}

export const finishDeployDisplay = (
  results: UploadResult[],
  totals: ReturnType<typeof uploadTotals>,
  startTime: number,
  opts: { showUploadedFiles: boolean; debug: boolean; debugEntries: DebugTimingEntry[]; extraRow?: TerminalRow; successText?: string },
) => {
  const durationSeconds = (Date.now() - startTime) / 1000
  console.log(renderDeploymentResult(results, totals, durationSeconds, opts.extraRow, opts.successText))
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
