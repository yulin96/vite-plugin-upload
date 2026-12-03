import fc from 'fast-check'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Plugin } from 'vite'
import { beforeEach, expect, test, vi } from 'vitest'
import { vitePluginUpload } from '../src/index'
import { createUploadFixture, uploadPathFor } from './helpers/upload'

const remote = vi.hoisted(() => ({ put: vi.fn(), uploadFrom: vi.fn() }))
vi.mock('ali-oss', () => ({ default: class { put = remote.put } }))
vi.mock('basic-ftp', () => ({
  FileType: { File: 1, Directory: 2, SymbolicLink: 3 },
  Client: class {
    ftp = { verbose: false }
    async access() {}
    async ensureDir() {}
    async cd() {}
    async list() { return [] }
    uploadFrom = remote.uploadFrom
    close() {}
  },
}))
vi.mock('@inquirer/prompts', () => ({ select: vi.fn(() => '否'), checkbox: vi.fn() }))

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  remote.put.mockReset().mockResolvedValue({ res: { status: 200 } })
  remote.uploadFrom.mockReset().mockResolvedValue(undefined)
})

const createPlugins = (autoUpload = true) => vitePluginUpload({
  oss: { accessKeyId: 'id', accessKeySecret: 'secret', bucket: 'bucket', region: 'oss-cn-hangzhou', uploadDir: 'assets', open: true, autoDelete: true, retryTimes: 1, fancy: false },
  ftp: { host: 'example.com', user: 'user', password: 'password', uploadPath: '/site', open: true, autoUpload, concurrency: 1, maxRetries: 1, retryDelay: 0, fancy: false, failOnError: false },
})

const hook = <T extends (...args: never[]) => unknown>(value: T | { handler: T } | undefined): T => {
  if (!value) throw new Error('Missing hook')
  return typeof value === 'function' ? value : value.handler
}
const configure = (plugins: Plugin[], outDir: string) => {
  for (const plugin of plugins) {
    hook(plugin.config).call({} as never, {}, { command: 'build', mode: 'production' })
    hook(plugin.configResolved).call({} as never, { root: outDir, build: { outDir: '.' } } as never)
  }
}

test('omitting open leaves both plugins inactive across output paths and FTP modes', async () => {
  await fc.assert(fc.asyncProperty(
    fc.boolean(),
    fc.boolean(),
    fc.integer({ min: 0, max: 9999 }),
    async (autoUpload, manifest, id) => {
      const plugins = vitePluginUpload({
        ftp: { uploadPath: `/site/${id}`, autoUpload },
        oss: { accessKeyId: '', accessKeySecret: '', bucket: '', region: '', uploadDir: '', manifest },
      })
      configure(plugins, `absent-output-${id}`)
      for (const plugin of plugins) await hook(plugin.closeBundle).call({} as never)
      expect(remote.put).not.toHaveBeenCalled()
      expect(remote.uploadFrom).not.toHaveBeenCalled()
    },
  ))
})

test('defers OSS autoDelete until FTP has uploaded the same assets successfully', async () => {
  const { outDir } = createUploadFixture({ 'a.js': 'asset', 'index.html': 'entry' })
  const plugins = createPlugins()
  configure(plugins, outDir)
  await hook(plugins[0].closeBundle).call({} as never)
  expect(readFileSync(join(outDir, 'a.js'), 'utf8')).toBe('asset')
  remote.uploadFrom.mockImplementation(async (file: string) => expect(readFileSync(file, 'utf8')).toBe(file.endsWith('a.js') ? 'asset' : 'entry'))
  await hook(plugins[1].closeBundle).call({} as never)
  expect(remote.put.mock.calls.map(([name]) => name)).toEqual(['assets/a.js'])
  expect(remote.uploadFrom.mock.calls).toEqual([[uploadPathFor(outDir, 'a.js'), 'a.js'], [uploadPathFor(outDir, 'index.html'), 'index.html']])
  expect(existsSync(join(outDir, 'a.js'))).toBe(false)
  expect(readFileSync(join(outDir, 'index.html'), 'utf8')).toBe('entry')
})

test('retains local OSS assets when FTP fails even with failOnError=false', async () => {
  const { outDir } = createUploadFixture({ 'a.js': 'asset', 'index.html': 'entry' })
  const plugins = createPlugins()
  configure(plugins, outDir)
  remote.uploadFrom.mockRejectedValue(new Error('FTP transfer rejected'))
  for (const plugin of plugins) await hook(plugin.closeBundle).call({} as never)
  expect(remote.uploadFrom.mock.calls.map(([, name]) => name)).toEqual(['a.js'])
  expect(readFileSync(join(outDir, 'a.js'), 'utf8')).toBe('asset')
  expect(readFileSync(join(outDir, 'index.html'), 'utf8')).toBe('entry')
})

test('retains local OSS assets when interactive FTP upload is cancelled', async () => {
  const { outDir } = createUploadFixture({ 'a.js': 'asset', 'index.html': 'entry' })
  const plugins = createPlugins(false)
  configure(plugins, outDir)
  for (const plugin of plugins) await hook(plugin.closeBundle).call({} as never)
  expect(remote.put.mock.calls.map(([name]) => name)).toEqual(['assets/a.js'])
  expect(remote.uploadFrom).not.toHaveBeenCalled()
  expect(readFileSync(join(outDir, 'a.js'), 'utf8')).toBe('asset')
})

test('combined deployments preserve local artifacts unless both transports complete', async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.string(), { minLength: 1, maxLength: 5 }),
    fc.constantFrom('success', 'failure', 'cancelled'),
    async (contents, ftpOutcome) => {
      const files = contents.map((content, i) => [`asset-${i}.js`, content] as const)
      const { outDir } = createUploadFixture({ ...Object.fromEntries(files), 'index.html': 'entry' })
      const plugins = createPlugins(ftpOutcome !== 'cancelled')
      configure(plugins, outDir)
      remote.uploadFrom.mockReset().mockImplementation(async (file: string) => {
        expect(existsSync(file)).toBe(true)
        if (ftpOutcome === 'failure') throw new Error('FTP transfer rejected')
      })
      for (const plugin of plugins) await hook(plugin.closeBundle).call({} as never)
      for (const [name, content] of files) {
        const file = join(outDir, name)
        if (ftpOutcome === 'success') expect(existsSync(file)).toBe(false)
        else expect(readFileSync(file, 'utf8')).toBe(content)
      }
      expect(readFileSync(join(outDir, 'index.html'), 'utf8')).toBe('entry')
    },
  ), { numRuns: 25 })
})

test('clears pending OSS cleanup state after a failed FTP run so a later build cannot delete stale artifacts', async () => {
  const { outDir: firstOut } = createUploadFixture({ 'a.js': 'first', 'index.html': 'entry' })
  const { outDir: secondOut } = createUploadFixture({ 'b.js': 'second', 'index.html': 'entry' })
  const plugins = createPlugins()

  configure(plugins, firstOut)
  remote.uploadFrom.mockRejectedValueOnce(new Error('first ftp failed'))
  for (const plugin of plugins) await hook(plugin.closeBundle).call({} as never)
  expect(existsSync(join(firstOut, 'a.js'))).toBe(true)

  configure(plugins, secondOut)
  remote.put.mockResolvedValueOnce({ res: { status: 500 } })
  remote.uploadFrom.mockResolvedValue(undefined)
  await expect(hook(plugins[0].closeBundle).call({} as never)).rejects.toThrow('Failed to upload')
  await hook(plugins[1].closeBundle).call({} as never)
  expect(existsSync(join(firstOut, 'a.js'))).toBe(true)
})
