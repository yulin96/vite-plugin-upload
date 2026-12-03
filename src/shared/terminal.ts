import chalk from 'chalk'
import cliTruncate from 'cli-truncate'
import logSymbols from 'log-symbols'
import stringWidth from 'string-width'
import wrapAnsi from 'wrap-ansi'

export interface TerminalRow { label: string; value: string; preserveValue?: boolean; wrapValue?: boolean }
type PanelTone = 'info' | 'success' | 'muted' | 'warning' | 'danger'

const TONE: Record<PanelTone, (s: string) => string> = {
  info: chalk.cyan, success: chalk.green, muted: chalk.gray, warning: chalk.yellow, danger: chalk.red,
}
const SYMBOLS = { success: logSymbols.success, warning: logSymbols.warning, danger: logSymbols.error } as const
const cleanLabel = (s: string) => s.replace(/[:：]\s*$/, '')

export const formatBytes = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let v = bytes, i = 0
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${units[i]}`
}

export const formatDuration = (sec: number): string => {
  if (!Number.isFinite(sec) || sec < 0) return '--'
  if (sec < 1) return `${Math.round(sec * 1000)}ms`
  if (sec < 60) return `${sec >= 10 ? sec.toFixed(1) : sec.toFixed(2).replace(/\.?0+$/, '')}s`
  const r = Math.round(sec), m = Math.floor(r / 60)
  return `${m}m${String(r % 60).padStart(2, '0')}s`
}

export const buildCapsuleBar = (ratio: number, width = 30): string => {
  if (width <= 0) return ''
  const c = Math.max(0, Math.min(1, ratio))
  if (c >= 1) return chalk.green('━'.repeat(width))
  const filled = Math.round(width * c)
  return `${filled > 0 ? chalk.cyan('━'.repeat(filled)) : ''}${filled < width ? chalk.dim('─'.repeat(width - filled)) : ''}`
}

export const renderPanel = (
  title: string,
  rows: TerminalRow[],
  tone: PanelTone = 'info',
  footer?: string,
  terminalWidth = process.stdout?.columns || 100,
): string => {
  const inner = Math.max(20, Math.min(84, terminalWidth - 2))
  const labelW = rows.reduce((m, r) => Math.max(m, stringWidth(cleanLabel(r.label))), 0)
  const lines = [TONE[tone](chalk.bold(cliTruncate(title, inner, { position: 'end' })))]
  for (const row of rows) {
    const label = cleanLabel(row.label)
    const prefix = `  ${label}${' '.repeat(Math.max(0, labelW - stringWidth(label)))}  `
    const pW = stringWidth(prefix), avail = Math.max(8, inner - pW)
    if (!row.preserveValue) lines.push(`${chalk.gray(prefix)}${cliTruncate(row.value, avail, { position: 'middle' })}`)
    else if (row.wrapValue === false) lines.push(`${chalk.gray(prefix)}${row.value}`)
    else {
      const [first = '', ...rest] = wrapAnsi(row.value, avail, { hard: true, trim: false, wordWrap: false }).split('\n')
      lines.push(`${chalk.gray(prefix)}${first}`, ...rest.map((l) => `${' '.repeat(pW)}${l}`))
    }
  }
  if (footer) lines.push('', chalk.gray(cliTruncate(footer, inner, { position: 'middle' })))
  return lines.join('\n')
}

export const renderInlineStats = (items: Array<string | false | null | undefined>): string =>
  items.filter(Boolean).join(chalk.gray(' · '))
export const getPanelDot = (tone: PanelTone = 'success'): string => TONE[tone]('●')
export const getLogSymbol = (tone: keyof typeof SYMBOLS): string => SYMBOLS[tone]
