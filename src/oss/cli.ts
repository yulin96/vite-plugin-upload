#!/usr/bin/env node
import { loadDeployConfig, parseDeployArgs } from '../shared/cli'
import { deployOss } from './deploy'
import type { DeployOssOption } from './types'

const DEFAULT_CONFIG_FILES = [
  'deploy-oss.config.js',
  'deploy-oss.config.mjs',
  'deploy-oss.config.cjs',
  'deploy-oss.config.json',
]

const helpText = `
Usage:
  deploy-oss --config deploy-oss.config.mjs
  deploy-oss --outDir dist --uploadDir H5/demo/prod

Options:
  --config <path>          Config file path
  --outDir <path>          Local directory to upload, default dist
  --uploadDir <path>       OSS target directory
  --region <region>        OSS region
  --bucket <bucket>        OSS bucket
  --accessKeyId <value>    OSS access key ID
  --accessKeySecret <value>
  --configBase <url>       URL base used by manifest
  --alias <url>            URL alias used by manifest
  --skip <glob>            Glob to skip, can be used multiple times
  --manifest [file]        Enable manifest, optional file name
  --concurrency <number>   Upload concurrency
  --partSize <bytes>       Multipart part size, default 1048576
  --multipartConcurrency <number> Concurrent parts per file
  --multipartThreshold <bytes> Multipart upload threshold
  --retryTimes <number>    Retry times
  --debug                  Show debug timing
  --no-fancy               Disable styled progress
  --no-cache               Set no-cache headers
  --no-overwrite           Forbid overwrite
  --no-fail-on-error       Do not exit with error on upload failure
  -h, --help               Show help
`.trim()

const main = async () => {
  const { configPath, option, help } = parseDeployArgs<DeployOssOption>(process.argv.slice(2), {
    '--outDir': 'text',
    '--uploadDir': 'text',
    '--region': 'text',
    '--bucket': 'text',
    '--accessKeyId': 'text',
    '--accessKeySecret': 'text',
    '--configBase': 'text',
    '--alias': 'text',
    '--skip': 'repeat',
    '--manifest': 'filename',
    '--concurrency': 'number',
    '--retryTimes': 'number',
    '--multipartThreshold': 'number',
    '--partSize': 'number',
    '--multipartConcurrency': 'number',
    '--debug': { key: 'debug', value: true },
    '--no-fancy': { key: 'fancy', value: false },
    '--no-cache': { key: 'noCache', value: true },
    '--no-overwrite': { key: 'overwrite', value: false },
    '--no-fail-on-error': { key: 'failOnError', value: false },
  })

  if (help) {
    console.log(helpText)
    return
  }

  const config = await loadDeployConfig<DeployOssOption>(configPath, DEFAULT_CONFIG_FILES, 'deployOss')
  await deployOss({
    ...config,
    ...option,
  } as DeployOssOption)
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
