import fc from 'fast-check'
import { resolve } from 'node:path'
import type { Plugin } from 'vite'
import { expect, test, vi } from 'vitest'
import { deployOss } from './deploy'
import vitePluginDeployOss from './index'

vi.mock('./deploy', () => ({ deployOss: vi.fn() }))

test('injects an absolute OSS manifest URL into built HTML from configBase', () => {
  const plugin = vitePluginDeployOss({
    open: true,
    accessKeyId: 'id',
    accessKeySecret: 'secret',
    bucket: 'bucket',
    region: 'oss-cn-hangzhou',
    uploadDir: 'assets',
    configBase: 'https://cdn.example.com/project/',
    manifest: { fileName: 'metadata/oss manifest.json' },
  }) as Plugin
  const config = { base: '/' }

  if (typeof plugin.config === 'function') {
    plugin.config.call({} as never, config, { command: 'build', mode: 'production' })
  }
  const transform = typeof plugin.transformIndexHtml === 'object' ? plugin.transformIndexHtml.handler : null
  const result = transform?.call(
    {} as never,
    '<!doctype html>\n<html>\n  <head>\n    <title>App</title>\n  </head>\n</html>',
    { path: '/index.html', filename: 'index.html' } as never,
  )

  expect(result).toBe(
    '<!doctype html>\n<html>\n  <head>\n    <meta name="vite-plugin-upload-manifest" content="https://cdn.example.com/project/metadata/oss%20manifest.json">\n\n    <title>App</title>\n  </head>\n</html>',
  )
})

test('injects an absolute OSS manifest URL from alias and uploadDir', () => {
  const plugin = vitePluginDeployOss({
    open: true,
    accessKeyId: 'id',
    accessKeySecret: 'secret',
    bucket: 'bucket',
    region: 'oss-cn-hangzhou',
    uploadDir: 'project/assets',
    alias: 'https://oss.example.com/',
    manifest: true,
  }) as Plugin
  const config = { base: '/' }

  if (typeof plugin.config === 'function') {
    plugin.config.call({} as never, config, { command: 'build', mode: 'production' })
  }
  const transform = typeof plugin.transformIndexHtml === 'object' ? plugin.transformIndexHtml.handler : null
  const result = transform?.call(
    {} as never,
    '<html>\r\n\t<head class="app">\r\n\t</head>\r\n</html>',
    { path: '/nested/index.html', filename: 'index.html' } as never,
  )

  expect(result).toContain(
    '<head class="app">\r\n\t\t<meta name="vite-plugin-upload-manifest" content="https://oss.example.com/project/assets/oss-manifest.json">\r\n\r\n\t</head>',
  )
})

test('rejects OSS manifest HTML injection without an absolute public URL', () => {
  expect(() =>
    vitePluginDeployOss({
      open: true,
      accessKeyId: 'id',
      accessKeySecret: 'secret',
      bucket: 'bucket',
      region: 'oss-cn-hangzhou',
      uploadDir: 'assets',
      manifest: true,
    }),
  ).toThrow('absolute http(s) configBase or alias URL')
})

const options = { accessKeyId: 'id', accessKeySecret: 'secret', bucket: 'bucket', region: 'oss-cn-hangzhou', uploadDir: 'assets', configBase: 'https://cdn.example.com/assets' }

function hook<T extends (...args: never[]) => unknown>(value: T | { handler: T } | undefined): T {
  if (!value) throw new Error('Missing plugin hook')
  return typeof value === 'function' ? value : value.handler
}

test('configBase appends the manifest to the path and preserves the query in the HTML', () => {
  fc.assert(fc.property(
    fc.array(fc.constantFrom('project', 'assets', 'event%20photos'), { maxLength: 3 }),
    fc.boolean(),
    fc.constantFrom('manifest.json', '发布 清单.json', 'release%20manifest.json'),
    fc.array(fc.tuple(
      fc.constantFrom('tag', 'next', 'token'),
      fc.constantFrom('preview', 'a%2Fb', 'https://example.com/a//b/', '$1', 'x+y'),
    ), { minLength: 1, maxLength: 4 }),
    fc.constantFrom('', '#preview/'),
    (directories, trailingSlash, fileName, params, fragment) => {
      const basePath = ['https://cdn.example.com', ...directories].join('/')
      const query = params.map(([key, value]) => `${key}=${value}`).join('&')
      for (const suffix of ['', `?${query}${fragment}`]) {
        const plugin = vitePluginDeployOss({
          ...options, open: true,
          configBase: `${basePath}${trailingSlash ? '/' : ''}${suffix}`,
          manifest: { fileName: `metadata/${fileName}` },
        })
        const config = { base: '/' }
        hook(plugin.config).call({} as never, config, { command: 'build', mode: 'production' })
        expect(config.base).toBe(`${basePath}/`)
        const html = hook(plugin.transformIndexHtml).call({} as never, '<html><head></head></html>', {} as never)
        const expected = `${basePath}/metadata/${encodeURIComponent(fileName)}${suffix}`
        expect(html).toContain(`content="${expected.replaceAll('&', '&amp;')}"`)
      }
    },
  ))
})

