import type { Plugin } from 'vite'
import { createDeployPlugin } from '../shared/deploy-plugin'
import { injectManifestMeta } from './html'
import type { DeployOssOption, DeployOssResult, vitePluginDeployOssOption } from './types'
import { ensureTrailingSlash, normalizeOssUrlBase, resolveManifests, resolveRemoteManifestUrl } from './utils/path'

export const deployOss = async (option: DeployOssOption): Promise<DeployOssResult> =>
  (await import('./deploy')).deployOss(option)
export const defineDeployConfig = (option: DeployOssOption): DeployOssOption => option
export type {
  DeployOssOption, DeployOssResult, ManifestConfig, ManifestFileItem, ManifestOption, ManifestPayload,
  UploadResult, UploadTask, vitePluginDeployOssOption,
} from './types'

export default function vitePluginDeployOss(
  option: vitePluginDeployOssOption,
  onDeployed?: (result: DeployOssResult) => void | Promise<void>,
): Plugin {
  const { open = false, configBase, alias, manifest, uploadDir } = option || {}
  const viteBase = ensureTrailingSlash(normalizeOssUrlBase(configBase ?? '')[0])
  const manifests = open ? resolveManifests(manifest) : []
  const manifestUrl = manifests.length && manifests.every(({ entry }) => !entry)
    ? resolveRemoteManifestUrl(manifests[0].fileName, uploadDir, configBase, alias)
    : null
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
