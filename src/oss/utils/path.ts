import { ensureTrailingSlash, normalizePathSegments, normalizeSlash, normalizeUrlLikeBase } from '../../shared/path'
import type { ManifestConfig } from '../types'

export { ensureTrailingSlash, normalizePathSegments, normalizeSlash, normalizeUrlLikeBase }

const DEFAULT_MANIFEST = 'oss-manifest.json'

export const normalizeOssUrlBase = (base: string): [path: string, suffix: string] => {
  const [p, suffix = ''] = base.trim().split(/([?#].*)/s, 2)
  return [normalizeUrlLikeBase(p), suffix]
}

export const normalizeObjectKey = (targetDir: string, rel: string): string => normalizePathSegments(targetDir.trim(), rel)

export const normalizeManifestFileName = (fileName?: string, field = 'manifest.fileName'): string => {
  const value = normalizeSlash(fileName === undefined ? DEFAULT_MANIFEST : fileName.trim())
  const segments = value.split('/')
  if (value.startsWith('/') || /^[a-zA-Z]:/.test(value) || value.includes('\0') || segments.some((s) => s === '.' || s === '..')) {
    throw new Error(`${field} must be a relative path inside outDir without "." or ".." segments`)
  }
  const normalized = segments.filter(Boolean).join('/')
  if (!normalized.trim()) throw new Error(`${field} must not be empty`)
  return normalized
}

export const resolveManifests = (manifest: ManifestConfig) => {
  if (!manifest) return []
  const entries = manifest === true ? [{}] : Array.isArray(manifest) ? manifest : [manifest]
  if (!entries.length) throw new Error('manifest must have at least one entry')
  const files = new Set<string>(), pages = new Set<string>()
  const pathKey = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value
  const manifests = entries.map(({ fileName, run, html, generateHtml }) => {
    const file = normalizeManifestFileName(fileName)
    if (files.has(pathKey(file))) throw new Error(`Duplicate manifest fileName: ${file}`)
    files.add(pathKey(file))
    if (html !== undefined && generateHtml !== undefined) throw new Error('Use either manifest.html or manifest.generateHtml')
    const pagePath = html ?? generateHtml
    if (pagePath === undefined) return { fileName: file, run }

    const field = generateHtml === undefined ? 'manifest.html' : 'manifest.generateHtml'
    const page = normalizeManifestFileName(pagePath, field)
    if (!/\.html?$/i.test(page)) throw new Error(`${field} must be an HTML file inside outDir: ${page}`)
    if (pages.has(pathKey(page))) throw new Error(`Multiple manifests target the same HTML file: ${page}`)
    pages.add(pathKey(page))
    return { fileName: file, run, entry: { path: page, generate: generateHtml !== undefined, field } }
  })
  for (const { entry } of manifests) {
    if (entry && files.has(pathKey(entry.path))) throw new Error(`Manifest and HTML file paths collide: ${entry.path}`)
  }
  for (const path of [...files, ...pages]) {
    for (let i = path.indexOf('/'); i !== -1; i = path.indexOf('/', i + 1)) {
      const parent = path.slice(0, i)
      if (files.has(parent) || pages.has(parent)) throw new Error(`Manifest output paths collide: ${parent} and ${path}`)
    }
  }
  return manifests
}

export const encodeUrlPath = (p: string): string => normalizePathSegments(p).split('/').map(encodeURIComponent).join('/')

export const joinUrlPath = (base: string, p: string): string => {
  const [basePath, suffix] = normalizeOssUrlBase(base)
  return `${basePath.replace(/\/+$/, '')}/${encodeUrlPath(p)}${suffix}`
}

export const resolveUploadedFileUrl = (rel: string, objectKey: string, configBase?: string, alias?: string): string =>
  configBase?.trim() ? joinUrlPath(configBase, rel) : alias?.trim() ? joinUrlPath(alias, objectKey) : objectKey

export const resolveRemoteManifestUrl = (fileName: string, uploadDir: string, configBase?: string, alias?: string): string => {
  const value = resolveUploadedFileUrl(fileName, normalizeObjectKey(uploadDir, fileName), configBase, alias)
  try {
    const url = new URL(value)
    if (url.protocol === 'http:' || url.protocol === 'https:') return url.href
  } catch {}
  throw new Error('OSS manifest HTML injection requires an absolute http(s) configBase or alias URL')
}
