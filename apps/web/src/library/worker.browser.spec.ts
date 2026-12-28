import { expect, test } from '@playwright/test'
import { libraryProtocolVersion } from './worker-contract.ts'

test('starts a native module worker and reads a result by position', async ({ page }) => {
  await page.goto('/')
  const started = page.waitForEvent('worker')
  await page.getByRole('button', { name: 'Open sample library' }).click()
  const workerUrl = (await started).url()

  const result = await page.evaluate(async ({ url, version }) => {
    const worker = new Worker(url, { type: 'module' })
    const envelope = { version, sessionId: 'native-worker-test' }
    function request<T>(operation: string, input: unknown, requestId: string) {
      return new Promise<T>((resolve) => {
        function receive({ data }: MessageEvent<T & { requestId: string }>) {
          if (data.requestId !== requestId) return
          worker.removeEventListener('message', receive)
          resolve(data)
        }
        worker.addEventListener('message', receive)
        worker.postMessage({ ...envelope, operation, input, requestId })
      })
    }

    try {
      worker.postMessage({ kind: 'start', version: version - 1, sessionId: 'old-protocol', source: { kind: 'sample' } })
      worker.postMessage({ kind: 'start', ...envelope, source: null })
      worker.postMessage({ kind: 'start', ...envelope, source: { kind: 'sample' } })
      await request('open', null, 'open')
      const query = await request<{ value: { handle: string; total: number } }>('query', {}, 'query')
      const { handle, total } = query.value
      const row = await request<{ value: [{ id: string }] }>('readRange', { handle, offset: 0, limit: 1 }, 'row')
      const asset = await request<{ value: { id: string } }>('readAsset', { handle, position: 0 }, 'asset')
      return { total, rowId: row.value[0].id, assetId: asset.value.id }
    } finally {
      worker.terminate()
    }
  }, { url: workerUrl, version: libraryProtocolVersion })

  expect(result.total).toBeGreaterThan(0)
  expect(result.rowId).toBeTruthy()
  expect(result.assetId).toBe(result.rowId)
})
