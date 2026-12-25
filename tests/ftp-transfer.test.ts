import { readFileSync, writeFileSync } from 'node:fs'
import { buffer } from 'node:stream/consumers'
import type { Readable } from 'node:stream'
import { beforeEach, expect, test, vi } from 'vitest'
import { deployFtp } from '../src/ftp/deploy'
import { createUploadFixture } from './helpers/upload'

const server = vi.hoisted(() => ({
  files: new Map<string, Buffer>(), writes: vi.fn(), rename: vi.fn(), access: vi.fn(),
}))
vi.mock('basic-ftp', () => ({
  FileType: { File: 1 },
  Client: class {
    ftp = { verbose: false }
    closed = true
    async access() { this.closed = false; await server.access() }
    async cd() {}
    async ensureDir() {}
    async list() {
      return Array.from(server.files, ([name, content]) => ({ name, type: 1, size: content.length }))
    }
    async downloadTo(path: string, name: string) {
      writeFileSync(path, server.files.get(name.slice('/site/'.length))!)
    }
    async size(name: string) {
      if (!server.files.has(name)) throw { code: 550 }
      return server.files.get(name)!.length
    }
    async uploadFrom(input: string | Readable, name: string) {
      const bytes = typeof input === 'string' ? readFileSync(input) : await buffer(input)
      try {
        await server.writes(name, bytes, typeof input !== 'string')
      } catch (error) {
        this.closed = true
        throw error
      }
    }
    async remove(name: string) {
      if (this.closed) throw new Error('disconnected')
      server.files.delete(name.replace(/^\/site\//, ''))
    }
    async rename(from: string, to: string) {
      await server.rename(from, to)
      server.files.set(to, server.files.get(from)!)
      server.files.delete(from)
    }
    close() { this.closed = true }
  },
}))

const options = {
  host: 'example.org', user: 'user', password: 'password', uploadPath: '/site',
  autoUpload: true, fancy: false, failOnError: false, concurrency: 1, maxRetries: 1, retryDelay: 0,
}
const old = Buffer.from('live')
const next = Buffer.alloc(131073, 42)
beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  server.files.clear()
  server.files.set('app.js', old)
  server.writes.mockReset().mockImplementation((name, bytes) => server.files.set(name, bytes))
  server.rename.mockReset()
})

test.each(['reset', 'short', 'rename'])('preserves the live file and blocks HTML and state on %s', async (fault) => {
  const { outDir } = createUploadFixture({ 'app.js': next, 'index.html': 'new' })
  server.files.set('vite-other.part', old)
  if (fault === 'rename') server.rename.mockRejectedValueOnce(new Error('rename denied'))
  else server.writes.mockImplementationOnce((name, bytes) => {
    server.files.set(name, bytes.subarray(0, 5))
    if (fault === 'reset') throw Object.assign(new Error('data socket'), { code: 'ECONNRESET' })
  })
  const result = await deployFtp({ ...options, outDir })
  expect(result.success).toBe(false)
  expect([...server.files.keys()]).toEqual(['app.js', 'vite-other.part'])
  expect(server.files.get('app.js')).toEqual(old)
  expect(server.writes.mock.calls[0][0]).toMatch(/\.part$/)
})

test('after a reset, retries from byte zero and publishes assets before HTML and state', async () => {
  const { outDir } = createUploadFixture({ 'app.js': next, 'index.html': 'new' })
  server.writes.mockImplementationOnce((name, bytes) => {
    server.files.set(name, bytes.subarray(0, 3))
    throw Object.assign(new Error('data socket'), { code: 'ECONNRESET' })
  })
  expect(await deployFtp({ ...options, outDir, maxRetries: 2 })).toMatchObject({ success: true, totalFiles: 2 })
  expect(server.access).toHaveBeenCalledTimes(2)
  expect(server.writes.mock.calls.map(([, , streamed]) => streamed)).toEqual([false, true, true, true])
  expect(server.rename.mock.calls.map(([, target]) => target)).toEqual(['app.js', 'index.html', '/site/.vite-upload.json'])
  expect(server.files.get('app.js')?.equals(next)).toBe(true)
  expect(server.files.size).toBe(3)
})

test.each(['backup', 'snapshot'])('reconnects after a %s write resets', async (stage) => {
  const { outDir } = createUploadFixture({ 'index.html': 'new' })
  server.files.set('index.html', old)
  if (stage === 'snapshot') server.writes.mockImplementationOnce((name, bytes) => server.files.set(name, bytes))
  server.writes.mockRejectedValueOnce(new Error('Timeout (data socket)'))
  const result = await deployFtp({ ...options, outDir, maxRetries: 2, singleBack: stage === 'backup' })
  expect(result.success).toBe(true)
  expect(server.access).toHaveBeenCalledTimes(2)
  expect(server.files.get('index.html')?.toString()).toBe('new')
  expect(JSON.parse(server.files.get('/site/.vite-upload.json')!.toString()).files).toHaveLength(1)
  if (stage === 'backup') {
    const name = server.rename.mock.calls[0][1]
    expect(name).toMatch(/^\/site\/index\.\d{8}_\d{6}\.html$/)
    expect(server.files.get(name)).toEqual(old)
  }
})

test('stable mode paces the first transfer and uses one connection', async () => {
  const { outDir } = createUploadFixture({ 'a.js': next, 'b.js': '' })
  const result = await deployFtp({ ...options, outDir, concurrency: 4, transferMode: 'stable' })
  expect(result.success).toBe(true)
  expect(server.access).toHaveBeenCalledTimes(1)
  expect(server.writes.mock.calls.map(([, , streamed]) => streamed)).toEqual([true, true, true])
  expect(server.files.get('a.js')?.equals(next)).toBe(true)
  expect(server.files.get('b.js')?.length).toBe(0)
})

test('direct mode works without temporary files or rename permission', async () => {
  const { outDir } = createUploadFixture({ 'app.js': next })
  const result = await deployFtp({ ...options, outDir, transferMode: 'direct' })
  expect(result.success).toBe(true)
  expect(server.rename).not.toHaveBeenCalled()
  expect(server.files.get('app.js')?.equals(next)).toBe(true)
})
