import chalk from 'chalk'
import { createHash } from 'node:crypto'
import fc from 'fast-check'
import type OSS from 'ali-oss'
import { stripVTControlCharacters } from 'node:util'
import { existsSync, linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { build } from 'vite'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import vitePluginDeployOss from '../src/oss'
import { deployOss } from '../src/oss/deploy'
import { createUploadFixture, deferred, uploadPathFor } from './helpers/upload'

const ossMock = vi.hoisted(() => ({
  head: vi.fn(),
  put: vi.fn(),
  multipartUpload: vi.fn(),
}))

vi.mock('ali-oss', () => ({
  default: class {
    head = ossMock.head
    put = ossMock.put
    multipartUpload = ossMock.multipartUpload
    generateObjectUrl = (key: string) => `https://bucket.oss-cn-hangzhou.aliyuncs.com/${key}`
  },
}))

const deploymentOptions = {
  accessKeyId: 'id', accessKeySecret: 'secret', bucket: 'bucket', region: 'oss-cn-hangzhou',
  uploadDir: 'assets', fancy: false, retryTimes: 1,
}

beforeEach(() => {
  ossMock.head.mockReset().mockRejectedValue({ status: 404 })
  ossMock.put.mockReset().mockResolvedValue({ res: { status: 200 } })
  ossMock.multipartUpload.mockReset().mockResolvedValue({ res: { status: 200 } })
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

test('skips OSS manifest when any upload fails', async () => {
  const outDir = createUploadFixture().outDir
  writeFileSync(join(outDir, 'a.js'), 'a')
  writeFileSync(join(outDir, 'b.js'), 'b')
  const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {})

  ossMock.put.mockImplementation(async (name: string) => ({
    res: { status: name.endsWith('b.js') ? 500 : 200 },
  }))

  const result = await deployOss({
    ...deploymentOptions,
    outDir,
    manifest: true,
    retryTimes: 1,
    failOnError: false,
    fancy: false,
  })

  expect(result.success).toBe(false)
  expect(consoleLog.mock.calls.some((call) => call.join(' ').includes('文件上传结束，成功 1/2，失败 1'))).toBe(true)
  expect(ossMock.put).not.toHaveBeenCalledWith(
    'assets/oss-manifest.json',
    expect.any(String),
    expect.any(Object),
  )
})

test('uploads one resource set and prints each manifest mapped to an output HTML file', async () => {
  const { outDir } = createUploadFixture({
    'assets/app.js': 'app',
    'index.html': '<html><head></head><body>Capture</body></html>',
    'dp/index.html': '<html><head><meta content="https://old.example.com" name="vite-plugin-upload-manifest"></head></html>',
    'other.html': '<html><head></head><body>Other</body></html>',
    'oss-manifest.json': 'stale capture manifest',
    'oss-manifest-screen.json': 'stale screen manifest',
  })
  const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {})
  const uploaded = new Map<string, string>()
  ossMock.put.mockImplementation(async (key: string, filePath: string) => {
    uploaded.set(key, readFileSync(filePath, 'utf8'))
    return { res: { status: 200 } }
  })

  const result = await deployOss({
    ...deploymentOptions, outDir, alias: 'https://oss.example.com', fancy: false,
    manifest: [
      { fileName: 'oss-manifest.json', html: 'index.html', run: './index.html' },
      { fileName: 'oss-manifest-screen.json', html: 'dp/index.html', run: './index.html#/screen' },
    ],
  })

  const [captureUrl, screenUrl] = ['oss-manifest.json', 'oss-manifest-screen.json'].map((name) => `https://oss.example.com/assets/${name}`)
  expect(result).toMatchObject({ success: true, manifestUrl: captureUrl, manifestUrls: [captureUrl, screenUrl] })
  expect(ossMock.put.mock.calls.map(([key]) => key).slice(-2)).toEqual(['assets/oss-manifest.json', 'assets/oss-manifest-screen.json'])
  expect(ossMock.put).toHaveBeenCalledTimes(6)
  expect(uploaded.get('assets/index.html')).toContain(`name="vite-plugin-upload-manifest" content="${captureUrl}"`)
  const screenHtml = uploaded.get('assets/dp/index.html')!
  expect(screenHtml.match(/vite-plugin-upload-manifest/g)).toHaveLength(1)
  expect(screenHtml).toContain(`name="vite-plugin-upload-manifest" content="${screenUrl}"`)
  expect(uploaded.get('assets/other.html')).not.toContain('vite-plugin-upload-manifest')

  const capture = JSON.parse(uploaded.get('assets/oss-manifest.json')!)
  const screen = JSON.parse(uploaded.get('assets/oss-manifest-screen.json')!)
  expect(capture.run).toBe('./index.html')
  expect(screen).toEqual({ ...capture, run: './index.html#/screen' })
  expect(capture.files.map(({ file }: { file: string }) => file).sort()).toEqual(['assets/app.js', 'dp/index.html', 'index.html', 'other.html'])
  for (const { key, md5 } of capture.files) {
    expect(md5).toBe(createHash('md5').update(uploaded.get(key)!).digest('hex'))
  }
  const log = stripVTControlCharacters(consoleLog.mock.calls.flat().join('\n'))
  expect(log).toContain(`清单  ${captureUrl}`)
  expect(log).toContain(`清单  ${screenUrl}`)
  expect(log).not.toContain('网页  ')
})

test('generates and regenerates an HTML entry from run and logs the manifest URL', async () => {
  const { outDir } = createUploadFixture({ 'index.html': '<html><head></head></html>' })
  const alias = 'https://oss.example.com'
  const url = `${alias}/assets/screen.json`
  const browserUrl = `${alias}/assets/dp/index.html`
  const consoleLog = vi.mocked(console.log)
  const options = { ...deploymentOptions, outDir, alias }
  const capturedHtml: string[] = []
  ossMock.put.mockImplementation(async (key: string, filePath: string) => {
    if (key === 'assets/dp/index.html') capturedHtml.push(readFileSync(filePath, 'utf8'))
    return { res: { status: 200 } }
  })

  for (const run of ['./index.html?layout=wide&mode=wall#/screen', './index.html#/next']) {
    const result = await deployOss({
      ...options, manifest: { fileName: 'screen.json', generateHtml: 'dp/index.html', run },
    })
    expect(result.success).toBe(true)
    const html = capturedHtml.at(-1)!
    expect(html.match(/name="vite-plugin-upload-manifest"/g)).toHaveLength(1)
    expect(html).toContain(`content="${url}"`)
    const redirect = run.replace('./index.html', '../index.html').replaceAll('&', '&amp;')
    expect(html).toContain(`http-equiv="refresh" content="0; url=${redirect}"`)
    expect(html).toContain(`href="${redirect}"`)
    const manifest = JSON.parse(readFileSync(join(outDir, 'screen.json'), 'utf8'))
    expect(manifest.run).toBe(run)
    expect(manifest.files).toContainEqual(expect.objectContaining({
      file: 'dp/index.html', url: browserUrl, md5: createHash('md5').update(html).digest('hex'),
    }))
  }

  const log = stripVTControlCharacters(consoleLog.mock.calls.flat().join('\n'))
  expect(log).toContain(`清单  ${url}`)
  expect(log).not.toContain('网页  ')
})

test('leaves an existing app page untouched if generateHtml points to it', async () => {
  const html = '<html><head></head><body>Original</body></html>'
  const { outDir } = createUploadFixture({ 'index.html': html, 'dp/index.html': html })
  await expect(deployOss({
    ...deploymentOptions, outDir, alias: 'https://oss.example.com', manifest: { generateHtml: 'dp/index.html' },
  })).rejects.toThrow('manifest.generateHtml cannot overwrite an existing HTML file')
  expect(readFileSync(join(outDir, 'dp/index.html'), 'utf8')).toBe(html)
  expect(ossMock.put).not.toHaveBeenCalled()
})

test('prints the complete OSS object URL for each manifest without a configured public base', async () => {
  const { outDir } = createUploadFixture({ 'index.html': '<html><head></head></html>' })
  const result = await deployOss({
    ...deploymentOptions, outDir, manifest: [{}, { fileName: 'screen.json' }],
  })
  const urls = ['oss-manifest.json', 'screen.json'].map((file) => `https://bucket.oss-cn-hangzhou.aliyuncs.com/assets/${file}`)
  expect(result.manifestUrls).toEqual(urls)
  const log = stripVTControlCharacters(vi.mocked(console.log).mock.calls.flat().join('\n'))
  for (const url of urls) expect(log).toContain(`清单  ${url}`)
})

test('a Vite build generates HTML and relative manifests with OSS upload disabled', async () => {
  const { outDir: root } = createUploadFixture({ 'index.html': '<!doctype html><html><head></head><body>App</body></html>' })
  await build({ root, configFile: false, logLevel: 'silent', plugins: [vitePluginDeployOss({
    ...deploymentOptions, accessKeyId: '', accessKeySecret: '', bucket: '', alias: undefined,
    manifest: [
      { fileName: 'capture.json', run: './index.html' },
      { fileName: 'screen.json', generateHtml: 'dp/index.html', run: './index.html#/screen' },
    ],
  })] })
  const dist = join(root, 'dist')
  const capture = JSON.parse(readFileSync(join(dist, 'capture.json'), 'utf8'))
  const screen = JSON.parse(readFileSync(join(dist, 'screen.json'), 'utf8'))
  expect(screen).toEqual({ ...capture, run: './index.html#/screen' })
  expect(readFileSync(join(dist, 'index.html'), 'utf8')).toContain('name="vite-plugin-upload-manifest" content="capture.json"')
  const screenHtml = readFileSync(join(dist, 'dp/index.html'), 'utf8')
  expect(screenHtml).toContain('name="vite-plugin-upload-manifest" content="../screen.json"')
  expect(screenHtml).toContain('content="0; url=../index.html#/screen"')
  expect(screen.files).toContainEqual({
    file: 'dp/index.html', key: 'dp/index.html', url: './dp/index.html', md5: createHash('md5').update(screenHtml).digest('hex'),
  })
  expect(ossMock.put).not.toHaveBeenCalled()
})

test('rejects two manifest URLs for one HTML entry before uploading', async () => {
  const { outDir } = createUploadFixture({ 'index.html': '<html><head></head></html>' })
  await expect(deployOss({
    ...deploymentOptions, outDir,
    manifest: [{ html: 'index.html' }, { fileName: 'screen.json', html: 'index.html' }],
  })).rejects.toThrow('Multiple manifests target the same HTML file: index.html')
  expect(ossMock.put).not.toHaveBeenCalled()
})

test('keeps OSS outDir root when autoDelete removes uploaded files', async () => {
  const outDir = createUploadFixture().outDir
  const nestedDir = join(outDir, 'nested')
  const rootFile = join(outDir, 'a.js')
  const nestedFile = join(nestedDir, 'b.js')
  mkdirSync(nestedDir)
  writeFileSync(rootFile, 'a')
  writeFileSync(nestedFile, 'b')

  ossMock.put.mockResolvedValue({ res: { status: 200 } })

  await deployOss({
    ...deploymentOptions,
    outDir,
    autoDelete: true,
    retryTimes: 1,
    fancy: false,
  })

  expect(existsSync(rootFile)).toBe(false)
  expect(existsSync(nestedFile)).toBe(false)
  expect(existsSync(nestedDir)).toBe(false)
  expect(existsSync(outDir)).toBe(true)
})

test('keeps local empty directories when OSS autoDelete is disabled', async () => {
  const outDir = createUploadFixture().outDir
  const emptyDir = join(outDir, 'empty')
  mkdirSync(emptyDir)
  writeFileSync(join(outDir, 'a.js'), 'a')

  ossMock.put.mockResolvedValue({ res: { status: 200 } })

  await deployOss({
    ...deploymentOptions,
    outDir,
    autoDelete: false,
    retryTimes: 1,
    fancy: false,
  })

  expect(existsSync(emptyDir)).toBe(true)
})

test.each([0, 1, 3] as const)('prints successfully uploaded OSS files with color level %i', async (colorLevel) => {
  const outDir = createUploadFixture().outDir
  writeFileSync(join(outDir, 'a.js'), 'a')
  writeFileSync(join(outDir, 'b.css'), 'b')
  const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {})

  ossMock.put.mockResolvedValue({ res: { status: 200 } })

  const previousColorLevel = chalk.level
  try {
    chalk.level = colorLevel
    await deployOss({
      ...deploymentOptions,
      outDir,
      showUploadedFiles: true,
      retryTimes: 1,
      fancy: false,
    })

    const calls = consoleLog.mock.calls.map((call) => stripVTControlCharacters(call.join(' ')))
    const output = calls.join('\n')
    expect(output).toContain('上传成功文件')
    expect(output).toContain('• a.js · 1 B -> assets/a.js')
    expect(output).toContain('• b.css · 1 B -> assets/b.css')

    const lastUploadedFileIndex = Math.max(
      calls.findIndex((line) => line.includes('• a.js · 1 B -> assets/a.js')),
      calls.findIndex((line) => line.includes('• b.css · 1 B -> assets/b.css')),
    )
    expect(calls[lastUploadedFileIndex + 1]).toBe('')
  } finally {
    chalk.level = previousColorLevel
  }
})

