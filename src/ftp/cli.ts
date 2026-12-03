#!/usr/bin/env node
import { loadDeployConfig, parseDeployArgs } from '../shared/cli'
import { deployFtp } from './deploy'
import type { DeployFtpOption } from './types'

const DEFAULT_CONFIG_FILES = [
  'deploy-ftp.config.js',
  'deploy-ftp.config.mjs',
  'deploy-ftp.config.cjs',
  'deploy-ftp.config.json',
]

const helpText = `
Usage:
  deploy-ftp --config deploy-ftp.config.mjs
  deploy-ftp --outDir dist --uploadPath /public_html

Options:
  --config <path>          Config file path
  --outDir <path>          Local directory to upload, default dist
  --uploadPath <path>      FTP target directory, can be used multiple times
  --host <host>            FTP host
  --port <number>          FTP port, default 21
  --user <user>            FTP username
  --password <password>    FTP password
  --alias <url>            Public URL alias
  --concurrency <number>   Upload concurrency
  --maxRetries <number>    Retry times
  --retryDelay <number>    Retry delay in ms
  --auto-upload            Skip upload confirmation
  --single-back            Enable single-file backup
  --single-back-file <path>
  --show-back-file         Print backup file list
  --debug                  Show debug timing
  --no-fancy               Disable styled progress
  --no-fail-on-error       Do not exit with error on upload failure
  -h, --help               Show help
`.trim()

const main = async () => {
  const { configPath, option, help } = parseDeployArgs<DeployFtpOption>(process.argv.slice(2), {
    '--outDir': 'text',
    '--host': 'text',
    '--user': 'text',
    '--password': 'text',
    '--alias': 'text',
    '--uploadPath': 'repeat',
    '--port': 'number',
    '--concurrency': 'number',
    '--maxRetries': 'number',
    '--retryDelay': 'number',
    '--single-back-file': { key: 'singleBackFiles', value: 'list' },
    '--debug': { key: 'debug', value: true },
    '--auto-upload': { key: 'autoUpload', value: true },
    '--single-back': { key: 'singleBack', value: true },
    '--show-back-file': { key: 'showBackFile', value: true },
    '--no-fancy': { key: 'fancy', value: false },
    '--no-fail-on-error': { key: 'failOnError', value: false },
  })

  if (help) {
    console.log(helpText)
    return
  }

  const config = await loadDeployConfig<DeployFtpOption>(configPath, DEFAULT_CONFIG_FILES, 'deployFtp')
  await deployFtp({
    ...config,
    ...option,
  } as DeployFtpOption)
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
