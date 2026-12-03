export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export const mapWithConcurrency = async <T, R>(
  values: readonly T[], concurrency: number, map: (value: T, index: number) => Promise<R>,
): Promise<R[]> => {
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error('concurrency must be >= 1')
  const results: R[] = new Array(values.length)
  let current = 0, failed = false, failure: unknown
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    while (!failed && current < values.length) {
      const index = current++
      try { results[index] = await map(values[index], index) }
      catch (error) { if (!failed) failure = error; failed = true }
    }
  }))
  if (failed) throw failure
  return results
}

export const retryAsync = async <T>(
  maxAttempts: number, delayMs: number, run: (attempt: number) => Promise<T>,
  onRetry?: (error: unknown, attempt: number, waitMs: number) => void,
): Promise<{ value: T; retries: number }> => {
  for (let attempt = 1; ; attempt++) {
    try { return { value: await run(attempt), retries: attempt - 1 } }
    catch (error) {
      if (attempt >= maxAttempts) throw error
      const waitMs = delayMs * attempt
      onRetry?.(error, attempt, waitMs)
      await sleep(waitMs)
    }
  }
}
