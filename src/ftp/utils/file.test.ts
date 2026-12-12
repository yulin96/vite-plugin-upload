import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { readFileSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { expect, test, vi } from 'vitest'
import { createUploadFixture } from '../../../tests/helpers/upload'
import { createZipFile, getFtpUploadFiles } from './file'

const zipMock = vi.hoisted(() => ({ error: new Error('ZIP source read failed') }))
vi.mock('yazl', () => ({
  default: { ZipFile: class extends EventEmitter {
    outputStream = new PassThrough()
    addFile() {}
    end() { queueMicrotask(() => this.emit('error', zipMock.error)) }
  } },
}))

test('rejects ZIP encoder errors through the promise instead of an uncaught event', async () => {
  const { outDir } = createUploadFixture({ 'a.js': 'abc' })
  await expect(createZipFile(outDir, join(outDir, 'backup.zip'))).rejects.toBe(zipMock.error)
  expect(readFileSync(join(outDir, 'a.js'), 'utf8')).toBe('abc')
})

test('keeps FTP file identity including whitespace and hidden files', () => {
  const { outDir } = createUploadFixture({ ' only.js ': 'abc', '.well-known/a.json': '{}' })
  expect(getFtpUploadFiles(outDir).sort()).toEqual([' only.js ', '.well-known/a.json'])
})

test('terminates cleanly when scanning a circular directory symlink', () => {
  const { outDir } = createUploadFixture({ 'nested/a.js': 'abc' })
  symlinkSync(outDir, join(outDir, 'nested', 'loop'), 'junction')
  expect(getFtpUploadFiles(outDir)).toEqual(['nested/a.js'])
})

test.skipIf(process.platform === 'win32')('does not queue named pipes or links to them as uploadable files', () => {
  const { outDir } = createUploadFixture({ 'app.js': 'ok' })
  const pipe = join(outDir, 'pipe')
  execFileSync('mkfifo', [pipe])
  symlinkSync(pipe, join(outDir, 'linked'))
  expect(getFtpUploadFiles(outDir)).toEqual(['app.js'])
})
