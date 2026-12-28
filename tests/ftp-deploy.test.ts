import fc from 'fast-check'
import fs from 'node:fs'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import { stripVTControlCharacters } from 'node:util'
import { beforeEach, expect, test, vi } from 'vitest'
import { deployFtp } from '../src/ftp/deploy'
import { createUploadFixture, deferred, uploadPathFor } from './helpers/upload'

const ftpMock = vi.hoisted(() => ({
  publish: vi.fn(), writeState: vi.fn(), size: vi.fn(), access: vi.fn(), ensureDir: vi.fn(), cd: vi.fn(), list: vi.fn(), uploadFrom: vi.fn(), downloadTo: vi.fn(), close: vi.fn(),
  constructor: vi.fn(), select: vi.fn(), checkbox: vi.fn(),
}))
vi.mock('basic-ftp', () => ({
  FileType: { File: 1, Directory: 2, SymbolicLink: 3 },
  Client: class {
    constructor() { ftpMock.constructor() }
    ftp = { verbose: false }
    access(...args: unknown[]) { return ftpMock.access.apply(this, args) }
    ensureDir(...args: unknown[]) { return ftpMock.ensureDir.apply(this, args) }
    cd(...args: unknown[]) { return ftpMock.cd.apply(this, args) }
    list(...args: unknown[]) { return ftpMock.list.apply(this, args) }
    staged = new Map<string, string | Buffer>()
    async size(name: string) {
      const source = this.staged.get(name)
      if (source === undefined) return ftpMock.size(name)
      return typeof source === 'string' ? fs.statSync(source).size : source.length
    }
    async uploadFrom(source: string | Readable, name: string) {
      if (typeof source === 'string') await ftpMock.uploadFrom.call(this, source, name)
      this.staged.set(name, typeof source === 'string' ? source : await buffer(source))
    }
    async rename(from: string, to: string) {
      const source = this.staged.get(from)
      if (typeof source === 'string') await ftpMock.publish(source, to)
      else await ftpMock.writeState(source, to)
      this.staged.delete(from)
    }
    async remove(name: string) { this.staged.delete(name) }
    downloadTo(...args: unknown[]) { return ftpMock.downloadTo.apply(this, args) }
    close() { ftpMock.close.call(this) }
  },
}))
vi.mock('@inquirer/prompts', () => ({ select: ftpMock.select, checkbox: ftpMock.checkbox }))

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  for (const fn of Object.values(ftpMock)) fn.mockReset()
  ftpMock.access.mockResolvedValue(undefined)
  ftpMock.ensureDir.mockResolvedValue(undefined)
  ftpMock.cd.mockResolvedValue(undefined)
  ftpMock.size.mockRejectedValue({ code: 550 })
  ftpMock.list.mockResolvedValue([])
  ftpMock.uploadFrom.mockResolvedValue(undefined)
  ftpMock.select.mockRejectedValue(new Error('Unexpected interactive prompt'))
  ftpMock.checkbox.mockRejectedValue(new Error('Unexpected interactive prompt'))
})

const deploymentOptions = {
  host: 'example.com', user: 'user', password: 'password', uploadPath: '/assets',
  autoUpload: true, fancy: false, concurrency: 1, maxRetries: 1, retryDelay: 0,
}

test.each([true, false])('lists uploaded page URLs with manifest mapping=%s', async (mapped) => {
  const meta = '<meta name="vite-plugin-upload-manifest" content="oss-manifest.json">'
  const { outDir } = createUploadFixture({
    'index.html': mapped ? meta : '',
    'dp/index.html': mapped ? meta : '',
    'clear.html': '',
    'demo page.html': mapped ? meta : '',
    'assets/app.js': 'app',
  })
  const base = 'https://events.example.com/mvp/photowall/'
  const result = await deployFtp({ ...deploymentOptions, outDir, alias: 'https://events.example.com', uploadPath: '/mvp/photowall' })
  expect(result).toMatchObject({ success: true, totalFiles: 5 })
  const logs = stripVTControlCharacters(vi.mocked(console.log).mock.calls.flat().join('\n'))
  const rows = logs.split('\n').map((line) => line.trim()).filter((line) => line.startsWith('访问  '))
  expect(rows).toEqual([
    `访问  ${base}`,
    ...(mapped ? [] : [`访问  ${base}clear.html`]),
    `访问  ${base}demo%20page.html`,
    `访问  ${base}dp/`,
  ])
})

