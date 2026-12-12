import chalk from 'chalk'
import { createLogUpdate } from 'log-update'
import type { Writable } from 'node:stream'
import { buildCapsuleBar, formatBytes, formatDuration, renderInlineStats } from './terminal'

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']

export interface UploadProgressSnapshot {
  completed: number; totalFiles: number; uploadedBytes: number; totalBytes: number; elapsedSeconds: number; frameIndex?: number
}
export interface TerminalSpinner { text: string; clear: () => void; stop: () => void; warn: (m: string) => void; fail: (m: string) => void }
export interface TerminalReporterOptions { fancy?: boolean; stdout?: NodeJS.WriteStream; stderr?: NodeJS.WriteStream; ci?: boolean }

export const renderUploadProgress = (s: UploadProgressSnapshot, width = 100): string => {
  const ratio = s.totalFiles > 0 ? s.completed / s.totalFiles : 1
  const pct = Math.round(Math.max(0, Math.min(1, ratio)) * 100)
  const speed = s.elapsedSeconds > 0 ? s.uploadedBytes / s.elapsedSeconds : 0
  const parts = [
    chalk.bold(`${pct}%`),
    width >= 72 && buildCapsuleBar(ratio, width >= 96 ? 18 : 10),
    chalk.dim(`${s.completed}/${s.totalFiles}`),
    width >= 58 && chalk.dim(`${formatBytes(s.uploadedBytes)}/${formatBytes(s.totalBytes)}`),
    chalk.cyan(`${formatBytes(speed)}/s`),
    chalk.dim(formatDuration(s.elapsedSeconds)),
  ]
  return `  ${chalk.cyan(FRAMES[(s.frameIndex ?? 0) % FRAMES.length])} ${renderInlineStats(parts)}`
}

export class TerminalReporter {
  readonly interactive: boolean
  private readonly stdout: NodeJS.WriteStream
  private readonly live: ReturnType<typeof createLogUpdate>

  constructor(options: TerminalReporterOptions = {}) {
    this.stdout = options.stdout ?? process.stdout
    const stderr = options.stderr ?? process.stderr
    this.interactive =
      (options.fancy ?? true) && Boolean(this.stdout.isTTY) && Boolean(stderr.isTTY) && !(options.ci ?? Boolean(process.env.CI))
    this.live = createLogUpdate(this.stdout as Writable, { showCursor: false, defaultWidth: 80 })
  }

  update(text: string): void { if (this.interactive) this.live(text) }
  clear(): void {
    if (!this.interactive) return
    this.live.clear()
    this.live.done()
  }
  progress(snapshot: UploadProgressSnapshot): void { this.update(renderUploadProgress(snapshot, this.stdout.columns || 100)) }

  spinner(initialText: string): TerminalSpinner | null {
    if (!this.interactive) return null
    let text = initialText, frame = 0, active = true
    const render = () => active && this.update(`  ${chalk.cyan(FRAMES[frame % FRAMES.length])} ${chalk.dim(text)}`)
    render()
    const timer = setInterval(() => { frame++; render() }, 80).unref()
    const finish = (msg?: string, sym?: string) => {
      if (!active) return
      active = false
      clearInterval(timer)
      this.clear()
      if (msg && sym) console.log(`${sym} ${msg}`)
    }
    return {
      get text() { return text },
      set text(v: string) { text = v; render() },
      clear: () => this.clear(),
      stop: () => finish(),
      warn: (m) => finish(m, chalk.yellow('⚠')),
      fail: (m) => finish(m, chalk.red('✖')),
    }
  }
}
