import { resolve } from 'node:path'
import type { Plugin, UserConfig } from 'vite'
import { normalizeSlash } from './path'

// Passed through the plugin option spreads only, never exposed as a user setting.
export const deploymentHashes = Symbol('deploymentHashes')
export type FileHashes = Map<string, { identity: string; md5: string }>
export interface HashContext { [deploymentHashes]?: FileHashes }

export function createDeployPlugin(
  name: string,
  open: boolean,
  deploy: (outDir: string) => Promise<void>,
  configure?: (config: UserConfig) => void,
) {
  let buildFailed = false, configured = false, outDir: string | undefined
  let outputWritten = false
  const outputs = new Set<string>()
  const isEnabled = () => configured && !buildFailed
  const plugin: Plugin = {
    name,
    apply: 'build',
    enforce: 'post',
    // Vite can start each output separately and close them all together.
    buildStart() { buildFailed = false; outputWritten = false },
    buildEnd(error) { if (error) buildFailed = true },
    renderStart() { outputWritten = false },
    renderError() { buildFailed = true },
    config(config) {
      if (!open) return
      configured = true
      configure?.(config)
    },
    configResolved(config) { outDir = normalizeSlash(resolve(config.root, config.build.outDir)) },
    // closeBundle also runs after output errors and in-memory builds.
    writeBundle: {
      sequential: true,
      order: 'post',
      handler(output) {
        if (!isEnabled() || !outDir) return
        outputs.add(output.dir ? normalizeSlash(resolve(output.dir)) : outDir)
        outputWritten = true
      },
    },
    closeBundle: {
      sequential: true,
      order: 'post',
      async handler() {
        const directories = [...outputs]
        outputs.clear()
        if (!isEnabled() || !outputWritten) return
        outputWritten = false
        if (directories.length === 1) return deploy(directories[0])
        if (!outDir || !directories.includes(outDir)) {
          throw new Error(`${name}: multiple output directories, none matches build.outDir`)
        }
        await deploy(outDir)
      },
    },
  }
  return { plugin, isEnabled }
}
