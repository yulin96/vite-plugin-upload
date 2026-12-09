import type oss from 'ali-oss'
import type { CommonDeployOption, UploadResult } from '../shared/deploy-output'

export type { UploadResult }

export interface ManifestOption { fileName?: string; run?: string | string[]; html?: string; generateHtml?: string }
export type ManifestConfig = boolean | ManifestOption | ManifestOption[] | undefined

export interface vitePluginDeployOssOption
  extends CommonDeployOption, Omit<oss.Options, 'accessKeyId' | 'accessKeySecret' | 'bucket' | 'region'> {
  configBase?: string
  accessKeyId: string
  accessKeySecret: string
  region: string
  secure?: boolean
  bucket: string
  overwrite?: boolean
  uploadDir: string
  alias?: string
  autoDelete?: boolean
  skip?: string | string[]
  noCache?: boolean
  retryTimes?: number
  multipartThreshold?: number
  partSize?: number
  multipartConcurrency?: number
  manifest?: ManifestConfig
  localManifests?: boolean
}

export interface DeployOssOption extends Omit<vitePluginDeployOssOption, 'localManifests'> { outDir?: string }

export interface DeployOssResult {
  success: boolean
  results: UploadResult[]
  outDir: string
  durationSeconds: number
  uploadedBytes: number
  retryCount: number
  manifestUrl?: string
  manifestUrls?: string[]
}

export interface UploadTask {
  filePath: string
  relativeFilePath: string
  name: string
  size: number
  cacheControl?: string
}

export interface ManifestFileItem { file: string; key: string; url: string; md5: string }
export interface ManifestPayload { version: number; run?: string | string[]; files: ManifestFileItem[] }
