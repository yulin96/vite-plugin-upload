import type { AccessOptions } from 'basic-ftp'
import type { CommonDeployOption, UploadResult } from '../shared/deploy-output'

export type { UploadResult }

export interface BaseOption extends CommonDeployOption {
  uploadPath: string | string[]
  singleBackFiles?: string[]
  singleBack?: boolean
  maxRetries?: number
  retryDelay?: number
  showBackFile?: boolean
  autoUpload?: boolean
}

export interface DeployRuntimeOption { outDir?: string }

export interface FtpConfig {
  name?: string
  host?: string
  port?: number
  user?: string
  password?: string
  alias?: string
  secure?: AccessOptions['secure']
  secureOptions?: AccessOptions['secureOptions']
}

export type vitePluginDeployFtpOption =
  | (BaseOption & { ftps: FtpConfig[]; defaultFtp?: string })
  | (BaseOption & FtpConfig)

export type DeployFtpOption = vitePluginDeployFtpOption & DeployRuntimeOption

export interface DeployTargetResult { name: string; totalFiles: number; failedCount: number; error?: Error }
export interface DeployFtpResult { success: boolean; targets: DeployTargetResult[]; outDir: string; totalFiles: number; failedCount: number }
export interface TempDir { path: string; cleanup: () => void }
export interface UploadTask { filePath: string; relativeFilePath: string; remotePath: string; size: number }
export interface UploadTaskGroup { relativeDir: string; remoteDir: string; tasks: UploadTask[] }
export interface FtpConnectConfig { host: string; port: number; user: string; password: string; secure?: AccessOptions['secure']; secureOptions?: AccessOptions['secureOptions'] }
export type ValidFtpConfig = Required<Pick<FtpConfig, 'host' | 'user' | 'password'>> & FtpConfig
export interface BackupSummary { title: string; items: string[] }
