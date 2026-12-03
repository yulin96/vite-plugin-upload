import { ensureTrailingSlash, normalizePathSegments, normalizeSlash, normalizeUrlLikeBase } from '../../shared/path'
import type { ManifestConfig } from '../types'

export { ensureTrailingSlash, normalizePathSegments, normalizeSlash, normalizeUrlLikeBase }

const DEFAULT_MANIFEST = 'oss-manifest.json'

export const normalizeOssUrlBase = (base: string): [path: string, suffix: string] => {
  const [p, suffix = ''] = base.trim().split(/([?#].*)/s, 2)
  return [normalizeUrlLikeBase(p), suffix]
}

export const normalizeObjectKey = (targetDir: string, rel: string): string => normalizePathSegments(targetDir.trim(), rel)

export const normalizeManifestFileName = (fileName?: string): string => {
  const value = normalizeSlash(fileName === undefined ? DEFAULT_MANIFEST : fileName.trim())
  const segments = value.split('/')
  if (value.startsWith('/') || /^[a-zA-Z]:/.test(value) || value.includes('\0') || segments.some((s) => s === '.' || s === '..')) {
    throw new Error('manifest.fileName must be a relative path inside outDir without "." or ".." segments')
  }
  const normalized = segments.filter(Boolean).join('/')
  if (!normalized.trim()) throw new Error('manifest.fileName must not be empty')
  return normalized
}

export const resolveManifestFileName = (manifest: ManifestConfig): string | null =>
  !manifest ? null : manifest === true ? DEFAULT_MANIFEST : normalizeManifestFileName(manifest.fileName)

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
