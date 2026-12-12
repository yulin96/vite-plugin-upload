import chalk from 'chalk'
import logSymbols from 'log-symbols'

const SYMBOLS = { success: logSymbols.success, warning: logSymbols.warning, danger: logSymbols.error } as const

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

export const renderInlineStats = (items: Array<string | false | null | undefined>): string =>
  items.filter(Boolean).join(chalk.gray(' · '))
export const getLogSymbol = (tone: keyof typeof SYMBOLS): string => SYMBOLS[tone]