test('returns uploaded OSS results when manifest upload fails without throwing', async () => {
  const outDir = createUploadFixture().outDir
  writeFileSync(join(outDir, 'a.js'), 'a')

  ossMock.put.mockImplementation(async (name: string) => ({
    res: { status: name.endsWith('oss-manifest.json') ? 500 : 200 },
  }))

  const result = await deployOss({
    ...deploymentOptions,
    outDir,
    manifest: true,
    retryTimes: 1,
    failOnError: false,
    fancy: false,
  })

  expect(result.success).toBe(false)
  expect(result.results).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ relativeFilePath: 'a.js', success: true }),
      expect.objectContaining({ relativeFilePath: 'oss-manifest.json', success: false }),
    ]),
  )
  expect(result.uploadedBytes).toBe(1)
})

test('includes a successful OSS manifest in results and upload statistics', async () => {
  const outDir = createUploadFixture().outDir
  writeFileSync(join(outDir, 'a.js'), 'a')

  ossMock.put.mockResolvedValue({ res: { status: 200 } })

  const result = await deployOss({
    ...deploymentOptions,
    outDir,
    manifest: { fileName: 'metadata/oss-manifest.json' },
    retryTimes: 1,
    fancy: false,
  })

  const manifestSize = Buffer.byteLength(readFileSync(join(outDir, 'metadata/oss-manifest.json')))
  expect(result.success).toBe(true)
  expect(result.results).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ relativeFilePath: 'a.js', success: true }),
      expect.objectContaining({ relativeFilePath: 'metadata/oss-manifest.json', success: true }),
    ]),
  )
  expect(result.results).toHaveLength(2)
  expect(result.uploadedBytes).toBe(1 + manifestSize)
})

