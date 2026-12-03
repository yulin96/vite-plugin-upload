import type { Plugin } from 'vite'
import { createDeployPlugin } from '../shared/deploy-plugin'
import { deployOss } from './deploy'
import type { DeployOssOption, DeployOssResult, vitePluginDeployOssOption } from './types'
import {
  ensureTrailingSlash,
  normalizeOssUrlBase,
  resolveManifestFileName,
  resolveRemoteManifestUrl,
} from './utils/path'

export { deployOss }
export const defineDeployConfig = (option: DeployOssOption): DeployOssOption => option

const escapeHtmlAttribute = (value: string): string =>
  value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

const injectManifestMeta = (html: string, manifestUrl: string): string => {
  const newline = html.includes('\r\n') ? '\r\n' : '\n'
  const headIndent = html.match(/^([ \t]*)<head\b/im)?.[1] || ''
  const metaIndent = `${headIndent}${headIndent.includes('\t') ? '\t' : '  '}`
  const meta = `<meta name="vite-plugin-upload-manifest" content="${escapeHtmlAttribute(manifestUrl)}">`
  return html.replace(
    /(<head\b[^>]*>)[ \t]*(?:\r?\n)?/i,
    (_match, headTag: string) => `${headTag}${newline}${metaIndent}${meta}${newline}${newline}`,
  )
}

export type {
  DeployOssOption,
  DeployOssResult,
  ManifestConfig,
  ManifestFileItem,
  ManifestOption,
  ManifestPayload,
  UploadResult,
  UploadTask,
  vitePluginDeployOssOption,
} from './types'

export default function vitePluginDeployOss(
  option: vitePluginDeployOssOption,
  onDeployed?: (result: DeployOssResult) => void | Promise<void>,
): Plugin {
  const { open = false, configBase, alias, manifest, uploadDir } = option || {}

  const [basePath] = normalizeOssUrlBase(configBase ?? '')
  const viteBase = ensureTrailingSlash(basePath)
  const manifestFileName = open ? resolveManifestFileName(manifest) : null
  const manifestUrl =
    manifestFileName ?
      resolveRemoteManifestUrl(manifestFileName, uploadDir, configBase, alias)
    : null

  const { plugin, isEnabled } = createDeployPlugin(
    'vite-plugin-deploy-oss',
    open,
    async (outDir) => {
      const result = await deployOss({ ...option, outDir })
      await onDeployed?.(result)
    },
    (config) => { config.base = viteBase || config.base },
  )
  return {
    ...plugin,
    transformIndexHtml: {
      order: 'post',
      handler(html) {
        if (isEnabled() && manifestUrl) return injectManifestMeta(html, manifestUrl)
      },
    },
  }
}
