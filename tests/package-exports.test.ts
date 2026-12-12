import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { build } from 'tsdown'
import { expect, onTestFinished, test } from 'vitest'
import packageJson from '../package.json'
import buildConfig from '../tsdown.config'

test('build emits every declared runtime, type and CLI entry', async () => {
  const outDir = mkdtempSync(resolve('node_modules/.vite-upload-package-'))
  onTestFinished(() => rmSync(outDir, { recursive: true, force: true }))
  await build({ ...buildConfig, config: false, outDir, logLevel: 'warn' })

  const builtPath = (file: string) => {
    expect(file).toMatch(/^\.\/dist\//)
    const path = join(outDir, file.slice('./dist/'.length))
    expect(statSync(path).isFile()).toBe(true)
    return path
  }
  const runtimeEntries: string[] = []
  for (const [entry, target] of Object.entries(packageJson.exports)) {
    if (entry === './package.json') {
      expect(target).toBe('./package.json')
      continue
    }
    if (typeof target === 'string') throw new Error(`Missing type entry for ${entry}`)
    expect(target.types).toBe(target.default.replace(/\.js$/, '.d.ts'))
    expect(readFileSync(builtPath(target.types), 'utf8')).toMatch(/export /)
    runtimeEntries.push(builtPath(target.default))
  }
  expect(packageJson.main).toBe(packageJson.exports['.'].default)
  expect(packageJson.types).toBe(packageJson.exports['.'].types)
  execFileSync(process.execPath, ['--input-type=module', '-e',
    'import {pathToFileURL} from "node:url"; await Promise.all(process.argv.slice(1).map(file => import(pathToFileURL(file).href)))',
    ...runtimeEntries,
  ])
  for (const [command, target] of Object.entries(packageJson.bin)) {
    const bin = builtPath(target)
    expect(readFileSync(bin, 'utf8')).toMatch(/^#!\/usr\/bin\/env node/)
    const help = execFileSync(process.execPath, [bin, '--help'], { encoding: 'utf8' })
    expect(help).toContain(`  ${command} --config`)
    expect(help).toContain('--incremental')
    expect(help).toContain('--no-incremental')
  }
}, 20_000)
