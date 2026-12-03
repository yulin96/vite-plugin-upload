import fc from 'fast-check'
import { expect, test } from 'vitest'
import { createUploadQueue, isHtmlFile } from './upload-queue'

test('waits for every asset before releasing HTML', async () => {
  const queue = createUploadQueue(['index.html', 'a.js', 'b.js'], isHtmlFile)
  expect(await queue.next()).toBe('a.js')
  expect(await queue.next()).toBe('b.js')
  const entry = queue.next()
  queue.complete('b.js', true)
  queue.complete('a.js', true)
  expect(await entry).toBe('index.html')
  expect(await queue.next()).toBeUndefined()
  expect(queue.skippedEntries()).toEqual([])
})

test.each([true, false])('retains skipped HTML when preparationFailed=%s', async (preparationFailed) => {
  const queue = createUploadQueue(['index.html', 'a.js', 'pages/entry.HTML'], isHtmlFile, preparationFailed)
  expect(await queue.next()).toBe('a.js')
  queue.complete('a.js', false)
  expect(await queue.next()).toBeUndefined()
  expect(queue.skippedEntries()).toEqual(['index.html', 'pages/entry.HTML'])
})

test('supports HTML-only output and recognizes htm entries', async () => {
  const queue = createUploadQueue(['index.htm'], isHtmlFile)
  expect(await queue.next()).toBe('index.htm')
  queue.complete('index.htm', true)
  expect(await queue.next()).toBeUndefined()
})

test('generated schedules respect the asset barrier and account for every task once', async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.record({ entry: fc.boolean(), success: fc.boolean() }), { maxLength: 20 }),
    fc.boolean(),
    fc.integer({ min: 1, max: 6 }),
    fc.scheduler(),
    async (inputs, preparationFailed, workers, scheduler) => {
      const tasks = inputs.map((input, index) => ({ ...input, index }))
      const assets = tasks.filter(({ entry }) => !entry)
      const entries = tasks.filter(({ entry }) => entry)
      const queue = createUploadQueue(tasks, ({ entry }) => entry, preparationFailed)
      const completedAssets = new Set<number>()
      const started: number[] = []
      const blocked = preparationFailed || assets.some(({ success }) => !success)
      await scheduler.waitFor(Promise.all(Array.from({ length: workers }, async () => {
        for (let task = await queue.next(); task; task = await queue.next()) {
          started.push(task.index)
          if (task.entry) {
            expect(completedAssets.size).toBe(assets.length)
            expect(blocked).toBe(false)
          }
          await scheduler.schedule(Promise.resolve(), String(task.index))
          if (!task.entry) completedAssets.add(task.index)
          queue.complete(task, task.success)
        }
      })))
      expect(queue.skippedEntries()).toEqual(blocked ? entries : [])
      expect(started.sort((a, b) => a - b)).toEqual((blocked ? assets : tasks).map(({ index }) => index))
    },
  ))
})