const baseSuffixes = ['', '?channel=preview&next=https://example.com/a//b/#release/']
test.each(baseSuffixes)('encodes each OSS manifest URL path segment, with base suffix %j', async (suffix) => {
  const outDir = createUploadFixture().outDir
  const hashFile = process.platform === 'win32' ? 'a#b.js' : 'a#b?.js'
  writeFileSync(join(outDir, hashFile), 'a')
  writeFileSync(join(outDir, 'a%20b.js'), 'b')

  ossMock.put.mockResolvedValue({ res: { status: 200 } })

  const result = await deployOss({
    ...deploymentOptions,
    outDir,
    configBase: `https://cdn.example.com/assets/${suffix}`,
    manifest: true,
    retryTimes: 1,
    fancy: false,
  })
  expect(result.manifestUrl).toBe(`https://cdn.example.com/assets/oss-manifest.json${suffix}`)

  const manifest = JSON.parse(readFileSync(join(outDir, 'oss-manifest.json'), 'utf8')) as {
    files: Array<{ file: string; url: string }>
  }
  expect(manifest.files).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ file: hashFile, url: `https://cdn.example.com/assets/${encodeURIComponent(hashFile)}${suffix}` }),
      expect.objectContaining({ file: 'a%20b.js', url: `https://cdn.example.com/assets/a%2520b.js${suffix}` }),
    ]),
  )
})

test.each(['../outside.json', 'nested/../../outside.json', '/tmp/outside.json', 'C:\\outside.json', './manifest.json', ''])(
  'rejects unsafe OSS manifest file name %j',
  async (fileName) => {
    const outDir = createUploadFixture().outDir
    writeFileSync(join(outDir, 'a.js'), 'a')

    await expect(deployOss({
      ...deploymentOptions, outDir, manifest: { fileName },
    })).rejects.toThrow('manifest.fileName')
    expect(ossMock.put).not.toHaveBeenCalled()
  },
)

test('rejects a missing OSS outDir by default and returns failure when failOnError is disabled', async () => {
  const parentDir = createUploadFixture().outDir
  const outDir = uploadPathFor(parentDir, 'missing')
  const option = {
    ...deploymentOptions,
    outDir,
    retryTimes: 1,
    fancy: false,
  } as const
  vi.spyOn(console, 'log').mockImplementation(() => {})

  await expect(deployOss(option)).rejects.toThrow('OSS outDir does not exist or cannot be read')
  const result = await deployOss({ ...option, failOnError: false })
  expect(result).toEqual(expect.objectContaining({ success: false, results: [], outDir }))
  expect(ossMock.put).not.toHaveBeenCalled()
})

test('rejects an empty OSS outDir', async () => {
  const outDir = createUploadFixture().outDir
  vi.spyOn(console, 'log').mockImplementation(() => {})

  await expect(
    deployOss({
      ...deploymentOptions,
      outDir,
      retryTimes: 1,
      fancy: false,
    }),
  ).rejects.toThrow('OSS outDir contains no files to upload')
})

test.each([
  './index.html',
  ['./index.html?123'],
])('writes OSS manifest run entry %j', async (run) => {
  const outDir = createUploadFixture().outDir
  writeFileSync(join(outDir, 'a.js'), 'a')

  ossMock.put.mockResolvedValue({ res: { status: 200 } })

  await deployOss({
    ...deploymentOptions,
    outDir,
    manifest: { run },
    retryTimes: 1,
    fancy: false,
  })

  const manifest = JSON.parse(readFileSync(join(outDir, 'oss-manifest.json'), 'utf8')) as { run?: unknown }
  expect(manifest.run).toEqual(run)
})


