import type { Client } from 'basic-ftp'
import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { posix } from 'node:path'
import { Readable } from 'node:stream'
import { sleep } from '../shared/concurrency'
import type { BaseOption, FtpConnectConfig } from './types'

export type FtpWrite = (source: string | Buffer, target: string) => Promise<void>

const chunkSize = 32 * 1024
async function* paced(source: string | Buffer) {
  const input = typeof source === 'string' ? createReadStream(source, { highWaterMark: chunkSize }) : [source]
  for await (const bytes of input) {
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      yield bytes.subarray(offset, offset + chunkSize)
      await sleep(8)
    }
  }
  // Let buffered data drain before closing the FTP data connection.
  await sleep(350)
}

export function isTransferError(error: unknown) {
  const cause = error as { code?: string | number; message?: string } | undefined
  return ['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'EFTPSIZE', '425', '426'].includes(String(cause?.code))
    || Boolean(cause?.message?.endsWith('(data socket)'))
}

// Share the fallback only among workers on this destination. A worker uses one
// temporary name per directory, including when it reconnects after a reset.
export function createFtpTransfer(mode: BaseOption['transferMode']) {
  let throttled = mode === 'stable'
  let queue = Promise.resolve()
  const names = new WeakMap<Client, string>()

  const interrupted = new Set<string>()
  const upload = async (client: Client, source: string | Buffer, target: string, size?: number, directory = posix.dirname(target)) => {
    const original = () => typeof source === 'string' ? source : Readable.from([source])
    if (mode === 'direct') {
      await client.uploadFrom(original(), target)
      return
    }
    const name = names.get(client) ?? `vite-${randomUUID()}.part`
    names.set(client, name)
    const temporary = posix.join(posix.dirname(target), name)
    const absolute = posix.join(directory, name)
    const send = async () => {
      const expected = size ?? (typeof source === 'string' ? (await stat(source)).size : source.length)
      const data = throttled ? Readable.from(paced(source)) : original()
      try {
        await client.uploadFrom(data, temporary)
        const actual = await client.size(temporary)
        if (actual !== expected) {
          throw Object.assign(new Error(`Incomplete FTP upload of ${target}: ${actual}/${expected} bytes`), { code: 'EFTPSIZE' })
        }
        await client.rename(temporary, target)
        interrupted.delete(absolute)
      } catch (error) {
        if (isTransferError(error)) throttled = true
        interrupted.add(absolute)
        throw error
      }
    }
    if (!throttled) return send()
    const pending = queue.then(send)
    queue = pending.catch(() => {})
    return pending
  }

  // Only remove our own outstanding paths, after all workers have stopped.
  // A lost reply to RNTO can also mean the temporary file is already gone.
  const cleanup = async (client: Client, config: FtpConnectConfig) => {
    if (!interrupted.size) return
    try {
      if (client.closed) await client.access(config)
      for (const path of interrupted) await client.remove(path, true)
    } catch { /* Best effort. Preserve the original deployment error. */ }
  }
  return { upload, cleanup }
}
