import fc from 'fast-check'
import { stripVTControlCharacters } from 'node:util'
import { expect, test } from 'vitest'
import { renderPanel } from './terminal'

test('wraps preserved panel values instead of truncating them', () => {
  const value = 'https://events.example.com/a/very/long/deployment/path/index.html'
  const output = renderPanel('部署完成', [{ label: '访问:', value, preserveValue: true }], 'success', undefined, 40)

  expect(output.split('\n')).toHaveLength(4)
  expect(output).not.toContain('…')
  expect(output).toContain('https://events.example.com/a/v')
  expect(output).toContain('.html')
})

test('keeps non-wrapping panel values on one physical line', () => {
  const value = 'https://events.example.com/a/very/long/deployment/path/oss-manifest.json'
  const output = renderPanel(
    '部署完成',
    [{ label: '清单:', value, preserveValue: true, wrapValue: false }],
    'success',
    undefined,
    40,
  )

  expect(output.split('\n')).toHaveLength(2)
  expect(output).toContain(value)
})

test('does not add trailing spaces to panel rows', () => {
  const output = renderPanel('部署完成', [{ label: '结果:', value: '10/10 全部成功' }])

  expect(output.split('\n').every((line) => !line.endsWith(' '))).toBe(true)
})

test('terminal panels align labels and preserve a complete manifest URL at any width', () => {
  fc.assert(fc.property(
    fc.integer({ min: 12, max: 200 }),
    fc.array(fc.constantFrom('项目', 'path', 'x', 'a%20b'), { minLength: 1, maxLength: 50 }),
    fc.constantFrom(':', '：', ':  '),
    (width, segments, colon) => {
      const url = `https://cdn.example.com/${segments.join('/')}/oss-manifest.json`
      const lines = stripVTControlCharacters(renderPanel('部署完成', [
        { label: `结果${colon}`, value: '1/1' },
        { label: `部署清单${colon}`, value: url, preserveValue: true, wrapValue: false },
      ], 'success', undefined, width)).split('\n')
      expect(lines).toEqual(['部署完成', '  结果      1/1', `  部署清单  ${url}`])
    },
  ))
})