test('rejects an empty FTP outDir before connecting and respects failOnError', async () => {
  const { outDir } = createUploadFixture()
  await expect(deployFtp({ ...deploymentOptions, outDir })).rejects.toThrow('FTP outDir contains no files to upload')
  const result = await deployFtp({ ...deploymentOptions, outDir, failOnError: false })
  expect(result).toMatchObject({ success: false, outDir, totalFiles: 0, failedCount: 1 })
  expect(result.targets).toEqual([expect.objectContaining({ name: 'local output', totalFiles: 0, failedCount: 1 })])
  expect(ftpMock.constructor).not.toHaveBeenCalled()
})

test('deduplicates normalized targets and scans local files once across targets', async () => {
  const { outDir } = createUploadFixture({ 'nested/a.js': 'a' })
  const scan = vi.spyOn(fs, 'readdirSync')
  const result = await deployFtp({ ...deploymentOptions, outDir, uploadPath: ['/assets/', 'assets', '/other'] })
  expect(result).toMatchObject({ success: true, totalFiles: 2, failedCount: 0 })
  expect(result.targets.map((target) => target.name)).toEqual(['example.com /assets', 'example.com /other'])
  expect(ftpMock.publish.mock.calls).toEqual([[uploadPathFor(outDir, 'nested/a.js'), 'a.js'], [uploadPathFor(outDir, 'nested/a.js'), 'a.js']])
  expect(ftpMock.ensureDir).toHaveBeenCalledWith('/assets')
  expect(ftpMock.ensureDir).toHaveBeenCalledWith('/other')
  expect(ftpMock.ensureDir).toHaveBeenCalledWith('nested')
  expect(scan.mock.calls.filter(([dir]) => dir === outDir)).toHaveLength(1)
  expect(ftpMock.constructor).toHaveBeenCalledTimes(2)
  expect(ftpMock.close).toHaveBeenCalledTimes(2)
})

test.each([true, false])('closes a failed preflight connection with failOnError=%s', async (failOnError) => {
  const { outDir } = createUploadFixture({ 'a.js': 'a' })
  ftpMock.access.mockRejectedValue(new Error('connection refused'))
  const deployment = deployFtp({ ...deploymentOptions, outDir, failOnError })
  if (failOnError) await expect(deployment).rejects.toThrow('Failed to deploy 1 of 1 FTP targets')
  else await expect(deployment).resolves.toMatchObject({ success: false, totalFiles: 1, failedCount: 1 })
  expect(ftpMock.uploadFrom).not.toHaveBeenCalled()
  expect(ftpMock.close).toHaveBeenCalledTimes(1)
})

test('reconnects after upload failure and re-enters the target directory', async () => {
  const { outDir } = createUploadFixture({ 'a.js': 'a' })
  ftpMock.uploadFrom.mockRejectedValueOnce(new Error('connection reset')).mockResolvedValue(undefined)
  const result = await deployFtp({ ...deploymentOptions, outDir, maxRetries: 2 })
  expect(result).toMatchObject({ success: true, totalFiles: 1, failedCount: 0 })
  expect(ftpMock.access).toHaveBeenCalledTimes(2)
  expect(ftpMock.uploadFrom).toHaveBeenCalledTimes(2)
  expect(ftpMock.cd).toHaveBeenCalledWith('/assets')
  expect(ftpMock.ensureDir.mock.calls).toEqual([['/assets']])
  expect(ftpMock.close).toHaveBeenCalledTimes(2)
})

