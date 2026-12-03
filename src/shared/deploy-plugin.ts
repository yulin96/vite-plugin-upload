import { resolve } from 'node:path'
import type { Plugin, UserConfig } from 'vite'
import { normalizeSlash } from './path'

export function createDeployPlugin(
  name: string,
  open: boolean,
  deploy: (outDir: string) => Promise<void>,
  configure?: (config: UserConfig) => void,
) {
  let buildFailed = false
  let configured = false
  let outDir: string | undefined
  const isEnabled = () => configured && !buildFailed
  const plugin: Plugin = {
    name,
    apply: 'build',
    enforce: 'post',
    buildStart() {
      buildFailed = false
    },
    buildEnd(error) {
      if (error) buildFailed = true
    },
    config(config) {
      if (!open || buildFailed) return
      configured = true
      configure?.(config)
      return config
    },
    configResolved(config) {
      outDir = normalizeSlash(resolve(config.root, config.build.outDir))
    },
    closeBundle: {
      sequential: true,
      order: 'post',
      async handler() {
        if (isEnabled() && outDir !== undefined) await deploy(outDir)
      },
    },
  }
  return { plugin, isEnabled }
}