test('uses multipart upload at the threshold and preserves upload headers', async () => {
  const outDir = createUploadFixture().outDir
  writeFileSync(join(outDir, 'small.js'), 'a')
  writeFileSync(join(outDir, 'large.js'), 'abcd')
  ossMock.put.mockResolvedValue({ res: { status: 200 } })
  ossMock.multipartUpload.mockResolvedValue({ res: { status: 200 } })
  const result = await deployOss({ ...deploymentOptions, outDir, multipartThreshold: 4, concurrency: 8, overwrite: false, noCache: true })
  expect(result).toMatchObject({ success: true, uploadedBytes: 5, retryCount: 0 })
  expect(ossMock.put).toHaveBeenCalledExactlyOnceWith('assets/small.js', uploadPathFor(outDir, 'small.js'), expect.objectContaining({
    headers: expect.objectContaining({ 'Cache-Control': 'no-cache', 'x-oss-forbid-overwrite': 'true' }),
  }))
  expect(ossMock.multipartUpload).toHaveBeenCalledExactlyOnceWith('assets/large.js', uploadPathFor(outDir, 'large.js'), expect.objectContaining({ parallel: 4 }))
})

test('retries a failed upload and counts the successful bytes only once', async () => {
  const outDir = createUploadFixture().outDir
  writeFileSync(join(outDir, 'a.js'), 'abc')
  ossMock.put.mockRejectedValueOnce(new Error('connection reset')).mockResolvedValue({ res: { status: 200 } })
  // Keep filesystem I/O real; accelerate only the upload backoff.
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void) => {
    queueMicrotask(callback)
    return {} as ReturnType<typeof setTimeout>
  }) as typeof setTimeout)
  const result = await deployOss({ ...deploymentOptions, outDir, retryTimes: 2 })
  expect(ossMock.put).toHaveBeenCalledTimes(2)
  expect(result).toMatchObject({ success: true, retryCount: 1, uploadedBytes: 3 })
  expect(result.results[0]).toMatchObject({ success: true, retries: 1 })
})

test('keeps failed files locally while deleting only successful uploads', async () => {
  const outDir = createUploadFixture().outDir
  writeFileSync(join(outDir, 'good.js'), 'a')
  writeFileSync(join(outDir, 'bad.js'), 'b')
  ossMock.put.mockImplementation(async (name: string) => ({ res: { status: name.endsWith('bad.js') ? 500 : 200 } }))
  const result = await deployOss({ ...deploymentOptions, outDir, autoDelete: true, failOnError: false })
  expect(result.success).toBe(false)
  expect(result.uploadedBytes).toBe(1)
  expect(existsSync(join(outDir, 'good.js'))).toBe(false)
  expect(readFileSync(join(outDir, 'bad.js'), 'utf8')).toBe('b')
})

test('uploads HTML by default and retains sources when manifest overrides autoDelete', async () => {
  const outDir = createUploadFixture().outDir
  writeFileSync(join(outDir, 'index.html'), 'html')
  writeFileSync(join(outDir, 'oss-manifest.json'), 'stale manifest')
  ossMock.put.mockResolvedValue({ res: { status: 200 } })
  await deployOss({ ...deploymentOptions, outDir, manifest: true, autoDelete: true })
  expect(ossMock.put.mock.calls.map(([name]) => name)).toEqual(['assets/index.html', 'assets/oss-manifest.json'])
  expect(readFileSync(join(outDir, 'index.html'), 'utf8')).toBe('html')
  const manifest = JSON.parse(readFileSync(join(outDir, 'oss-manifest.json'), 'utf8'))
  expect(manifest.files).toEqual([expect.objectContaining({ file: 'index.html', md5: 'fc35fdc70d5fc69d269883a822c7a53e' })])
  expect(ossMock.put.mock.calls[1]?.[2]).toMatchObject({ headers: { 'Cache-Control': 'no-cache, no-store, must-revalidate' } })
})

test.each([
  { skip: '**/index.html', kept: ['app.js', 'app.js.map', 'private/data.json'] },
  { skip: ['**/*.map', 'private/'], kept: ['app.js', 'index.html'] },
  { skip: [], kept: ['app.js', 'app.js.map', 'index.html', 'private/data.json'] },
])('applies explicit skip=$skip to OSS uploads and every manifest', async ({ skip, kept }) => {
  const { outDir } = createUploadFixture({
    'index.html': 'entry', 'app.js': 'code', 'app.js.map': 'map', 'private/data.json': '{}',
  })
  const manifests = ['one.json', 'two.json']
  await deployOss({ ...deploymentOptions, outDir, manifest: manifests.map((fileName) => ({ fileName })), skip })
  const keys = ossMock.put.mock.calls.map(([key]) => key)
  expect(keys.slice(0, -2).sort()).toEqual(kept.map((file) => `assets/${file}`))
  expect(keys.slice(-2)).toEqual(manifests.map((file) => `assets/${file}`))
  for (const name of manifests) {
    const { files } = JSON.parse(readFileSync(join(outDir, name), 'utf8'))
    expect(files.map(({ file }: { file: string }) => file).sort()).toEqual(kept)
  }
})

test('rejects an empty resource set when skip excludes everything in manifest mode', async () => {
  const { outDir } = createUploadFixture({ 'index.html': 'entry' })
  await expect(deployOss({ ...deploymentOptions, outDir, manifest: true, skip: '**/*' })).rejects.toThrow(/no files/)
  expect(ossMock.put).not.toHaveBeenCalled()
  expect(existsSync(join(outDir, 'oss-manifest.json'))).toBe(false)
})

test.each([
  { entry: { html: 'index.html' }, skip: '**/index.html' },
  { entry: { generateHtml: 'dp/index.html' }, skip: 'dp/' },
  { entry: { generateHtml: 'dp/index.html' }, skip: 'dp/*.html' },
])('rejects skipped manifest pages before writing or uploading ($skip)', async ({ entry, skip }) => {
  const html = '<html><head></head></html>'
  const { outDir } = createUploadFixture({ 'index.html': html, 'app.js': 'app' })
  await expect(deployOss({
    ...deploymentOptions, outDir, manifest: entry, alias: 'https://example.org', skip,
  })).rejects.toThrow(/skip.*index.html/)
  expect(ossMock.put).not.toHaveBeenCalled()
  expect(readFileSync(join(outDir, 'index.html'), 'utf8')).toBe(html)
  expect(existsSync(join(outDir, 'dp'))).toBe(false)
})