test('does not multiply connection retries inside file retries', async () => {
  const { outDir } = createUploadFixture({ 'a.js': 'a' })
  ftpMock.access.mockResolvedValueOnce(undefined).mockRejectedValue(new Error('reconnection refused'))
  ftpMock.uploadFrom.mockRejectedValueOnce(new Error('transfer reset'))
  const result = await deployFtp({ ...deploymentOptions, outDir, maxRetries: 3, failOnError: false })
  expect(result).toMatchObject({ success: false, totalFiles: 1, failedCount: 1 })
  expect(ftpMock.access).toHaveBeenCalledTimes(3)
  expect(ftpMock.uploadFrom).toHaveBeenCalledTimes(1)
})

test('autoUpload does not prompt for backups when remote files exist', async () => {
  const { outDir } = createUploadFixture({ 'index.html': 'new html' })
  ftpMock.list.mockResolvedValue([{ name: 'index.html', type: 1, size: 3 }])
  expect((await deployFtp({ ...deploymentOptions, outDir })).success).toBe(true)
  expect(ftpMock.select).not.toHaveBeenCalled()
  expect(ftpMock.checkbox).not.toHaveBeenCalled()
  expect(ftpMock.publish).toHaveBeenCalledExactlyOnceWith(uploadPathFor(outDir, 'index.html'), 'index.html')
})

test.each([true, false])('backup failures prevent overwriting application files with failOnError=%s', async (failOnError) => {
  const { outDir } = createUploadFixture({ 'index.html': 'new html' })
  ftpMock.list.mockResolvedValue([{ name: 'index.html', type: 1, size: 3 }])
  ftpMock.downloadTo.mockRejectedValue(new Error('permission denied'))
  const deployment = deployFtp({ ...deploymentOptions, outDir, singleBack: true, failOnError })
  if (failOnError) await expect(deployment).rejects.toThrow('Failed to deploy')
  else expect(await deployment).toMatchObject({ success: false, failedCount: 1 })
  expect(ftpMock.downloadTo).toHaveBeenCalledTimes(1)
  expect(ftpMock.uploadFrom).not.toHaveBeenCalled()
  expect(fs.readFileSync(join(outDir, 'index.html'), 'utf8')).toBe('new html')
  expect(ftpMock.close).toHaveBeenCalledTimes(1)
})

test('cancelling interactive upload creates no remote connection', async () => {
  const { outDir } = createUploadFixture({ 'a.js': 'a' })
  ftpMock.select.mockResolvedValue('否')
  const result = await deployFtp({ ...deploymentOptions, outDir, autoUpload: false })
  expect(result).toMatchObject({ success: true, targets: [], totalFiles: 0 })
  expect(ftpMock.constructor).not.toHaveBeenCalled()
  expect(ftpMock.uploadFrom).not.toHaveBeenCalled()
})

test('unattended multiple-server deployment requires an explicit target', async () => {
  const { outDir } = createUploadFixture({ 'a.js': 'a' })
  await expect(deployFtp({ ...deploymentOptions, outDir, ftps: [
    { name: 'one', host: 'one.example', user: 'user', password: 'password' },
    { name: 'two', host: 'two.example', user: 'user', password: 'password' },
  ] })).rejects.toThrow(/defaultFtp/)
  expect(ftpMock.checkbox).not.toHaveBeenCalled()
  expect(ftpMock.access).not.toHaveBeenCalled()
})

test.each([true, false])('does not publish HTML when an asset fails with failOnError=%s', async (failOnError) => {
  const { outDir } = createUploadFixture({ 'index.html': 'html', 'a.js': 'a' })
  ftpMock.uploadFrom.mockRejectedValue(new Error('transfer rejected'))
  const deployment = deployFtp({ ...deploymentOptions, outDir, failOnError })
  if (failOnError) await expect(deployment).rejects.toThrow('Failed to deploy')
  else expect((await deployment).success).toBe(false)
  expect(ftpMock.uploadFrom.mock.calls).toEqual([[uploadPathFor(outDir, 'a.js'), expect.stringMatching(/\.part$/)]])
  expect(ftpMock.publish).not.toHaveBeenCalled()
})

