import { FileType, type Client, type FileInfo } from 'basic-ftp'
import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { Writable } from 'node:stream'
import type { UploadCandidate } from '../shared/upload-batch'
import type { FtpWrite } from './transfer'
import { normalizeRemotePath } from './utils/file'

export const stateFile = '.vite-upload.json'
const stateFormat = 'vite-plugin-upload/1'
const maxStateBytes = 16 * 1024 * 1024

// Store opaque path/content pairs, not a list of potentially public file names.
const fingerprint = (file: string, md5: string) =>
  createHash('sha256').update(file).update('\0').update(md5).digest('hex')

async function readState(client: Client, path: string, listedSize: number) {
  const chunks: Buffer[] = []
  let size = 0
  await client.downloadTo(new Writable({
    write(chunk: Buffer, _, done) {
      size += chunk.length
      if (size > maxStateBytes) return done(new Error('FTP incremental state is too large'))
      chunks.push(chunk)
      done()
    },
  }), path)
  // An interrupted direct write can leave a zero-byte snapshot. Confirm it in both LIST and RETR.
  if (listedSize === 0 && size === 0) return new Set<string>()
  const raw = Buffer.concat(chunks).toString('utf8')
  let state
  try { state = JSON.parse(raw) }
  catch {
    // Accept a truncated snapshot, but don't replace an unrelated file.
    const prefix = `{"format":"${stateFormat}",`
    if (raw.startsWith(prefix)) return new Set<string>()
    throw new Error(`Unrecognized FTP state file: ${path}`)
  }
  if (state?.format !== stateFormat) throw new Error(`Unrecognized FTP state file: ${path}`)
  if (!Array.isArray(state.files) || !state.files.every((s: unknown) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s))) {
    return new Set<string>()
  }
  return new Set<string>(state.files)
}

export async function planFtpUpload(
  client: Client, dir: string, files: UploadCandidate[], incremental: boolean, write: FtpWrite,
) {
  const path = normalizeRemotePath(dir, stateFile)
  // SIZE 550 can also mean access denied. Inspect the directory before any write,
  // including a forced deployment that must invalidate a previous snapshot.
  const root = await client.list()
  const state = root.find((entry) => entry.name.toLowerCase() === stateFile)
  if (!state) {
    // Some servers hide dotfiles from listings even when SIZE can see them.
    const size = await client.size(path).catch((error: unknown) => {
      const code = (error as { code?: number })?.code
      if (code !== 550 && code !== 500 && code !== 502 && code !== 504) throw error
    })
    if (size !== undefined) throw new Error(`FTP directory listing hides the state file: ${path}`)
  }
  if (state && (state.name !== stateFile || state.type !== FileType.File || state.size > maxStateBytes)) {
    throw new Error(`Invalid FTP state file: ${path}`)
  }
  const previous = state ? await readState(client, path, state.size) : new Set<string>()
  const next: string[] = []
  const dirs = new Map<string, Map<string, FileInfo>>()
  const index = (entries: FileInfo[]) => new Map(entries.map((entry) => [entry.name, entry]))
  dirs.set(dir, index(root))

  for (const file of files) {
    if (!incremental || file.error || !file.md5) continue
    const id = fingerprint(file.relativeFilePath, file.md5)
    next.push(id)
    if (!previous.has(id)) continue
    const parent = posix.dirname(file.name)
    let entries = dirs.get(parent)
    if (!entries) {
      try { entries = index(await client.list(parent)) }
      catch (error) {
        if ((error as { code?: number }).code !== 550) throw error
        entries = new Map()
      }
      dirs.set(parent, entries)
    }
    const entry = entries.get(posix.basename(file.name))
    if (entry?.type === FileType.File && entry.size === file.size &&
      !(entry.modifiedAt && state?.modifiedAt && entry.modifiedAt > state.modifiedAt)) file.skipped = true
  }

  const changed = files.filter((file) => !file.skipped)
  const encode = (ids: string[]) => Buffer.from(JSON.stringify({ format: stateFormat, files: ids }))
  const snapshot = incremental && (changed.length || previous.size !== next.length) ? encode(next) : undefined
  if (snapshot && snapshot.length > maxStateBytes) throw new Error('FTP incremental state is too large')
  return {
    changed,
    listing: root.filter((entry) => entry !== state),
    // An interrupted transfer must not leave a valid old snapshot on the server.
    async invalidate() { if (state && changed.length) await write(encode([]), path) },
    async commit() { if (snapshot) await write(snapshot, path) },
  }
}
