import fc from 'fast-check'
import { expect, test } from 'vitest'
import { parseDeployArgs, readCliValue } from './cli'

test('reads a CLI value after its flag', () => {
  expect(readCliValue(['--outDir', 'dist'], 0, '--outDir')).toBe('dist')
})

test.each([[], ['--outDir'], ['--outDir', '--debug'], ['--outDir', '']].map((args) => ({ args })))('rejects missing CLI values $args', ({ args }) => {
  expect(() => readCliValue(args, 0, '--outDir')).toThrow('--outDir requires a value')
})

test('repeated CLI values retain order and preserve the singleton shapes', () => {
  fc.assert(fc.property(fc.array(fc.string().map((name) => `dir/${name}`)), (values) => {
    const { option } = parseDeployArgs<{ skip?: string | string[]; singleBackFiles?: string[] }>(
      values.flatMap((name) => ['--skip', name, '--single-back-file', name]),
      { '--skip': 'repeat', '--single-back-file': { key: 'singleBackFiles', value: 'list' } },
    )
    expect(option.skip).toEqual(values.length > 1 ? values : values[0])
    expect(option.singleBackFiles).toEqual(values.length ? values : undefined)
  }))
})

test('supports --flag=value including hyphenated values and rejects values on boolean flags', () => {
  const rules = { '--password': 'text', '--port': 'number', '--debug': { key: 'debug', value: true } } as const
  const { option } = parseDeployArgs<{ password?: string; port?: number }>(['--password=-secret-', '--port=2121'], rules)
  expect(option).toEqual({ password: '-secret-', port: 2121 })
  expect(() => parseDeployArgs(['--password='], rules)).toThrow('--password requires a value')
  expect(() => parseDeployArgs(['--debug=true'], rules)).toThrow('--debug does not take a value')
})

test('distinguishes a bare manifest flag from an explicitly empty filename', () => {
  const rules = { '--manifest': 'filename' } as const
  expect(parseDeployArgs(['--manifest'], rules).option).toEqual({ manifest: true })
  expect(() => parseDeployArgs(['--manifest='], rules)).toThrow('--manifest requires a value')
})
