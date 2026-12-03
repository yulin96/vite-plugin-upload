import chalk from 'chalk'
import { formatBytes, formatDuration } from './progress'
import { getPanelDot, renderInlineStats, renderPanel, type TerminalRow } from './terminal'

export interface DebugTimingEntry {
  label: string
  durationMs: number
  detail?: string
  group?: string
}

export interface UploadDisplayResult {
  success: boolean
  relativeFilePath: string
  name: string
  size: number
}

interface UploadOutcome extends UploadDisplayResult {
  retries: number
  error?: Error
}

export const renderDeploymentStart = (
  location: string,
  destination: string,
  fileCount: number,
  outDir: string,
  strategy: string[],
) => renderPanel(`${getPanelDot('info')} 准备部署`, [
  { label: '位置', value: chalk.green(location) },
  { label: '目标', value: chalk.yellow(destination), preserveValue: true },
  { label: '文件', value: chalk.blue(`${fileCount} 个 · ${outDir}`), preserveValue: true },
  { label: '策略', value: renderInlineStats(strategy) },
])

export const uploadTotals = (results: UploadOutcome[]) => {
  let uploadedBytes = 0
  let retryCount = 0
  let failedCount = 0
  for (const result of results) {
    if (result.success) uploadedBytes += result.size
    else failedCount++
    retryCount += result.retries
  }
  return { uploadedBytes, retryCount, failedCount }
}

export const renderDeploymentResult = (
  results: UploadOutcome[],
  { uploadedBytes, retryCount, failedCount }: ReturnType<typeof uploadTotals>,
  durationSeconds: number,
  extraRow?: TerminalRow,
  successText = `${results.length}/${results.length} 全部成功`,
) => {
  const successCount = results.length - failedCount
  const speed = durationSeconds > 0 ? uploadedBytes / durationSeconds : 0
  const rows: TerminalRow[] = [
    {
      label: '结果',
      value: failedCount ? chalk.yellow(`成功 ${successCount} 个，失败 ${failedCount} 个`) : chalk.green(successText),
    },
    {
      label: '统计',
      value: renderInlineStats([
        `${retryCount} 次重试`, formatBytes(uploadedBytes),
        `平均速度 ${formatBytes(speed)}/s`, formatDuration(durationSeconds),
      ]),
    },
  ]
  if (extraRow) rows.push(extraRow)
  if (failedCount) {
    const failures = results.filter((result) => !result.success).slice(0, 2)
    failures.forEach((result, index) => rows.push({
      label: `失败 ${index + 1}`,
      value: chalk.red(`${result.name} · ${result.error?.message || 'unknown error'}`),
      preserveValue: true,
    }))
    if (failedCount > failures.length) rows.push({
      label: '其余',
      value: chalk.gray(`还有 ${failedCount - failures.length} 个失败项未展开`),
    })
  }
  const tone = failedCount ? 'warning' : 'success'
  return renderPanel(`${getPanelDot(tone)} 部署完成`, rows, tone)
}

const formatTimingDuration = (durationMs: number): string => {
  if (durationMs < 1000) return `${durationMs}ms`
  const seconds = durationMs / 1000
  return `${seconds.toFixed(seconds >= 10 ? 1 : 2)}s`
}

export const renderDebugPanel = (entries: DebugTimingEntry[]): string => {
  const compactEntries: DebugTimingEntry[] = []
  for (const entry of entries) {
    const previousEntry = compactEntries.at(-1)
    if (entry.group && previousEntry?.group === entry.group) {
      previousEntry.durationMs += entry.durationMs
      continue
    }
    compactEntries.push({ ...entry, label: entry.group || entry.label })
  }

  const rows = compactEntries.map((entry) => ({
    label: `${entry.label}:`,
    value: chalk.cyan(
      entry.detail ? `${formatTimingDuration(entry.durationMs)} · ${entry.detail}` : formatTimingDuration(entry.durationMs),
    ),
  }))
  return renderPanel(`${getPanelDot('muted')} 调试耗时`, rows, 'muted')
}

export const printUploadedFiles = (results: UploadDisplayResult[]) => {
  const uploadedFiles = results.filter((result) => result.success)
  if (uploadedFiles.length === 0) return

  console.log(`${getPanelDot('success')} ${chalk.green.bold('上传成功文件')}`)
  uploadedFiles.forEach((result) => {
    console.log(
      `  ${chalk.green('•')} ${chalk.cyan(result.relativeFilePath)} ${chalk.gray(`· ${formatBytes(result.size)}`)} ${chalk.gray('->')} ${chalk.yellow(result.name)}`,
    )
  })
  console.log()
}
