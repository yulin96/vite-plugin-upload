import type OSS from 'ali-oss'
import { createHash } from 'node:crypto'
import { mapWithConcurrency, sleep } from '../shared/concurrency'
import { isHtmlFile } from '../shared/upload-queue'
import type { ManifestPayload } from './types'

export const metadataConcurrency = 16
export const manifestCache = 'no-cache, no-store, must-revalidate'
export const resourceCache = (file: string, noCache: boolean) =>
  noCache || isHtmlFile(file) ? 'no-cache' : 'public, max-age=86400, immutable'

export const manifestDigest = (payload: ManifestPayload) => {
  const bytes = Buffer.from(JSON.stringify(payload, null, 2))
  return { md5: createHash('md5').update(bytes).digest('hex'), size: bytes.length }
}

// Keep the digest on the object itself. A multipart ETag isn't the file MD5.
export function createObjectReader(client: OSS, maxAttempts: number) {
  let warned = false
  return async (key: string) => {
    for (let attempt = 1; ; attempt++) {
      try {
        const { res } = await client.head(key)
        const headers = res.headers as Record<string, string>
        return {
          md5: headers['x-oss-meta-vite-md5'],
          version: Number(headers['x-oss-meta-vite-version']),
          size: Number(headers['content-length']),
          cache: headers['cache-control'],
        }
      } catch (error) {
        const { status, name, code } = (error ?? {}) as { status?: number; name?: string; code?: string }
        if (status === 404) return
        const transient = status === 408 || status === 429 || (status !== undefined && status >= 500 && status < 600)
          || status === -1 || status === -2 || name === 'ResponseTimeoutError' || name === 'ConnectionTimeoutError'
          || code === 'ETIMEDOUT' || code === 'ECONNRESET'
        if (transient && attempt < maxAttempts) {
          await sleep(250 * attempt)
          continue
        }
        // A denied or unreachable object says nothing about the next key.
        if (!warned) {
          warned = true
          console.warn('OSS 部分对象的元数据无法读取，仅对未确认的文件回退到上传')
        }
        return
      }
    }
  }
}

// All public manifests in one release must use the same version.
export async function unchangedVersion(
  read: ReturnType<typeof createObjectReader>, manifests: Array<{ key: string; run?: string | string[] }>,
  files: ManifestPayload['files'],
) {
  const versions = await mapWithConcurrency(manifests, metadataConcurrency, async ({ key, run }) => {
    const remote = await read(key)
    if (!remote || remote.cache !== manifestCache || !Number.isSafeInteger(remote.version) || remote.version <= 0) return
    const digest = manifestDigest({ version: remote.version, files, run })
    if (remote.md5 === digest.md5 && remote.size === digest.size) return remote.version
  })
  return versions.every((version) => version === versions[0]) ? versions[0] : undefined
}
