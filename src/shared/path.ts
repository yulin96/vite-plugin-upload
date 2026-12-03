export const normalizeSlash = (v: string): string => v.replaceAll('\\', '/')

export const normalizePathSegments = (...values: Array<string | undefined>): string =>
  values
    .filter((v): v is string => Boolean(v))
    .flatMap((v) => normalizeSlash(v).split('/'))
    .filter(Boolean)
    .join('/')

export const ensureTrailingSlash = (v: string): string => (v && !v.endsWith('/') ? `${v}/` : v)

export const normalizeUrlLikeBase = (base: string): string => {
  const s = normalizeSlash(base.trim())
  const m = s.match(/^([a-zA-Z][a-zA-Z\d+.-]*:\/\/[^/]+|\/\/[^/]+)(.*)$/)
  const prefix = m ? m[1] : s.startsWith('/') ? '/' : ''
  const p = normalizePathSegments(m ? m[2] : s)
  return !prefix ? p : !p ? prefix : prefix === '/' ? `/${p}` : `${prefix}/${p}`
}

export const formatTimestamp = (d = new Date()): string => {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

export const compareCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
export const toError = (err: unknown): Error => (err instanceof Error ? err : new Error(String(err)))
