import { expect, test, vi } from 'vitest'
import { renderUploadProgress, TerminalReporter } from './terminal-reporter'

test('adapts live upload progress to narrow terminals', () => {
  const snapshot = {
    completed: 5,
    totalFiles: 10,
    uploadedBytes: 1024,
    totalBytes: 2048,
    elapsedSeconds: 2,
  }

  expect(renderUploadProgress(snapshot, 50)).toContain('5/10')
  expect(renderUploadProgress(snapshot, 50)).not.toContain('1.0 KB/2.0 KB')
  expect(renderUploadProgress(snapshot, 100)).toContain('1.0 KB/2.0 KB')
})

test('restores the terminal cursor when the last live line clears', () => {
  const stream = { isTTY: true, write: vi.fn() } as unknown as NodeJS.WriteStream
  const reporter = new TerminalReporter({ stdout: stream, stderr: stream, ci: false })
  const previous = Object.getOwnPropertyDescriptor(process.stderr, 'isTTY')
  Object.defineProperty(process.stderr, 'isTTY', { configurable: true, value: true })
  const output = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  try {
    reporter.spinner('connecting')?.stop()
    const cursor = output.mock.calls.map(([data]) => data).join('')
    expect(cursor).toContain('\x1B[?25h')
  } finally {
    output.mockRestore()
    if (previous) Object.defineProperty(process.stderr, 'isTTY', previous)
    else Reflect.deleteProperty(process.stderr, 'isTTY')
  }
})