test('local Vite manifests respect skip and leave excluded files on disk', async () => {
  const { outDir: root } = createUploadFixture({
    'index.html': '<html><head></head></html>', 'public/source.map': 'map',
  })
  await build({ root, configFile: false, logLevel: 'silent', plugins: [
    vitePluginDeployOss({ ...deploymentOptions, open: false, manifest: true, skip: '**/*.map' }),
  ] })
  const dist = join(root, 'dist')
  expect(JSON.parse(readFileSync(join(dist, 'oss-manifest.json'), 'utf8')).files)
    .toEqual([expect.objectContaining({ file: 'index.html' })])
  expect(readFileSync(join(dist, 'source.map'), 'utf8')).toBe('map')
  expect(ossMock.put).not.toHaveBeenCalled()
})

test.for(['file', 'parent'] as const)('rejects manifest symlink escape through %s without overwriting external content', async (kind, { skip }) => {
  const { outDir } = createUploadFixture({ 'a.js': 'a' })
  const { outDir: externalDir } = createUploadFixture({ 'manifest.json': 'external original' })
  const fileName = kind === 'file' ? 'manifest.json' : '.metadata/manifest.json'
  try {
    symlinkSync(
      kind === 'file' ? join(externalDir, 'manifest.json') : externalDir,
      join(outDir, kind === 'file' ? fileName : '.metadata'),
      kind === 'file' ? 'file' : 'junction',
    )
  } catch (error) {
    if (process.platform === 'win32' && kind === 'file' && (error as NodeJS.ErrnoException).code === 'EPERM') {
      skip(true, 'Windows requires symlink permission for file links')
      return
    }
    throw error
  }
  ossMock.put.mockResolvedValue({ res: { status: 200 } })
  await expect(deployOss({ ...deploymentOptions, outDir, manifest: { fileName } })).rejects.toThrow(/symbolic link|inside outDir/)
  expect(readFileSync(join(externalDir, 'manifest.json'), 'utf8')).toBe('external original')
  expect(ossMock.put.mock.calls.some(([name]) => name === `assets/${fileName}`)).toBe(false)
})

test('uploads filenames with surrounding whitespace without changing their identity', async () => {
  const { outDir } = createUploadFixture({ ' only.js ': 'abc' })
  ossMock.put.mockResolvedValue({ res: { status: 200 } })
  const result = await deployOss({ ...deploymentOptions, outDir, manifest: true })
  expect(result.success).toBe(true)
  expect(ossMock.put).toHaveBeenCalledWith('assets/ only.js ', uploadPathFor(outDir, ' only.js '), expect.any(Object))
  const manifest = JSON.parse(readFileSync(join(outDir, 'oss-manifest.json'), 'utf8'))
  expect(manifest.files).toEqual([{ file: ' only.js ', key: 'assets/ only.js ', url: 'assets/ only.js ', md5: '900150983cd24fb0d6963f7d28e17f72' }])
})

test.each([true, false])('does not publish HTML or manifest after asset failure with failOnError=%s', async (failOnError) => {
  const { outDir } = createUploadFixture({ 'index.html': 'old entry', 'broken.js': 'broken' })
  ossMock.put.mockRejectedValue(new Error('asset rejected'))
  const deployment = deployOss({ ...deploymentOptions, outDir, manifest: true, failOnError })
  if (failOnError) await expect(deployment).rejects.toThrow('Failed to upload')
  else expect((await deployment).success).toBe(false)
  expect(ossMock.put.mock.calls.map(([name]) => name)).toEqual(['assets/broken.js'])
  expect(readFileSync(join(outDir, 'index.html'), 'utf8')).toBe('old entry')
  expect(existsSync(join(outDir, 'oss-manifest.json'))).toBe(false)
})

test('finishes all assets before publishing HTML and publishes manifest last', async () => {
  const { outDir } = createUploadFixture({ 'index.html': 'html', 'a.js': 'a', 'b.js': 'b' })
  const assetsStarted = deferred()
  const releaseAssets = deferred()
  let started = 0
  ossMock.put.mockImplementation(async (name: string) => {
    if (name.endsWith('.js')) {
      if (++started === 2) assetsStarted.resolve()
      await releaseAssets.promise
    }
    return { res: { status: 200 } }
  })
  const deployment = deployOss({ ...deploymentOptions, outDir, manifest: true, concurrency: 2 })
  await assetsStarted.promise
  try {
    expect(ossMock.put.mock.calls.map(([name]) => name).sort()).toEqual(['assets/a.js', 'assets/b.js'])
  } finally { releaseAssets.resolve() }
  expect((await deployment).success).toBe(true)
  expect(ossMock.put.mock.calls.slice(2).map(([name]) => name)).toEqual(['assets/index.html', 'assets/oss-manifest.json'])
})

test('reuses the last multipart checkpoint on retry', async () => {
  const { outDir } = createUploadFixture({ 'large.bin': 'abcdefgh' })
  const checkpoint = { file: join(outDir, 'large.bin'), name: 'assets/large.bin', fileSize: 8, partSize: 4, uploadId: 'upload-1', doneParts: [{ number: 1, etag: 'part-1' }] } as OSS.Checkpoint
  ossMock.multipartUpload.mockImplementationOnce(async (_name: string, _file: string, options: OSS.MultipartUploadOptions) => {
    await options.progress?.(0.5, checkpoint, {} as never)
    throw new Error('connection reset')
  }).mockResolvedValue({ res: { status: 200 } })
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void) => {
    queueMicrotask(callback)
    return {} as ReturnType<typeof setTimeout>
  }) as typeof setTimeout)
  const result = await deployOss({ ...deploymentOptions, outDir, multipartThreshold: 4, retryTimes: 2 })
  expect(result).toMatchObject({ success: true, retryCount: 1, uploadedBytes: 8 })
  expect(ossMock.multipartUpload).toHaveBeenCalledTimes(2)
  expect(ossMock.multipartUpload.mock.calls[1]?.[2]?.checkpoint).toBe(checkpoint)
})