test('bounds concurrency per connection and publishes HTML only after all assets finish', async () => {
  const { outDir } = createUploadFixture({ 'a.js': 'a', 'b.js': 'b', 'c.js': 'c', 'index.html': 'html' })
  const fullWindow = deferred()
  const release = deferred()
  const activeClients = new Set<unknown>()
  let peak = 0
  ftpMock.uploadFrom.mockImplementation(async function (this: unknown, name: string) {
    expect(activeClients.has(this)).toBe(false)
    activeClients.add(this)
    peak = Math.max(peak, activeClients.size)
    if (activeClients.size === 2) fullWindow.resolve()
    if (name.endsWith('.js')) await release.promise
    activeClients.delete(this)
  })
  const deployment = deployFtp({ ...deploymentOptions, outDir, concurrency: 2 })
  await fullWindow.promise
  try {
    expect(ftpMock.uploadFrom).toHaveBeenCalledTimes(2)
    expect(ftpMock.uploadFrom.mock.calls.some(([file]) => file.endsWith('index.html'))).toBe(false)
  } finally { release.resolve() }
  expect(await deployment).toMatchObject({ success: true, totalFiles: 4, failedCount: 0 })
  expect(peak).toBe(2)
  expect(ftpMock.publish.mock.calls.at(-1)).toEqual([uploadPathFor(outDir, 'index.html'), 'index.html'])
  expect(ftpMock.publish.mock.calls.map(([, name]) => name).sort()).toEqual(['a.js', 'b.js', 'c.js', 'index.html'])
  expect(ftpMock.close).toHaveBeenCalledTimes(2)
})

test('every FTP connection receives the configured FTPS mode and TLS options', async () => {
  await fc.assert(fc.asyncProperty(
    fc.constantFrom<boolean | 'implicit' | undefined>(false, true, 'implicit', undefined),
    fc.integer({ min: 1, max: 5 }),
    async (secure, concurrency) => {
      ftpMock.access.mockClear()
      const { outDir } = createUploadFixture(Object.fromEntries(
        Array.from({ length: concurrency }, (_, index) => [`${index}.js`, 'asset']),
      ))
      const secureOptions = { servername: 'example.com' }
      const result = await deployFtp({ ...deploymentOptions, outDir, secure, secureOptions, concurrency })
      expect(result).toMatchObject({ success: true, totalFiles: concurrency })
      expect(ftpMock.access).toHaveBeenCalledTimes(concurrency)
      for (const [options] of ftpMock.access.mock.calls) {
        expect(options.secure).toBe(secure ?? false)
        expect(options.secureOptions).toBe(secureOptions)
      }
    },
  ), { numRuns: 25 })
})

test.each([
  { autoUpload: true, singleBack: false },
  { autoUpload: true, singleBack: true },
  { autoUpload: false, singleBack: false },
  { autoUpload: false, singleBack: true },
])('failed FTP state inspection prevents all writes ($autoUpload, $singleBack)', async ({ autoUpload, singleBack }) => {
  const { outDir } = createUploadFixture({ 'index.html': 'asset' })
  ftpMock.select.mockResolvedValueOnce('是')
  ftpMock.list.mockRejectedValue(new Error('listing unavailable'))
  const result = await deployFtp({ ...deploymentOptions, outDir, autoUpload, singleBack, failOnError: false })
  expect(result.success).toBe(false)
  expect(ftpMock.uploadFrom).not.toHaveBeenCalled()
  expect(ftpMock.writeState).not.toHaveBeenCalled()
})

test.each([
  { transferMode: 'invalid' as never },
  { outDir: '' },
  { outDir: '   ' },
  { port: Number.NaN },
  { port: 0 },
  { port: 65536 },
  { host: '   ' },
])('rejects invalid FTP option %j before connecting', async (override) => {
  await expect(deployFtp({ ...deploymentOptions, outDir: 'dist', ...override })).rejects.toThrow('配置错误')
  expect(ftpMock.constructor).not.toHaveBeenCalled()
})

