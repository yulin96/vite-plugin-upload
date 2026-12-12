export const isHtmlFile = (name: string): boolean => /\.html?$/i.test(name)

export const createUploadQueue = <T>(tasks: T[], isEntry: (task: T) => boolean, preparationFailed = false) => {
  const assets: T[] = [], entries: T[] = []
  for (const task of tasks) (isEntry(task) ? entries : assets).push(task)
  let assetIndex = 0, entryIndex = 0, pending = assets.length, failed = preparationFailed
  let done!: () => void
  const ready = new Promise<void>((r) => { done = r })
  if (pending === 0) done()

  return {
    maxWorkers: Math.max(assets.length, preparationFailed ? 0 : entries.length),
    async next(): Promise<T | undefined> {
      if (assetIndex < assets.length) return assets[assetIndex++]
      await ready
      return failed ? undefined : entries[entryIndex++]
    },
    complete(task: T, success: boolean) {
      if (isEntry(task)) return
      if (!success) failed = true
      if (--pending === 0) done()
    },
    skippedEntries: () => (failed ? entries : []),
  }
}