test('enforces OSS file concurrency without serializing independent files', async () => {
  const { outDir } = createUploadFixture({ 'a.js': 'a', 'b.js': 'b', 'c.js': 'c', 'd.js': 'd' })
  const fullWindow = deferred()
  const release = deferred()
  let active = 0
  let peak = 0
  ossMock.put.mockImplementation(async () => {
    peak = Math.max(peak, ++active)
    if (active === 2) fullWindow.resolve()
    await release.promise
    active--
    return { res: { status: 200 } }
  })
  const deployment = deployOss({ ...deploymentOptions, outDir, concurrency: 2 })
  await fullWindow.promise
  try { expect(ossMock.put).toHaveBeenCalledTimes(2) } finally { release.resolve() }
  const result = await deployment
  expect(peak).toBe(2)
  expect(result).toMatchObject({ success: true, uploadedBytes: 4, retryCount: 0 })
  expect(result.results.map((file) => file.name).sort()).toEqual(['assets/a.js', 'assets/b.js', 'assets/c.js', 'assets/d.js'])
})

test('configures multipart part size and parallelism independently of file concurrency', async () => {
  const { outDir } = createUploadFixture({ 'large.bin': 'abcdefgh' })
  const result = await deployOss({ ...deploymentOptions, outDir, multipartThreshold: 4, concurrency: 8, partSize: 4 * 1024 * 1024, multipartConcurrency: 2 })
  expect(result).toMatchObject({ success: true, uploadedBytes: 8 })
  expect(ossMock.multipartUpload).toHaveBeenCalledExactlyOnceWith('assets/large.bin', uploadPathFor(outDir, 'large.bin'), expect.objectContaining({ partSize: 4 * 1024 * 1024, parallel: 2 }))
})

test.each([{ partSize: 102399 }, { partSize: 102400.5 }, { multipartConcurrency: 0 }, { multipartConcurrency: 1.5 }])(
  'rejects invalid multipart options %j before uploading', async (options) => {
    const { outDir } = createUploadFixture({ 'a.js': 'a' })
    await expect(deployOss({ ...deploymentOptions, outDir, ...options })).rejects.toThrow(/partSize|multipartConcurrency/)
    expect(ossMock.put).not.toHaveBeenCalled()
    expect(ossMock.multipartUpload).not.toHaveBeenCalled()
  },
)

test('discards a checkpoint whose upload ID no longer exists', async () => {
  const { outDir } = createUploadFixture({ 'large.bin': 'abcdefgh' })
  const checkpoint: OSS.Checkpoint = { file: join(outDir, 'large.bin'), name: 'assets/large.bin', fileSize: 8, partSize: 4, uploadId: 'expired-upload', doneParts: [] }
  ossMock.multipartUpload.mockImplementationOnce(async (_name: string, _file: string, options: OSS.MultipartUploadOptions) => {
    await options.progress?.(0, checkpoint, {} as never)
    throw Object.assign(new Error('upload ID no longer exists'), { name: 'abort', code: 'NoSuchUpload' })
  }).mockResolvedValue({ res: { status: 200 } })
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void) => {
    queueMicrotask(callback)
    return {} as ReturnType<typeof setTimeout>
  }) as typeof setTimeout)
  const result = await deployOss({ ...deploymentOptions, outDir, multipartThreshold: 4, retryTimes: 2 })
  expect(result.success).toBe(true)
  expect(ossMock.multipartUpload).toHaveBeenCalledTimes(2)
  expect(ossMock.multipartUpload.mock.calls[1]?.[2]?.checkpoint).toBeUndefined()
})

test('OSS results conserve bytes and manifest publishes only after all assets succeed', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  await fc.assert(fc.asyncProperty(
    fc.array(fc.record({ size: fc.integer({ min: 0, max: 64 }), success: fc.boolean() }), { minLength: 1, maxLength: 6 }),
    fc.boolean(),
    fc.boolean(),
    async (assets, manifestSucceeds, failOnError) => {
      vi.mocked(console.log).mockClear()
      ossMock.put.mockClear()
      const assetFiles = assets.map((asset, index) => ({ ...asset, file: `a${index}.js` }))
      const { outDir } = createUploadFixture(Object.fromEntries(assetFiles.map(({ file, size }) => [file, Buffer.alloc(size)])))
      const manifestFile = 'data/oss-manifest.json'
      const configBase = 'https://cdn.example.com/events/2026/releases/production/assets/'
      const allAssetsSucceeded = assets.every(({ success }) => success)
      ossMock.put.mockImplementation(async (key: string) => {
        const asset = assetFiles.find(({ file }) => key === `assets/${file}`)
        return { res: { status: (asset?.success ?? manifestSucceeds) ? 200 : 500 } }
      })

      const deployment = deployOss({
        ...deploymentOptions, outDir, failOnError, configBase, manifest: { fileName: manifestFile }, autoDelete: true,
      })
      if (failOnError && !(allAssetsSucceeded && manifestSucceeds)) {
        await expect(deployment).rejects.toThrow(/Failed to upload|Upload failed with status/)
      } else {
        const result = await deployment
        const manifestBytes = allAssetsSucceeded && manifestSucceeds ? readFileSync(join(outDir, manifestFile)).length : 0
        expect(result).toMatchObject({
          success: allAssetsSucceeded && manifestSucceeds,
          uploadedBytes: assetFiles.filter(({ success }) => success).reduce((sum, { size }) => sum + size, manifestBytes),
          retryCount: 0,
        })
        expect(result.results.map(({ relativeFilePath, success }) => [relativeFilePath, success]).sort())
          .toEqual([
            ...assetFiles.map(({ file, success }) => [file, success]),
            ...(allAssetsSucceeded ? [[manifestFile, manifestSucceeds]] : []),
          ].sort())
      }
      const keys = ossMock.put.mock.calls.map(([key]) => key)
      expect(keys.slice(0, assets.length).sort()).toEqual(assetFiles.map(({ file }) => `assets/${file}`).sort())
      expect(keys.slice(assets.length)).toEqual(allAssetsSucceeded ? [`assets/${manifestFile}`] : [])
      expect(existsSync(join(outDir, manifestFile))).toBe(allAssetsSucceeded)
      for (const { file } of assetFiles) expect(existsSync(join(outDir, file))).toBe(true)
      const output = stripVTControlCharacters(vi.mocked(console.log).mock.calls.flat().join('\n'))
      if (allAssetsSucceeded && manifestSucceeds) {
        expect(output).toContain(`${configBase}${manifestFile}`)
      }
      if (!allAssetsSucceeded) {
        const failed = assets.filter(({ success }) => !success).length
        expect(output).toContain(`成功 ${assets.length - failed}/${assets.length}，失败 ${failed}`)
        expect(output).not.toContain('所有文件上传完成')
      }
    },
  ), { numRuns: 40 })
})

