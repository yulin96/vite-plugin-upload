export const escapeAttr = (value: string) => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
export const manifestMeta = (url: string) => `<meta name="vite-plugin-upload-manifest" content="${escapeAttr(url)}">`

// Skip comments, raw text and quoted values without reserializing the HTML.
const tags = /<!--[\s\S]*?-->|<(script|style|title|textarea)(?=[\s>])(?:[^"'<>]|"[^"]*"|'[^']*')*>[\s\S]*?<\/\1\s*>|<([a-z][\w:.-]*)(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi
const attributes = /"[^"]*"|'[^']*'|\s(name)\s*=\s*(?:"vite-plugin-upload-manifest"|'vite-plugin-upload-manifest'|vite-plugin-upload-manifest(?=[\s/>]))/gi

function* manifestTags(html: string) {
  for (const match of html.matchAll(tags)) {
    const tag = match[2]?.toLowerCase()
    if (tag === 'head') yield { tag, match }
    if (tag === 'meta') {
      for (const attr of match[0].matchAll(attributes)) {
        if (attr[1]) { yield { tag, match }; break }
      }
    }
  }
}

export function hasManifestMeta(html: string): boolean {
  if (!/vite-plugin-upload-manifest/i.test(html)) return false
  for (const { tag } of manifestTags(html)) if (tag === 'meta') return true
  return false
}

export function injectManifestMeta(html: string, url: string): string | undefined {
  const meta = manifestMeta(url)
  let head: RegExpExecArray | undefined, offset = 0, updated = ''
  for (const { tag, match } of manifestTags(html)) {
    if (tag === 'head') { head ??= match; continue }
    updated += html.slice(offset, match.index) + (offset ? '' : meta)
    offset = match.index + match[0].length
  }
  if (offset) return updated + html.slice(offset)
  if (!head) return undefined

  const nl = html.includes('\r\n') ? '\r\n' : '\n'
  const lead = html.slice(0, head.index).match(/[ \t]*$/)?.[0] ?? ''
  const end = head.index + head[0].length
  const rest = html.slice(end).replace(/^[ \t]*(?:\r?\n)?/, '')
  return `${html.slice(0, end)}${nl}${lead}${lead.includes('\t') ? '\t' : '  '}${meta}${nl}${nl}${rest}`
}
