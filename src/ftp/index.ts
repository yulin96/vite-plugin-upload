import type { Plugin } from 'vite'
import { createDeployPlugin } from '../shared/deploy-plugin'
import type { DeployFtpOption, DeployFtpResult, vitePluginDeployFtpOption } from './types'

export const deployFtp = async (option: DeployFtpOption): Promise<DeployFtpResult> =>
  (await import('./deploy')).deployFtp(option)
export const defineDeployConfig = (option: DeployFtpOption): DeployFtpOption => option
export type {
  BackupSummary, BaseOption, DeployFtpOption, DeployFtpResult, DeployTargetResult, FtpConfig, FtpConnectConfig,
  TempDir, UploadResult, UploadTask, UploadTaskGroup, ValidFtpConfig, vitePluginDeployFtpOption,
} from './types'

export default function vitePluginDeployFtp(
  option: vitePluginDeployFtpOption,
  onDeployed?: (result: DeployFtpResult) => void | Promise<void>,
): Plugin {
  const { open = false } = option || {}
  return createDeployPlugin('vite-plugin-deploy-ftp', open, async (outDir) => {
    const result = await deployFtp({ ...option, outDir })
    await onDeployed?.(result)
  }).plugin
}