test('OSS cleanup obeys the switch and leaves the root and skipped files intact', async () => {
  await fc.assert(fc.asyncProperty(
    fc.boolean(),
    fc.array(fc.constantFrom('Thumbs.db', '.DS_Store'), { minLength: 1, maxLength: 5 }),
    async (autoDelete, metadataNames) => {
      const files: Record<string, string> = {}
      metadataNames.forEach((name, i) => {
        files[`remove-${i}/asset.js`] = 'upload me'
        files[`remove-${i}/${name}`] = 'metadata'
        files[`keep-${i}/export-${name}`] = 'user file'
      })
      const { outDir } = createUploadFixture(files)
      expect((await deployOss({
        ...deploymentOptions, outDir, autoDelete, skip: ['**/Thumbs.db', '**/export-*'],
      })).success).toBe(true)
      expect(existsSync(outDir)).toBe(true)
      for (const [i, name] of metadataNames.entries()) {
        expect(existsSync(join(outDir, `remove-${i}`))).toBe(!autoDelete)
        expect(readFileSync(join(outDir, `keep-${i}/export-${name}`), 'utf8')).toBe('user file')
      }
    },
  ), { numRuns: 30 })
})

test.each([{ outDir: '' }, { outDir: '   ' }, { accessKeyId: '   ' }, { uploadDir: '   ' }])(
  'rejects blank OSS option %j before scanning or uploading',
  async (override) => {
    await expect(deployOss({ ...deploymentOptions, outDir: 'dist', ...override })).rejects.toThrow('配置错误')
    expect(ossMock.put).not.toHaveBeenCalled()
  },
)

test('autoDelete preserves files reached through a linked directory outside outDir', async () => {
  const { outDir } = createUploadFixture({ 'asset.js': 'asset' })
  const { outDir: external } = createUploadFixture({ 'shared.js': 'shared' })
  symlinkSync(external, join(outDir, 'linked'), 'junction')
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const result = await deployOss({ ...deploymentOptions, outDir, autoDelete: true })
  expect(result.success).toBe(true)
  expect(existsSync(join(outDir, 'asset.js'))).toBe(false)
  expect(readFileSync(join(external, 'shared.js'), 'utf8')).toBe('shared')
})

test.each(['fileName', 'html'] as const)('never modifies a hard-linked manifest %s', async (field) => {
  const { outDir } = createUploadFixture({ 'app.js': 'app' })
  const original = '<html><head></head></html>'
  const { outDir: external } = createUploadFixture({ 'original': original })
  const name = field === 'html' ? 'index.html' : 'data.json'
  linkSync(join(external, 'original'), join(outDir, name))
  await expect(deployOss({
    ...deploymentOptions, outDir, alias: 'https://example.org', manifest: { [field]: name },
  })).rejects.toThrow(/hard link/)
  expect(readFileSync(join(external, 'original'), 'utf8')).toBe(original)
  expect(ossMock.put).not.toHaveBeenCalled()
})

test('rejects a directory used as a manifest before uploading resources', async () => {
  const { outDir } = createUploadFixture({ 'data/app.js': 'app' })
  await expect(deployOss({ ...deploymentOptions, outDir, manifest: { fileName: 'data' } })).rejects.toThrow(/manifest.fileName/)
  expect(ossMock.put).not.toHaveBeenCalled()
})

test.skipIf(process.platform === 'win32')('rejects ambiguous backslashes in local file names before upload', async () => {
  const { outDir } = createUploadFixture({ 'a/b.js': 'real', 'a\\b.js': 'other' })
  await expect(deployOss({ ...deploymentOptions, outDir, autoDelete: true })).rejects.toThrow(/backslash/)
  expect(ossMock.put).not.toHaveBeenCalled()
  expect(readFileSync(join(outDir, 'a/b.js'), 'utf8')).toBe('real')
})

test('preserves a failed Thumbs.db upload during metadata cleanup', async () => {
  const { outDir } = createUploadFixture({ 'sub/Thumbs.db': 'failed' })
  ossMock.put.mockRejectedValue(new Error('failed'))
  await deployOss({ ...deploymentOptions, outDir, failOnError: false, autoDelete: true })
  expect(readFileSync(join(outDir, 'sub/Thumbs.db'), 'utf8')).toBe('failed')
})

test('rejects file and parent path conflicts before writing or uploading either manifest', async () => {
  const { outDir } = createUploadFixture({ 'app.js': 'app' })
  await expect(deployOss({
    ...deploymentOptions, outDir, manifest: [{ fileName: 'meta' }, { fileName: 'meta/app.json' }],
  })).rejects.toThrow(/collide/)
  expect(existsSync(join(outDir, 'meta'))).toBe(false)
  expect(ossMock.put).not.toHaveBeenCalled()
})

test('validates all mapped pages before modifying the first one', async () => {
  const original = '<html><head></head></html>'
  const { outDir } = createUploadFixture({ 'index.html': original, 'other.html': '<html></html>' })
  await expect(deployOss({
    ...deploymentOptions, outDir, alias: 'https://example.org',
    manifest: [
      { html: 'index.html' },
      { fileName: 'generated.json', generateHtml: 'nested/index.html' },
      { fileName: 'other.json', html: 'other.html' },
    ],
  })).rejects.toThrow(/missing a <head>/)
  expect(readFileSync(join(outDir, 'index.html'), 'utf8')).toBe(original)
  expect(existsSync(join(outDir, 'nested'))).toBe(false)
  expect(ossMock.put).not.toHaveBeenCalled()
})

function simulateOssObjects() {
  const objects = new Map<string, Record<string, string>>()
  ossMock.head.mockImplementation(async (key: string) => {
    if (!objects.has(key)) throw { status: 404 }
    return { res: { headers: objects.get(key) } }
  })
  const upload = async (key: string, file: string, { headers }: { headers: Record<string, string> }) => {
    objects.set(key, { ...headers, 'cache-control': headers['Cache-Control'], 'content-length': String(readFileSync(file).length) })
    return { res: { status: 200 } }
  }
  ossMock.put.mockImplementation(upload)
  ossMock.multipartUpload.mockImplementation(upload)
  return objects
}

