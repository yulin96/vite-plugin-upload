import fc from 'fast-check'
import { resolve } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { expect, test } from 'vitest'
import { renderDebugPanel, renderDeploymentResult, renderDeploymentStart } from './deploy-output'

test('compacts consecutive debug timings by group', () => {
  const output = renderDebugPanel([
    { label: '扫描本地文件', durationMs: 2, group: '前置操作' },
    { label: '预检连接', durationMs: 180, group: '前置操作' },
    { label: '上传墙钟耗时', durationMs: 7200 },
  ])

  expect(output).toContain('前置操作')
  expect(output).toContain('182ms')
  expect(output).not.toContain('扫描本地文件')
  expect(output).not.toContain('预检连接')
})

test('renders compact modern deployment lines without zero-retry noise or wrapped URLs', () => {
  const start = stripVTControlCharacters(
    renderDeploymentStart('FTP', 'events.net.cn', '/site', 2, resolve(process.cwd(), 'dist')),
  )
  expect(start).toBe('  FTP  events.net.cn → /site  (2 个文件 · dist)')

  const url = 'https://events.net.cn/__test/vite-plugin-upload/ftp/very/long/path/index.html'
  const result = stripVTControlCharacters(
    renderDeploymentResult(
      [{ success: true, file: 'a', relativeFilePath: 'a.js', name: '/site/a.js', size: 1536, retries: 0 }],
      { uploadedBytes: 1536, retryCount: 0, failedCount: 0 },
      0.18,
      [{ label: '访问', value: url }],
    ),
  )
  expect(result).toContain('180ms')
  expect(result).not.toContain('次重试')
  expect(result.split('\n')).toHaveLength(2)
  expect(result).toContain(`访问  ${url}`)
})

test('aligns mixed-width timing labels and truncates long debug details', () => {
  const lines = stripVTControlCharacters(renderDebugPanel([
    { label: 'FTP', durationMs: 42 },
    { label: '上传', durationMs: 1000, detail: 'a'.repeat(120) + '.js' },
  ])).split('\n')
  expect(lines).toHaveLength(3)
  expect(lines[0]).toBe('● 调试耗时')
  expect(lines[1]).toBe('  FTP   42ms')
  expect(lines[2]).toMatch(/^  上传  1\.00s · .*….*\.js$/)
})

test('prints complete manifest URLs on individual deployment summary lines', () => {
  fc.assert(fc.property(
    fc.array(fc.constantFrom('项目', 'path', 'x', 'a%20b'), { minLength: 1, maxLength: 50 }),
    (segments) => {
      const url = `https://cdn.example.com/${segments.join('/')}/oss-manifest.json`
      const lines = stripVTControlCharacters(renderDeploymentResult(
        [], { uploadedBytes: 0, retryCount: 0, failedCount: 0 }, 0, [{ label: '清单', value: url }],
      )).split('\n')
      expect(lines.slice(1)).toEqual([`    清单  ${url}`])
    },
  ))
})