test('deduplicates concurrent remote directory creation across workers', async () => {
  const { outDir } = createUploadFixture({ 'nested/a.js': 'a', 'nested/b.js': 'b', 'nested/c.js': 'c', 'nested/d.js': 'd' })
  const dirCreated = deferred()
  const releaseDir = deferred()
  ftpMock.ensureDir.mockImplementation(async (dir: string) => {
    if (dir === 'nested') { dirCreated.resolve(); await releaseDir.promise }
  })
  const deployment = deployFtp({ ...deploymentOptions, outDir, concurrency: 4 })
  await dirCreated.promise
  releaseDir.resolve()
  expect((await deployment).success).toBe(true)
  expect(ftpMock.ensureDir.mock.calls.filter(([dir]) => dir === 'nested')).toHaveLength(1)
  expect(ftpMock.cd).toHaveBeenCalledWith('/assets/nested')
})

test('defaults FTP concurrency to 4 when omitted', async () => {
  const { outDir } = createUploadFixture(Object.fromEntries(
    Array.from({ length: 6 }, (_, i) => [`file-${i}.js`, 'asset']),
  ))
  const fullWindow = deferred()
  const release = deferred()
  const activeClients = new Set<unknown>()
  let peak = 0
  ftpMock.uploadFrom.mockImplementation(async function (this: unknown) {
    activeClients.add(this)
    peak = Math.max(peak, activeClients.size)
    if (activeClients.size === 4) fullWindow.resolve()
    await release.promise
    activeClients.delete(this)
  })
  const { concurrency: _omitted, ...optionsWithoutConcurrency } = deploymentOptions
  const deployment = deployFtp({ ...optionsWithoutConcurrency, outDir })
  await fullWindow.promise
  try {
    expect(ftpMock.uploadFrom).toHaveBeenCalledTimes(4)
  } finally { release.resolve() }
  expect(await deployment).toMatchObject({ success: true, totalFiles: 6, failedCount: 0 })
  expect(peak).toBe(4)
  expect(ftpMock.access).toHaveBeenCalledTimes(4)
  expect(ftpMock.close).toHaveBeenCalledTimes(4)
})

test('reads successful HTML pages once across targets and recognizes varied meta attributes', async () => {
  const { outDir } = createUploadFixture({
    'index.html': "<META content='manifest.json' NAME = 'vite-plugin-upload-manifest'>",
    'other.html': '<!-- <meta name="vite-plugin-upload-manifest"> -->',
  })
  const read = vi.spyOn(fs.promises, 'readFile')
  await deployFtp({ ...deploymentOptions, outDir, alias: 'https://example.org', uploadPath: ['/one', '/two'] })
  const rows = stripVTControlCharacters(vi.mocked(console.log).mock.calls.flat().join('\n'))
    .split('\n').map((line) => line.trim()).filter((line) => line.startsWith('访问  '))
  expect(rows).toEqual(['访问  https://example.org/one/', '访问  https://example.org/two/'])
  expect(read.mock.calls.filter(([file]) => String(file).startsWith(outDir))).toHaveLength(2)
})

test('a failed mapped page does not hide another successfully uploaded page', async () => {
  const { outDir } = createUploadFixture({ 'index.html': '<meta name="vite-plugin-upload-manifest">', 'other.html': 'ok' })
  ftpMock.uploadFrom.mockRejectedValueOnce(new Error('failed'))
  await deployFtp({ ...deploymentOptions, outDir, alias: 'https://example.org', failOnError: false })
  expect(vi.mocked(console.log).mock.calls.flat().join('\n')).toContain('https://example.org/assets/other.html')
})

