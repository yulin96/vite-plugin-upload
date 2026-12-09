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
  const { localManifests = false, ...deployOptions } = option || {}
  const { open = false, configBase, alias, manifest, uploadDir } = deployOptions
  const viteBase = ensureTrailingSlash(normalizeOssUrlBase(configBase ?? '')[0])
  const manifests = open || localManifests ? resolveManifests(manifest) : []
  const manifestUrl = open && manifests.length && manifests.every(({ entry }) => !entry)
    ? resolveRemoteManifestUrl(manifests[0].fileName, uploadDir, configBase, alias)
    : null
  let outputWritten = false
  const { plugin, isEnabled } = createDeployPlugin(
    'vite-plugin-deploy-oss',
    open || (localManifests && manifests.length > 0),
    async (outDir) => {
      if (open) {
        const result = await deployOss({ ...deployOptions, outDir })
        await onDeployed?.(result)
      } else if (outputWritten) {
        const { writeLocalManifests } = await import('./manifest')
        await writeLocalManifests(outDir, manifests)
      }
    },
    (config) => { if (open && viteBase) config.base = viteBase },
  )
  return {
    ...plugin,
    writeBundle() { outputWritten = true },
    transformIndexHtml: {
      order: 'post',
      handler(html) { if (isEnabled() && manifestUrl) return injectManifestMeta(html, manifestUrl) },
    },
  }
}