test('default OSS deployment skips unchanged parts, checks content and cache headers, and supports forced uploads', async () => {
  const { outDir } = createUploadFixture({ 'a.js': 'one', 'big.bin': 'longer' })
  const options = { ...deploymentOptions, outDir, multipartThreshold: 5 }
  const remote = simulateOssObjects()
  await deployOss(options)
  ossMock.put.mockClear()
  ossMock.multipartUpload.mockClear()
  const repeat = await deployOss({ ...options, autoDelete: true })
  expect(repeat.uploadedBytes).toBe(0)
  expect(repeat.results.every((file) => file.success && file.skipped)).toBe(true)
  expect(ossMock.put).not.toHaveBeenCalled()
  expect(ossMock.multipartUpload).not.toHaveBeenCalled()
  writeFileSync(join(outDir, 'a.js'), 'two')
  expect((await deployOss(options)).uploadedBytes).toBe(3)
  expect(ossMock.put.mock.calls.map(([key]) => key)).toEqual(['assets/a.js'])
  remote.delete('assets/big.bin')
  expect((await deployOss(options)).uploadedBytes).toBe(6)
  expect((await deployOss({ ...options, noCache: true })).uploadedBytes).toBe(9)
  ossMock.head.mockClear()
  expect((await deployOss({ ...options, incremental: false })).uploadedBytes).toBe(9)
  expect(ossMock.head).not.toHaveBeenCalled()
})

test('keeps complete local and remote multi-entry manifests stable until content or configuration changes', async () => {
  const { outDir } = createUploadFixture({ 'a.js': 'one', 'b.js': 'two' })
  const manifest = [{ fileName: 'a.json', run: './a.js' }, { fileName: 'b.json', run: './b.js' }]
  const options = { ...deploymentOptions, outDir, manifest }
  const remote = simulateOssObjects()
  const read = (file: string) => JSON.parse(readFileSync(join(outDir, file), 'utf8'))
  await deployOss(options)
  const initial = read('a.json')
  writeFileSync(join(outDir, 'a.json'), 'stale')
  ossMock.put.mockClear()
  const repeat = await deployOss(options)
  expect(repeat.manifestUrls).toHaveLength(2)
  expect(repeat.uploadedBytes).toBe(0)
  expect(ossMock.put).not.toHaveBeenCalled()
  expect(read('a.json')).toEqual(initial)
  writeFileSync(join(outDir, 'a.js'), 'new')
  await deployOss(options)
  expect(ossMock.put.mock.calls.map(([key]) => key)).toEqual(['assets/a.js', 'assets/a.json', 'assets/b.json'])
  expect(read('a.json').files).toHaveLength(2)
  expect(read('b.json').version).toEqual(read('a.json').version)
  for (const change of [() => { manifest[1].run = './other' }, () => { remote.delete('assets/b.json') }]) {
    change()
    ossMock.put.mockClear()
    await deployOss(options)
    expect(ossMock.put.mock.calls.map(([key]) => key)).toEqual(['assets/a.json', 'assets/b.json'])
    expect(read('b.json').version).toEqual(read('a.json').version)
  }
})

test('OSS without metadata access falls back to uploading and preserves overwrite protection', async () => {
  const { outDir } = createUploadFixture({ 'a.js': 'one' })
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  ossMock.head.mockRejectedValue({ status: 403 })
  const result = await deployOss({ ...deploymentOptions, outDir, overwrite: false })
  expect(result.uploadedBytes).toBe(3)
  expect(ossMock.put.mock.calls[0][2].headers['x-oss-forbid-overwrite']).toBe('true')
  expect(warn).toHaveBeenCalledOnce()
})

test('a failed HEAD only reuploads that object and does not disable later checks', async () => {
  const { outDir } = createUploadFixture(Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`${i}.js`, 'a'])))
  const options = { ...deploymentOptions, outDir, concurrency: 1 }
  simulateOssObjects()
  await deployOss(options)
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  ossMock.put.mockClear()
  ossMock.head.mockClear()
  ossMock.head.mockRejectedValueOnce({ status: 403 }).mockRejectedValueOnce(new Error('connection reset'))
  const result = await deployOss(options)
  expect(ossMock.head).toHaveBeenCalledTimes(40)
  expect(result.uploadedBytes).toBe(2)
  expect(ossMock.put.mock.calls.map(([key]) => key).sort()).toEqual(ossMock.head.mock.calls.slice(0, 2).map(([key]) => key).sort())
  expect(warn).toHaveBeenCalledOnce()
})

test('OSS runs up to 16 metadata queries independently of the transfer limit', async () => {
  const { outDir } = createUploadFixture(Object.fromEntries(Array.from({ length: 35 }, (_, i) => [`${i}.js`, 'a'])))
  let reads = 0, writes = 0, peakReads = 0, peakWrites = 0
  ossMock.head.mockImplementation(async () => {
    peakReads = Math.max(peakReads, ++reads)
    await new Promise<void>((resolve) => setImmediate(resolve))
    reads--
    throw { status: 404 }
  })
  ossMock.put.mockImplementation(async () => {
    peakWrites = Math.max(peakWrites, ++writes)
    await new Promise<void>((resolve) => setImmediate(resolve))
    writes--
    return { res: { status: 200 } }
  })
  await deployOss({ ...deploymentOptions, outDir, concurrency: 2 })
  expect(peakReads).toBe(16)
  expect(peakWrites).toBe(2)
})

test('transient metadata failures retry within retryTimes and skip confirmed unchanged objects', async () => {
  const { outDir } = createUploadFixture({ 'a.js': 'one', 'b.js': 'two' })
  const options = { ...deploymentOptions, outDir, retryTimes: 2 }
  simulateOssObjects()
  await deployOss(options)
  ossMock.put.mockClear()
  ossMock.head.mockClear()
  ossMock.head.mockRejectedValueOnce({ status: 503 }).mockRejectedValueOnce({ name: 'ResponseTimeoutError' })
  const result = await deployOss(options)
  expect(result.uploadedBytes).toBe(0)
  expect(ossMock.head).toHaveBeenCalledTimes(4)
  expect(ossMock.put).not.toHaveBeenCalled()
})
