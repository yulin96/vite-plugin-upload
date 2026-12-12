#!/usr/bin/env node
import { loadDeployConfig, runDeployCli } from '../shared/cli'
import { deployOss } from './deploy'
import type { DeployOssOption } from './types'

runDeployCli<DeployOssOption>({
  bin: 'deploy-oss',
  name: 'deployOss',
  example: '--outDir dist --uploadDir H5/demo/prod',
  deploy: deployOss,
  loadConfig: loadDeployConfig,
  specs: {
    '--outDir': { rule: 'text', arg: '<path>', desc: 'Local directory to upload, default dist' },
    '--uploadDir': { rule: 'text', arg: '<path>', desc: 'OSS target directory' },
    '--region': { rule: 'text', arg: '<region>', desc: 'OSS region' },
    '--bucket': { rule: 'text', arg: '<bucket>', desc: 'OSS bucket' },
    '--accessKeyId': { rule: 'text', arg: '<value>', desc: 'OSS access key ID' },
    '--accessKeySecret': { rule: 'text', arg: '<value>', desc: 'OSS access key secret' },
    '--configBase': { rule: 'text', arg: '<url>', desc: 'URL base used by manifest' },
    '--alias': { rule: 'text', arg: '<url>', desc: 'URL alias used by manifest' },
    '--skip': { rule: 'repeat', arg: '<glob>', desc: 'Glob to skip, repeatable' },
    '--manifest': { rule: 'filename', arg: '[file]', desc: 'Enable manifest, optional file name' },
    '--concurrency': { rule: 'number', arg: '<number>', desc: 'Upload concurrency' },
    '--partSize': { rule: 'number', arg: '<bytes>', desc: 'Multipart part size, default 1048576' },
    '--multipartConcurrency': { rule: 'number', arg: '<number>', desc: 'Concurrent parts per file' },
    '--multipartThreshold': { rule: 'number', arg: '<bytes>', desc: 'Multipart upload threshold' },
    '--retryTimes': { rule: 'number', arg: '<number>', desc: 'Maximum attempts, default 3' },
    '--auto-delete': { rule: { key: 'autoDelete', value: true }, desc: 'Delete local files after upload' },
    '--show-uploaded-files': { rule: { key: 'showUploadedFiles', value: true }, desc: 'Print uploaded file list' },
    '--debug': { rule: { key: 'debug', value: true }, desc: 'Show debug timing' },
    '--no-secure': { rule: { key: 'secure', value: false }, desc: 'Disable HTTPS' },
    '--no-fancy': { rule: { key: 'fancy', value: false }, desc: 'Disable styled progress' },
    '--no-cache': { rule: { key: 'noCache', value: true }, desc: 'Set no-cache headers' },
    '--no-overwrite': { rule: { key: 'overwrite', value: false }, desc: 'Forbid overwrite' },
    '--no-fail-on-error': { rule: { key: 'failOnError', value: false }, desc: 'Do not fail on upload error' },
  },
})
