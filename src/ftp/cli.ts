#!/usr/bin/env node
import { loadDeployConfig, runDeployCli } from '../shared/cli'
import { deployFtp } from './deploy'
import type { DeployFtpOption } from './types'

runDeployCli<DeployFtpOption>({
  bin: 'deploy-ftp',
  name: 'deployFtp',
  example: '--outDir dist --uploadPath /public_html',
  deploy: deployFtp,
  loadConfig: loadDeployConfig,
  specs: {
    '--outDir': { rule: 'text', arg: '<path>', desc: 'Local directory to upload, default dist' },
    '--uploadPath': { rule: 'repeat', arg: '<path>', desc: 'FTP target directory, repeatable' },
    '--host': { rule: 'text', arg: '<host>', desc: 'FTP host' },
    '--port': { rule: 'number', arg: '<number>', desc: 'FTP port, default 21' },
    '--user': { rule: 'text', arg: '<user>', desc: 'FTP username' },
    '--password': { rule: 'text', arg: '<password>', desc: 'FTP password' },
    '--alias': { rule: 'text', arg: '<url>', desc: 'Public URL alias' },
    '--defaultFtp': { rule: 'text', arg: '<name>', desc: 'Default FTP config name' },
    '--secure': { rule: { key: 'secure', value: true }, desc: 'Enable FTPS' },
    '--transferMode': { rule: 'text', arg: '<mode>', desc: 'FTP transfer mode: auto (default), stable or direct' },
    '--concurrency': { rule: 'number', arg: '<number>', desc: 'Upload concurrency' },
    '--maxRetries': { rule: 'number', arg: '<number>', desc: 'Maximum attempts, default 3' },
    '--retryDelay': { rule: 'number', arg: '<number>', desc: 'Retry delay in ms' },
    '--auto-upload': { rule: { key: 'autoUpload', value: true }, desc: 'Skip upload confirmation' },
    '--single-back': { rule: { key: 'singleBack', value: true }, desc: 'Enable single-file backup' },
    '--single-back-file': { rule: { key: 'singleBackFiles', value: 'list' }, arg: '<path>', desc: 'File to back up' },
    '--show-back-file': { rule: { key: 'showBackFile', value: true }, desc: 'Print backup file list' },
    '--show-uploaded-files': { rule: { key: 'showUploadedFiles', value: true }, desc: 'Print uploaded file list' },
    '--debug': { rule: { key: 'debug', value: true }, desc: 'Show debug timing' },
    '--no-fancy': { rule: { key: 'fancy', value: false }, desc: 'Disable styled progress' },
    '--no-fail-on-error': { rule: { key: 'failOnError', value: false }, desc: 'Do not fail on upload error' },
  },
})
