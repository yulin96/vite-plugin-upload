import type { Plugin } from 'vite'
import { createDeployPlugin } from '../shared/deploy-plugin'
import type { DeployOssOption, DeployOssResult, vitePluginDeployOssOption } from './types'
import { ensureTrailingSlash, normalizeOssUrlBase, resolveManifestFileName, resolveRemoteManifestUrl } from './utils/path'

export const deployOss = async (option: DeployOssOption): Promise<DeployOssResult> =>
  (await import('./deploy')).deployOss(option)
export const defineDeployConfig = (option: DeployOssOption): DeployOssOption => option
export type {
  DeployOssOption, DeployOssResult, ManifestConfig, ManifestFileItem, ManifestOption, ManifestPayload,
  UploadResult, UploadTask, vitePluginDeployOssOption,
} from './types'

const escapeAttr = (v: string) => v.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

const injectManifestMeta = (html: string, manifestUrl: string): string => {
  const nl = html.includes('\r\n') ? '\r\n' : '\n'
  const meta = `<meta name="vite-plugin-upload-manifest" content="${escapeAttr(manifestUrl)}">`
  let done = false
  return html.replace(/<!--[\s\S]*?-->|([ \t]*)(<head(?:\s[^>]*)?>)[ \t]*(?:\r?\n)?/gi, (m, indent: string | undefined, tag: string | undefined) => {
    if (done || !tag) return m
    done = true
    const lead = indent ?? ''
    return `${lead}${tag}${nl}${lead}${lead.includes('\t') ? '\t' : '  '}${meta}${nl}${nl}`
  })
}

export default function vitePluginDeployOss(
  option: vitePluginDeployOssOption,
  onDeployed?: (result: DeployOssResult) => void | Promise<void>,
): Plugin {
  const { open = false, configBase, alias, manifest, uploadDir } = option || {}
  const viteBase = ensureTrailingSlash(normalizeOssUrlBase(configBase ?? '')[0])
  const manifestFile = open ? resolveManifestFileName(manifest) : null
  const manifestUrl = manifestFile ? resolveRemoteManifestUrl(manifestFile, uploadDir, configBase, alias) : null
  const { plugin, isEnabled } = createDeployPlugin(
    'vite-plugin-deploy-oss',
    open,
    async (outDir) => { const res = await deployOss({ ...option, outDir }); await onDeployed?.(res) },
    (config) => { if (viteBase) config.base = viteBase },
  )
  return {
    ...plugin,
    transformIndexHtml: {
      order: 'post',
      handler(html) { if (isEnabled() && manifestUrl) return injectManifestMeta(html, manifestUrl) },
    },
  }
}
