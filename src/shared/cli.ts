import { access, readFile } from 'node:fs/promises'
import { extname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const readCliValue = (args: string[], index: number, name: string): string => {
  const value = args[index + 1]
  if (!value || value.startsWith('-')) throw new Error(`${name} requires a value`)
  return value
}

type CliOption = 'text' | 'number' | 'repeat' | 'filename' | { key: string; value: boolean | 'list' }

export const parseDeployArgs = <T extends object>(args: string[], rules: Record<string, CliOption>) => {
  const option: Record<string, unknown> = {}
  let configPath: string | undefined
  let help = false

  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === '-h' || arg === '--help') {
      help = true
      continue
    }
    if (arg === '--config') {
      configPath = readCliValue(args, index++, arg)
      continue
    }
    if (!Object.hasOwn(rules, arg)) throw new Error(`Unknown option: ${arg}`)

    const rule = rules[arg]
    const key = typeof rule === 'object' ? rule.key : arg.slice(2)
    const operation = typeof rule === 'object' ? rule.value : rule
    switch (operation) {
      case true:
      case false:
        option[key] = operation
        break
      case 'filename': {
        const next = args[index + 1]
        option[key] = next && !next.startsWith('-') ? { fileName: args[++index] } : true
        break
      }
      case 'list': {
        const list = (option[key] ??= []) as string[]
        list.push(readCliValue(args, index++, arg))
        break
      }
      case 'repeat': {
        const value = readCliValue(args, index++, arg)
        const current = option[key]
        if (Array.isArray(current)) current.push(value)
        else option[key] = typeof current === 'string' ? [current, value] : value
        break
      }
      default: {
        const value = readCliValue(args, index++, arg)
        option[key] = operation === 'number' ? Number(value) : value
      }
    }
  }
  return { configPath, option: option as Partial<T>, help }
}

const findDefaultConfig = async (defaultConfigFiles: string[]): Promise<string | undefined> => {
  for (const file of defaultConfigFiles) {
    const filePath = resolve(file)
    try {
      await access(filePath)
      return filePath
    } catch {}
  }
}

export const loadDeployConfig = async <T extends object>(
  configPath: string | undefined,
  defaultConfigFiles: string[],
  namedExport: string,
): Promise<Partial<T>> => {
  const resolvedConfigPath = configPath ? resolve(configPath) : await findDefaultConfig(defaultConfigFiles)
  if (!resolvedConfigPath) return {}

  if (extname(resolvedConfigPath) === '.json') {
    return JSON.parse(await readFile(resolvedConfigPath, 'utf8')) as Partial<T>
  }

  const mod = (await import(pathToFileURL(resolvedConfigPath).href)) as Record<string, unknown>
  return (mod.default || mod[namedExport] || {}) as Partial<T>
}
