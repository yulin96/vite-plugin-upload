import { access, readFile } from 'node:fs/promises'
import { extname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const readCliValue = (args: string[], index: number, name: string): string => {
  const value = args[index + 1]
  if (!value || value.startsWith('-')) throw new Error(`${name} requires a value`)
  return value
}

export type CliOption = 'text' | 'number' | 'repeat' | 'filename' | { key: string; value: boolean | 'list' }
export interface CliSpec { rule: CliOption; arg?: string; desc: string }

export const parseDeployArgs = <T extends object>(args: string[], rules: Record<string, CliOption>) => {
  const option: Record<string, unknown> = {}
  let configPath: string | undefined, help = false

  for (let i = 0; i < args.length; i++) {
    const raw = args[i]
    if (raw === '-h' || raw === '--help') { help = true; continue }
    const eq = raw.startsWith('--') ? raw.indexOf('=') : -1
    const arg = eq > 0 ? raw.slice(0, eq) : raw
    const inline = eq > 0 ? raw.slice(eq + 1) : undefined
    const nextVal = () => {
      if (inline !== undefined) { if (!inline) throw new Error(`${arg} requires a value`); return inline }
      return readCliValue(args, i++, arg)
    }

    if (arg === '--config') { configPath = nextVal(); continue }
    if (!Object.hasOwn(rules, arg)) throw new Error(`Unknown option: ${raw}`)

    const rule = rules[arg]
    const key = typeof rule === 'object' ? rule.key : arg.slice(2)
    const op = typeof rule === 'object' ? rule.value : rule
    if (typeof op === 'boolean') {
      if (inline !== undefined) throw new Error(`${arg} does not take a value`)
      option[key] = op
    } else if (op === 'filename') {
      const next = args[i + 1]
      option[key] = inline !== undefined || (next && !next.startsWith('-')) ? { fileName: nextVal() } : true
    } else if (op === 'list') {
      ((option[key] ??= []) as string[]).push(nextVal())
    } else if (op === 'repeat') {
      const val = nextVal(), cur = option[key]
      if (Array.isArray(cur)) cur.push(val)
      else option[key] = typeof cur === 'string' ? [cur, val] : val
    } else {
      const val = nextVal()
      option[key] = op === 'number' ? Number(val) : val
    }
  }
  return { configPath, option: option as Partial<T>, help }
}

export const loadDeployConfig = async <T extends object>(
  configPath: string | undefined,
  defaultConfigFiles: string[],
  namedExport: string,
): Promise<Partial<T>> => {
  let resolved = configPath ? resolve(configPath) : undefined
  if (!resolved) {
    for (const file of defaultConfigFiles) {
      try { const p = resolve(file); await access(p); resolved = p; break } catch {}
    }
  }
  if (!resolved) return {}
  if (extname(resolved) === '.json') return JSON.parse(await readFile(resolved, 'utf8')) as Partial<T>
  const mod = (await import(pathToFileURL(resolved).href)) as Record<string, unknown>
  return (mod.default || mod[namedExport] || {}) as Partial<T>
}

export const runDeployCli = <T extends object>(cfg: {
  bin: string; name: string; example: string; specs: Record<string, CliSpec>
  deploy: (option: T) => Promise<unknown>; loadConfig?: typeof loadDeployConfig
}) => {
  const specs: Record<string, CliSpec> = {
    ...cfg.specs,
    '--incremental': { rule: { key: 'incremental', value: true }, desc: 'Skip unchanged files (default)' },
    '--no-incremental': { rule: { key: 'incremental', value: false }, desc: 'Force a full upload' },
  }
  const rules = Object.fromEntries(Object.entries(specs).map(([f, s]) => [f, s.rule]))
  const helpText = [
    'Usage:', `  ${cfg.bin} --config ${cfg.bin}.config.mjs`, `  ${cfg.bin} ${cfg.example}`, '', 'Options:',
    `  ${'--config <path>'.padEnd(25)}Config file path`,
    ...Object.entries(specs).map(([f, { arg, desc }]) => `  ${(arg ? `${f} ${arg}` : f).padEnd(25)}${desc}`),
    `  ${'-h, --help'.padEnd(25)}Show help`,
  ].join('\n')
  const defaults = ['js', 'mjs', 'cjs', 'json'].map((ext) => `${cfg.bin}.config.${ext}`)

  void (async () => {
    const { configPath, option, help } = parseDeployArgs<T>(process.argv.slice(2), rules)
    if (help) return console.log(helpText)
    const fileConfig = await (cfg.loadConfig ?? loadDeployConfig)<T>(configPath, defaults, cfg.name)
    await cfg.deploy({ ...fileConfig, ...option } as T)
  })().catch((err) => { console.error(err instanceof Error ? err.message : err); process.exitCode = 1 })
}
