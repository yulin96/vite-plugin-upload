import type { Plugin } from 'vite'
import vitePluginDeployFtp, { defineDeployConfig as defineDeployFtpConfig, deployFtp } from './ftp'
import type { DeployFtpOption, vitePluginDeployFtpOption } from './ftp'
import vitePluginDeployOss, { defineDeployConfig as defineDeployOssConfig, deployOss } from './oss'
import type { DeployOssOption, vitePluginDeployOssOption } from './oss'
import type { DeployOssResult } from './oss/types'
import { deploymentHashes, type HashContext } from './shared/deploy-plugin'

export { defineDeployFtpConfig, defineDeployOssConfig, deployFtp, deployOss, vitePluginDeployFtp, vitePluginDeployOss }
export const defineUploadConfig = (option: VitePluginUploadOption): VitePluginUploadOption => option
export type { DeployFtpOption, DeployOssOption, vitePluginDeployFtpOption, vitePluginDeployOssOption }

export interface VitePluginUploadOption {
  oss?: vitePluginDeployOssOption | false
  ftp?: vitePluginDeployFtpOption | false
}

export function vitePluginUpload(option: VitePluginUploadOption): Plugin[] {
  const plugins: Plugin[] = []
  const { oss, ftp } = option
  const combined = oss && oss.open && ftp && ftp.open
  const deferCleanup = combined && oss.autoDelete && !oss.manifest
  const shared: HashContext = {}
  if (combined && ftp.incremental !== false && (oss.incremental !== false || oss.manifest)) {
    shared[deploymentHashes] = new Map()
  }
  let ossDeployment: DeployOssResult | undefined

  if (oss) {
    plugins.push(vitePluginDeployOss(
      { ...oss, ...shared, ...(deferCleanup ? { autoDelete: false } : {}) },
      deferCleanup ? (result) => { ossDeployment = result } : undefined,
    ))
  }
  if (ftp) {
    plugins.push(vitePluginDeployFtp({ ...ftp, ...shared }, deferCleanup ? async (result) => {
      const pending = ossDeployment
      ossDeployment = undefined
      if (result.success && result.targets.length > 0 && pending?.success) {
        const { cleanupUploadedFiles } = await import('./shared/fs')
        await cleanupUploadedFiles(pending.outDir, pending.results)
      }
    } : undefined))
  }
  return plugins
}