test('rejects an ambiguous default server before opening a connection', async () => {
  const { outDir } = createUploadFixture({ 'a.js': 'a' })
  const ftps = ['one', 'two'].map((host) => ({ name: 'prod', host, user: 'user', password: 'password' }))
  await expect(deployFtp({ ...deploymentOptions, outDir, ftps, defaultFtp: 'prod' })).rejects.toThrow(/defaultFtp/)
  expect(ftpMock.access).not.toHaveBeenCalled()
})

function simulateFtpState() {
  const states = new Map<string, Buffer>()
  const files = new Map<string, number>([['index.html', 4], ['app.js', 3]])
  ftpMock.writeState.mockImplementation(async (bytes: Buffer, path: string) => {
    states.set(path, bytes)
  })
  ftpMock.size.mockImplementation(async (path: string) => {
    if (!states.has(path)) throw { code: 550 }
    return states.get(path)!.length
  })
  ftpMock.list.mockImplementation(async () => {
    const entries = Array.from(files, ([name, size]) => ({ name, type: 1, size }))
    if (states.size) entries.push({ name: '.vite-upload.json', type: 1, size: states.values().next().value!.length })
    return entries
  })
  ftpMock.downloadTo.mockImplementation(async (dest, path) => dest.end(states.get(path)))
  return { files, states }
}

test('FTP skips unchanged files and their backups, repairs missing files and invalidates state before a forced deployment', async () => {
  const { outDir } = createUploadFixture({ 'index.html': 'home', 'app.js': 'one' })
  const options = { ...deploymentOptions, outDir }
  const { files, states } = simulateFtpState()
  await deployFtp(options)
  expect(states.size).toBe(1)
  ftpMock.uploadFrom.mockClear()
  ftpMock.publish.mockClear()
  ftpMock.writeState.mockClear()
  const repeat = await deployFtp({ ...options, singleBack: true })
  expect(repeat).toMatchObject({ success: true, totalFiles: 2, skippedCount: 2, uploadedBytes: 0 })
  expect(ftpMock.uploadFrom).not.toHaveBeenCalled()
  expect(ftpMock.writeState).not.toHaveBeenCalled()
  fs.writeFileSync(join(outDir, 'app.js'), 'two')
  expect(await deployFtp({ ...options, singleBack: true })).toMatchObject({ skippedCount: 1, uploadedBytes: 3 })
  expect(ftpMock.publish.mock.calls.map(([, name]) => name)).toEqual(['app.js'])
  files.delete('app.js')
  expect(await deployFtp(options)).toMatchObject({ skippedCount: 1, uploadedBytes: 3 })
  files.set('app.js', 3)
  expect(await deployFtp({ ...options, incremental: false })).toMatchObject({ skippedCount: 0, uploadedBytes: 7 })
  expect(await deployFtp(options)).toMatchObject({ skippedCount: 0 })
  states.set('/assets/.vite-upload.json', Buffer.from('{"format":"vite-plugin-upload/1","files":['))
  expect(await deployFtp(options)).toMatchObject({ skippedCount: 0 })
})

test('a zero-byte FTP snapshot triggers a full upload and restores incremental uploads', async () => {
  const { outDir } = createUploadFixture({ 'app.js': 'one', 'index.html': 'home' })
  const options = { ...deploymentOptions, outDir }
  const { states } = simulateFtpState()
  states.set('/assets/.vite-upload.json', Buffer.alloc(0))

  expect(await deployFtp(options)).toMatchObject({ success: true, skippedCount: 0, uploadedBytes: 7 })
  expect(ftpMock.publish.mock.calls.map(([, name]) => name)).toEqual(['app.js', 'index.html'])
  expect(await deployFtp(options)).toMatchObject({ success: true, skippedCount: 2, uploadedBytes: 0 })
})

test('an empty download of a nonempty FTP state file never authorizes an overwrite', async () => {
  const { outDir } = createUploadFixture({ 'app.js': 'one' })
  const { states } = simulateFtpState()
  states.set('/assets/.vite-upload.json', Buffer.from('personal data'))
  ftpMock.downloadTo.mockImplementationOnce(async dest => dest.end())

  await expect(deployFtp({ ...deploymentOptions, outDir })).rejects.toThrow('Failed to deploy')
  expect(ftpMock.uploadFrom).not.toHaveBeenCalled()
  expect(ftpMock.writeState).not.toHaveBeenCalled()
})