test('deploys the resolved output directory once at closeBundle', async () => {
  const plugin = vitePluginDeployOss({ ...options, open: true })
  hook(plugin.config).call({} as never, { base: '/' }, { command: 'build', mode: 'production' })
  hook(plugin.configResolved).call({} as never, { root: '/project', build: { outDir: 'output' } } as never)
  hook(plugin.writeBundle).call({} as never, {} as never, {})
  await hook(plugin.closeBundle).call({} as never)
  expect(deployOss).toHaveBeenCalledTimes(1)
  expect(deployOss).toHaveBeenCalledWith(expect.objectContaining({ outDir: resolve('/project', 'output').replaceAll('\\', '/'), open: true }))
})

test.each(['closed', 'build failed', 'config missing', 'resolved config missing'])(
  'does not deploy when %s', async (state) => {
    const plugin: Plugin = vitePluginDeployOss({ ...options, open: state !== 'closed' })
    if (state !== 'config missing') {
      hook(plugin.config).call({} as never, {}, { command: 'build', mode: 'production' })
    }
    if (state !== 'resolved config missing') {
      hook(plugin.configResolved).call({} as never, { root: '/project', build: { outDir: 'output' } } as never)
    }
    hook(plugin.writeBundle).call({} as never, {} as never, {})
    if (state === 'build failed') hook(plugin.buildEnd).call({} as never, new Error('build failed'))
    await hook(plugin.closeBundle).call({} as never)
    expect(deployOss).not.toHaveBeenCalled()
  },
)

test('keeps the plugin closed by default without changing config', async () => {
  const plugin = vitePluginDeployOss(options)
  const config = { base: '/' }
  expect(hook(plugin.config).call({} as never, config, { command: 'build', mode: 'production' })).toBeUndefined()
  expect(config.base).toBe('/')
  hook(plugin.configResolved).call({} as never, { root: '/project', build: { outDir: 'output' } } as never)
  hook(plugin.writeBundle).call({} as never, {} as never, {})
  await hook(plugin.closeBundle).call({} as never)
  expect(deployOss).not.toHaveBeenCalled()
})

test('recovers uploading and HTML injection after a failed build', async () => {
  const plugin = vitePluginDeployOss({ ...options, open: true, manifest: true })
  hook(plugin.config).call({} as never, {}, { command: 'build', mode: 'production' })
  hook(plugin.configResolved).call({} as never, { root: '/project', build: { outDir: 'dist' } } as never)
  hook(plugin.buildEnd).call({} as never, new Error('failed build'))
  await hook(plugin.closeBundle).call({} as never)
  expect(deployOss).not.toHaveBeenCalled()
  if (plugin.buildStart) hook(plugin.buildStart).call({} as never, {} as never)
  hook(plugin.buildEnd).call({} as never)
  hook(plugin.writeBundle).call({} as never, {} as never, {})
  const transform = typeof plugin.transformIndexHtml === 'object' ? plugin.transformIndexHtml.handler : null
  expect(transform?.call({} as never, '<html><head></head></html>', {} as never)).toContain(
    'content="https://cdn.example.com/assets/oss-manifest.json"',
  )
  await hook(plugin.closeBundle).call({} as never)
  expect(deployOss).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ outDir: resolve('/project', 'dist').replaceAll('\\', '/') }))
})

test('ignores HTML comments and custom head-like tags when injecting manifest meta', () => {
  const plugin = vitePluginDeployOss({ ...options, open: true, manifest: true })
  hook(plugin.config).call({} as never, { base: '/' }, { command: 'build', mode: 'production' })
  const transform = hook(plugin.transformIndexHtml)
  const html = '<!-- <head> --><head-custom></head-custom><head><title>Real</title></head>'
  const result = transform.call({} as never, html, {} as never) as string
  expect(result).toContain('<!-- <head> --><head-custom></head-custom><head>\n  <meta name="vite-plugin-upload-manifest"')
  expect(result.match(/vite-plugin-upload-manifest/g)).toHaveLength(1)
})

test('leaves meta markup inside scripts and quoted attribute values intact', () => {
  const plugin = vitePluginDeployOss({ ...options, open: true, manifest: true })
  hook(plugin.config).call({} as never, {}, { command: 'build', mode: 'production' })
  const script = `<script>const example = '<meta name="vite-plugin-upload-manifest">';</script>`
  const description = `<meta name="description" content='sample name="vite-plugin-upload-manifest"'>`
  const html = `<head>${script}${description}</head>`
  const result = hook(plugin.transformIndexHtml).call({} as never, html, {} as never)
  expect(result).toContain(script)
  expect(result).toContain(description)
  expect(result).toContain('content="https://cdn.example.com/assets/oss-manifest.json"')
})
