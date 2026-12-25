import fc from 'fast-check'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import { build, type Plugin } from 'vite'
import { beforeEach, expect, test, vi } from 'vitest'
import * as sharedFs from '../src/shared/fs'
import { vitePluginUpload } from '../src/index'
import { createUploadFixture, uploadPathFor } from './helpers/upload'

const remote = vi.hoisted(() => ({ put: vi.fn(), uploadFrom: vi.fn(), publish: vi.fn() }))
vi.mock('ali-oss', () => ({ default: class { put = remote.put; async head() { throw { status: 404 } } } }))
vi.mock('basic-ftp', () => ({
  FileType: { File: 1, Directory: 2, SymbolicLink: 3 },
  Client: class {
    ftp = { verbose: false }
    async access() {}
    async ensureDir() {}
    async cd() {}
    staged = new Map<string, string | Buffer>()
    async size(name: string) {
      const file = this.staged.get(name)
      if (!file) throw { code: 550 }
      return typeof file === 'string' ? readFileSync(file).length : file.length
    }
    async list() { return [] }
    async uploadFrom(file: string | Readable, name: string) {
      if (typeof file === 'string') await remote.uploadFrom(file, name)
      this.staged.set(name, typeof file === 'string' ? file : await buffer(file))
    }
    async rename(from: string, to: string) {
      const file = this.staged.get(from)
      if (typeof file === 'string') await remote.publish(file, to)
      else expect(to).toMatch(/\/\.vite-upload\.json$/)
      this.staged.delete(from)
    }
    async remove(name: string) { this.staged.delete(name) }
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
    hook(plugin.writeBundle).call({} as never, {} as never, {})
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
      const { outDir } = createUploadFixture({ 'index.html': '<html><head></head></html>' })
      configure(plugins, outDir)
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
  expect(remote.publish.mock.calls).toEqual([[uploadPathFor(outDir, 'a.js'), 'a.js'], [uploadPathFor(outDir, 'index.html'), 'index.html']])
  expect(existsSync(join(outDir, 'a.js'))).toBe(false)
  expect(readFileSync(join(outDir, 'index.html'), 'utf8')).toBe('entry')
})

test('retains local OSS assets when FTP fails even with failOnError=false', async () => {
  const { outDir } = createUploadFixture({ 'a.js': 'asset', 'index.html': 'entry' })
  const plugins = createPlugins()
  configure(plugins, outDir)
  remote.uploadFrom.mockRejectedValue(new Error('FTP transfer rejected'))
  for (const plugin of plugins) await hook(plugin.closeBundle).call({} as never)
  expect(remote.uploadFrom.mock.calls.map(([file]) => file)).toEqual([uploadPathFor(outDir, 'a.js')])
  expect(remote.publish).not.toHaveBeenCalled()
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

test.each(['memory', 'generateBundle', 'writeBundle'])('does not deploy stale files after %s builds', async (mode) => {
  const { outDir: root } = createUploadFixture({ 'index.html': '<html><head></head></html>', 'dist/stale.js': 'old' })
  const plugins = createPlugins()
  const failure = () => { throw new Error('output failed') }
  const output: Plugin = {
    name: 'test-output',
    generateBundle: mode === 'generateBundle' ? failure : undefined,
    writeBundle: mode === 'writeBundle' ? failure : undefined,
  }
  const run = build({
    root, configFile: false, logLevel: 'silent',
    build: { write: mode !== 'memory', emptyOutDir: false },
    plugins: [output, ...plugins],
  })
  if (mode === 'memory') await run
  else await expect(run).rejects.toThrow('output failed')
  expect(remote.put).not.toHaveBeenCalled()
  expect(remote.uploadFrom).not.toHaveBeenCalled()
  expect(readFileSync(join(root, 'dist/stale.js'), 'utf8')).toBe('old')
})

test('a reused plugin deploys only the build that writes output', async () => {
  const { outDir: root } = createUploadFixture({ 'index.html': '<html><head></head></html>' })
  const plugins = createPlugins()
  for (const write of [true, false]) {
    await build({ root, configFile: false, logLevel: 'silent', build: { write }, plugins: [
      { name: 'test-asset', generateBundle() { this.emitFile({ type: 'asset', fileName: 'a.js', source: 'asset' }) } },
      ...plugins,
    ] })
    expect(remote.put).toHaveBeenCalledTimes(1)
    expect(remote.uploadFrom).toHaveBeenCalledTimes(2)
  }
})

test('uses the actual Vite output directory instead of uploading and deleting stale dist files', async () => {
  const { outDir: root } = createUploadFixture({ 'index.html': '<html><head></head></html>', 'dist/stale.js': 'old' })
  const dir = join(root, 'custom')
  await build({
    root, configFile: false, logLevel: 'silent', build: { rollupOptions: { output: { dir } } },
    plugins: [
      { name: 'test-asset', generateBundle() { this.emitFile({ type: 'asset', fileName: 'current.js', source: 'new' }) } },
      ...createPlugins(),
    ],
  })
  expect(remote.put.mock.calls.map(([key]) => key)).toEqual(['assets/current.js'])
  expect(remote.publish.mock.calls.map(([, name]) => name)).toEqual(['current.js', 'index.html'])
  expect(readFileSync(join(root, 'dist/stale.js'), 'utf8')).toBe('old')
  expect(existsSync(join(dir, 'current.js'))).toBe(false)
})

test('a failed second output prevents deployment of the first output', async () => {
  const { outDir: root } = createUploadFixture({ 'index.html': '<html><head></head></html>', 'dist/stale.js': 'old' })
  let outputs = 0
  const run = build({
    root, configFile: false, logLevel: 'silent', build: { emptyOutDir: false, rollupOptions: { output: [{}, {}] } },
    plugins: [
      { name: 'test-asset', generateBundle() { if (++outputs === 2) throw new Error('second output failed') } },
      ...createPlugins(),
    ],
  })
  await expect(run).rejects.toThrow('second output failed')
  expect(remote.put).not.toHaveBeenCalled()
  expect(remote.uploadFrom).not.toHaveBeenCalled()
})

test('does not guess a deployment target when several outputs bypass build.outDir', async () => {
  const { outDir: root } = createUploadFixture({ 'index.html': '<html><head></head></html>', 'dist/stale.js': 'old' })
  const output = ['one', 'two'].map((name) => ({ dir: join(root, name) }))
  await expect(build({
    root, configFile: false, logLevel: 'silent', build: { rollupOptions: { output } }, plugins: createPlugins(),
  })).rejects.toThrow(/multiple output directories/)
  expect(remote.put).not.toHaveBeenCalled()
  expect(remote.uploadFrom).not.toHaveBeenCalled()
})

test('combined deployment hashes shared files once, detects replacements and discards hashes between builds', async () => {
  const { outDir } = createUploadFixture({ 'a.js': 'one', 'b.js': 'two', 'index.html': 'home' })
  const plugins = vitePluginUpload({
    oss: { open: true, bucket: 'bucket', region: 'oss-cn-hangzhou', accessKeyId: 'id', accessKeySecret: 'secret', uploadDir: 'assets' },
    ftp: { open: true, host: 'example.com', user: 'user', password: 'password', uploadPath: '/site', autoUpload: true },
  })
  const md5 = vi.spyOn(sharedFs, 'getFileMd5')
  const counts = (name: string) => md5.mock.calls.filter(([file]) => file === uploadPathFor(outDir, name)).length
  try {
    configure(plugins, outDir)
    await hook(plugins[0].closeBundle).call({} as never)
    writeFileSync(join(outDir, 'replacement'), 'new')
    renameSync(join(outDir, 'replacement'), join(outDir, 'b.js'))
    await hook(plugins[1].closeBundle).call({} as never)
    expect(counts('a.js')).toBe(1)
    expect(counts('b.js')).toBe(2)
    expect(counts('index.html')).toBe(1)
    configure(plugins, outDir)
    for (const plugin of plugins) await hook(plugin.closeBundle).call({} as never)
    expect(counts('a.js')).toBe(2)
    expect(counts('b.js')).toBe(3)
  } finally { md5.mockRestore() }
})