test('interrupted FTP writes cannot cause a rollback to skip partially overwritten files', async () => {
  const { outDir } = createUploadFixture({ 'app.js': 'one', 'index.html': 'home' })
  const options = { ...deploymentOptions, outDir }
  simulateFtpState()
  await deployFtp(options)
  fs.writeFileSync(join(outDir, 'app.js'), 'two')
  fs.writeFileSync(join(outDir, 'index.html'), 'next')
  ftpMock.uploadFrom.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('interrupted'))
  expect(await deployFtp({ ...options, failOnError: false })).toMatchObject({ success: false })
  fs.writeFileSync(join(outDir, 'app.js'), 'one')
  fs.writeFileSync(join(outDir, 'index.html'), 'home')
  ftpMock.uploadFrom.mockClear()
  ftpMock.publish.mockClear()
  expect(await deployFtp(options)).toMatchObject({ success: true, skippedCount: 0 })
  expect(ftpMock.publish.mock.calls.map(([, name]) => name)).toEqual(['app.js', 'index.html'])
})

test('FTP refuses local state collisions and aborts before overwrite if invalidation fails', async () => {
  const { outDir } = createUploadFixture({ 'app.js': 'one' })
  const options = { ...deploymentOptions, outDir }
  simulateFtpState()
  await deployFtp(options)
  ftpMock.uploadFrom.mockClear()
  ftpMock.publish.mockClear()
  fs.writeFileSync(join(outDir, 'app.js'), 'two')
  ftpMock.writeState.mockRejectedValueOnce(new Error('read-only'))
  await expect(deployFtp(options)).rejects.toThrow('Failed to deploy')
  expect(ftpMock.uploadFrom).not.toHaveBeenCalled()
  fs.writeFileSync(join(outDir, '.vite-upload.json'), 'local')
  await expect(deployFtp(options)).rejects.toThrow('Reserved FTP')
})

test('does not replace an unrelated remote file or symlink at the reserved path', async () => {
  const { outDir } = createUploadFixture({ 'app.js': 'one' })
  const options = { ...deploymentOptions, outDir, failOnError: false }
  const { states } = simulateFtpState()
  states.set('/assets/.vite-upload.json', Buffer.from('personal data'))
  expect(await deployFtp(options)).toMatchObject({ success: false })
  ftpMock.list.mockResolvedValue([{ type: 3, name: '.vite-upload.json', size: 4 }])
  expect(await deployFtp(options)).toMatchObject({ success: false })
  expect(ftpMock.uploadFrom).not.toHaveBeenCalled()
  expect(ftpMock.writeState).not.toHaveBeenCalled()
})

test.each([true, false])('SIZE 550 never bypasses ownership checks (incremental=%s)', async (incremental) => {
  const { outDir } = createUploadFixture({ 'app.js': 'one' })
  const { states } = simulateFtpState()
  states.set('/assets/.vite-upload.json', Buffer.from('{"format":"other"}'))
  ftpMock.size.mockRejectedValue({ code: 550 })
  const result = await deployFtp({ ...deploymentOptions, outDir, incremental, failOnError: false })
  expect(result.success).toBe(false)
  expect(ftpMock.uploadFrom).not.toHaveBeenCalled()
  expect(ftpMock.writeState).not.toHaveBeenCalled()
})

test('a snapshot hidden from the FTP listing stops deployment before writing', async () => {
  const { outDir } = createUploadFixture({ 'app.js': 'one' })
  ftpMock.size.mockResolvedValue(12)
  await expect(deployFtp({ ...deploymentOptions, outDir, singleBack: true })).rejects.toThrow('Failed to deploy')
  expect(ftpMock.uploadFrom).not.toHaveBeenCalled()
  expect(ftpMock.writeState).not.toHaveBeenCalled()
})
