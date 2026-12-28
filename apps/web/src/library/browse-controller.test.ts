import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { buildPostings } from '../search/search.ts'
import { createBrowseController } from './browse-controller.ts'
import type { AssetV1, LibraryRepository, PinnedLibrary } from './contract.ts'
import { connectLibraryClient } from './worker-client.ts'
import type { LibraryReply, LibraryRequest } from './worker-contract.ts'
import { serveLibrary } from './worker-service.ts'

const assets = Array.from({ length: 52 }, (_, index): AssetV1 => ({
  id: `photo-${index}`, filename: `Photo ${index}.jpg`, mediaKind: 'photo',
  addedAt: new Date(Date.UTC(2025, 0, 52 - index)).toISOString(),
  metadata: { title: `Photo ${index}` }, previews: [], tagIds: [],
  original: { kind: 'original', root: 'library', key: `photo-${index}.jpg`, mimeType: 'image/jpeg', byteLength: 10 },
}))
const pin: PinnedLibrary = {
  revisionId: 'same-revision', baseToken: 'base', catalog: { version: 1, assets: assets.toReversed(), tags: [] },
}
const postings = buildPostings(pin.catalog)
const original = (assetId: string) => new Blob([assetId], { type: 'image/jpeg' })

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(resume => { resolve = resume })
  return { promise, resolve }
}

function connect(t: TestContext, overrides: Partial<LibraryRepository> = {}) {
  const { port1, port2 } = new MessageChannel()
  const client = connectLibraryClient(port1, 'test')
  const browse = createBrowseController(client)
  const requests: LibraryRequest[] = []
  const hooks: {
    handle?: (request: LibraryRequest, run: () => Promise<void>) => void
    rewrite?: (reply: LibraryReply) => LibraryReply
    queued?: (reply: LibraryReply) => void
    delivered?: (reply: LibraryReply) => void
  } = {}
  const repository: LibraryRepository = {
    async open() { return pin },
    async loadIndex(_pin, kind) { return { status: 'ready', value: postings[kind] } },
    async readOriginal(_pin, id) { return original(id) },
    async readPreview() { return undefined },
    async publish() { return { status: 'unchanged', revisionId: pin.revisionId } },
    ...overrides,
  }
  const serve = serveLibrary('test', repository, true, reply => {
    const outgoing = hooks.rewrite?.(reply) ?? reply
    port2.postMessage(outgoing)
    hooks.queued?.(outgoing)
  })
  port2.addEventListener('message', ({ data: request }: MessageEvent<LibraryRequest>) => {
    requests.push(request)
    if (hooks.handle) hooks.handle(request, () => serve(request))
    else void serve(request)
  })
  port2.start()
  port1.addEventListener('message', ({ data: reply }: MessageEvent<LibraryReply>) => hooks.delivered?.(reply))
  t.after(() => {
    browse.reset()
    client.close()
    port1.close()
    port2.close()
  })

  type Snapshot = ReturnType<typeof browse.getSnapshot>
  function when(predicate: (snapshot: Snapshot) => boolean) {
    return new Promise<Snapshot>(resolve => {
      function check() {
        const snapshot = browse.getSnapshot()
        if (!predicate(snapshot)) return
        unsubscribe()
        resolve(snapshot)
      }
      const unsubscribe = browse.subscribe(check)
      check()
    })
  }

  function handleOfLatestQuery() {
    const query = requests.findLast(request => request.operation === 'query')
    assert.ok(query)
    return query.requestId
  }

  function released(handle: string) {
    return requests.filter(request => request.operation === 'release' && request.input.handle === handle).length
  }

  async function openGallery() {
    browse.setQuery({}, 'All Media')
    await browse.open()
    await when(({ gallery }) => gallery.status === 'ready')
    return handleOfLatestQuery()
  }

  async function detail() {
    const { viewer } = await when(({ viewer }) => viewer?.detail?.status === 'ready')
    assert.ok(viewer?.detail?.status === 'ready')
    return viewer.detail
  }

  return { browse, client, requests, hooks, when, handleOfLatestQuery, released, openGallery, detail }
}

test('rapid queries cancel a delayed index read and a query whose reply is already queued', { timeout: 5_000 }, async t => {
  const indexStarted = deferred<AbortSignal>()
  const finishIndex = deferred<void>()
  const indexAborted = deferred<void>()
  const { browse, client, hooks, requests, when } = connect(t, {
    async loadIndex(_pin, kind, signal) {
      if (kind === 'text') {
        assert.ok(signal)
        signal.addEventListener('abort', () => indexAborted.resolve(), { once: true })
        indexStarted.resolve(signal)
        await finishIndex.promise
      }
      return { status: 'ready', value: postings[kind] }
    },
  })
  await browse.open()
  browse.setQuery({ text: 'photo' }, 'Search results')
  await indexStarted.promise

  let canceledHandle: string | undefined
  hooks.queued = reply => {
    if (reply.operation !== 'query' || reply.status !== 'ok') return
    hooks.queued = undefined
    canceledHandle = reply.value.handle
    browse.setQuery({ mediaKind: 'video' }, 'Videos')
  }
  browse.setQuery({ mediaKind: 'photo' }, 'Photos')
  await indexAborted.promise
  finishIndex.resolve()
  const { gallery } = await when(({ gallery }) => gallery.status === 'ready')
  assert.equal(gallery.status === 'ready' && gallery.total, 0)
  assert.ok(canceledHandle)
  assert.ok(requests.some(request => request.operation === 'cancel' && request.input.requestId === canceledHandle))
  await assert.rejects(client.readRange(canceledHandle, 0, 1), { code: 'result-expired' })
})

test('releases an already resolved stale query and ignores an already resolved stale page', { timeout: 5_000 }, async t => {
  const { browse, client, hooks, when, released, openGallery } = connect(t)
  let staleQueryHandle: string | undefined
  hooks.delivered = reply => {
    if (reply.operation !== 'query' || reply.status !== 'ok') return
    hooks.delivered = undefined
    staleQueryHandle = reply.value.handle
    browse.setQuery({ mediaKind: 'video' }, 'Videos')
  }
  await openGallery()
  assert.ok(staleQueryHandle)
  await assert.rejects(client.readRange(staleQueryHandle, 0, 1), { code: 'result-expired' })
  assert.equal(released(staleQueryHandle), 1)
  const first = browse.getSnapshot().gallery
  assert.equal(first.status === 'ready' && first.total, 0)

  browse.setQuery({}, 'All Media')
  await when(({ gallery }) => gallery.status === 'ready' && gallery.rows.length === 48)
  hooks.delivered = reply => {
    if (reply.operation !== 'readRange' || reply.status !== 'ok') return
    hooks.delivered = undefined
    browse.setQuery({ mediaKind: 'video' }, 'Videos')
  }
  await browse.loadMore()
  const { gallery } = await when(({ gallery }) => gallery.status === 'ready')
  assert.equal(gallery.status === 'ready' && gallery.total, 0)
})

test('releases the result when the first page fails and allows pagination to retry', { timeout: 5_000 }, async t => {
  const { browse, client, hooks, when, handleOfLatestQuery, released } = connect(t)
  function failNextPage() {
    hooks.rewrite = reply => {
      if (reply.operation !== 'readRange') return reply
      hooks.rewrite = undefined
      return { ...reply, status: 'error', code: 'storage' }
    }
  }
  failNextPage()
  browse.setQuery({}, 'All Media')
  await browse.open()
  const first = await when(({ gallery }) => gallery.status === 'failed')
  assert.equal(first.gallery.status === 'failed' && (first.gallery.error as Error).message, 'storage')
  const failed = handleOfLatestQuery()
  await assert.rejects(client.readRange(failed, 0, 1), { code: 'result-expired' })
  assert.equal(released(failed), 1)

  browse.setQuery({ mediaKind: 'photo' }, 'Photos')
  await when(({ gallery }) => gallery.status === 'ready')
  failNextPage()
  await browse.loadMore()
  const page = browse.getSnapshot().gallery
  assert.equal(page.status === 'ready' && (page.pageError as Error).message, 'storage')
  assert.equal(page.status === 'ready' && page.rows.length, 48)
  await browse.loadMore()
  const retried = browse.getSnapshot().gallery
  assert.equal(retried.status === 'ready' && retried.rows.length, 52)
  assert.equal(retried.status === 'ready' && retried.pageError, undefined)
})

test('keeps the viewer order and title through replacement results and releases its handle on close', { timeout: 5_000 }, async t => {
  const { browse, client, requests, when, released, openGallery, detail } = connect(t, {
    async loadIndex() { return { status: 'repairable', reason: 'corrupt' } },
  })
  const handle = await openGallery()
  assert.ok(browse.openViewer(47))
  assert.equal((await detail()).asset.id, 'photo-47')

  browse.setQuery({ text: 'photo' }, 'Search results')
  const failed = await when(({ gallery }) => gallery.status === 'failed')
  assert.equal(failed.gallery.status === 'failed' && (failed.gallery.error as Error).message, 'index-corrupt')
  browse.setQuery({ mediaKind: 'video' }, 'Videos')
  await when(({ gallery }) => gallery.status === 'ready' && gallery.total === 0)
  browse.setQuery({ mediaKind: 'photo' }, 'Photos')
  await when(({ gallery }) => gallery.status === 'ready' && gallery.total === 52)
  assert.equal(released(handle), 0)

  const beforeStep = requests.length
  browse.stepViewer(48)
  const next = await detail()
  assert.equal(next.asset.id, 'photo-48')
  assert.deepEqual(requests.slice(beforeStep).map(request => request.operation), ['readAsset'])
  assert.equal(await (await next.readOriginal(new AbortController().signal)).text(), 'photo-48')
  const { viewer } = browse.getSnapshot()
  assert.equal(viewer?.title, 'All Media')
  assert.equal(viewer?.total, 52)
  assert.equal(viewer?.fromGallery, false)

  browse.closeViewer()
  await assert.rejects(client.readRange(handle, 0, 1), { code: 'result-expired' })
  assert.equal(released(handle), 1)
  const current = browse.getSnapshot().gallery
  assert.equal(current.status === 'ready' && current.rows.length, 48)
})

test('rejects resolved details and originals when the selection steps from A to B and back to A', { timeout: 5_000 }, async t => {
  const { browse, hooks, openGallery, detail } = connect(t)
  await openGallery()
  const held = deferred<() => Promise<void>>()
  let bounced = false
  hooks.handle = (request, run) => {
    if (bounced && request.operation === 'readAsset' && request.input.position === 0) held.resolve(run)
    else void run()
  }
  hooks.delivered = reply => {
    if (reply.operation !== 'readAsset' || reply.status !== 'ok') return
    hooks.delivered = undefined
    bounced = true
    browse.stepViewer(1)
    browse.stepViewer(0)
  }
  browse.openViewer(0)
  const finishDetail = await held.promise
  assert.equal(browse.getSnapshot().viewer?.position, 0)
  assert.equal(browse.getSnapshot().viewer?.detail, undefined)
  hooks.handle = undefined
  await finishDetail()

  const a = await detail()
  hooks.delivered = reply => {
    if (reply.operation !== 'readOriginal' || reply.status !== 'ok') return
    hooks.delivered = undefined
    browse.stepViewer(1)
    browse.stepViewer(0)
  }
  await assert.rejects(a.readOriginal(new AbortController().signal), { name: 'AbortError' })
  await assert.rejects(a.readOriginal(new AbortController().signal), { name: 'AbortError' })
  const fresh = await detail()
  assert.equal(fresh.asset.id, 'photo-0')
  assert.equal(await (await fresh.readOriginal(new AbortController().signal)).text(), 'photo-0')
})

test('reopening the same revision invalidates the previous selection and pending reads', { timeout: 5_000 }, async t => {
  const originalStarted = deferred<void>()
  const finishOriginal = deferred<void>()
  const { browse, client, openGallery, detail, when } = connect(t, {
    async readOriginal(_pin, id) {
      originalStarted.resolve()
      await finishOriginal.promise
      return original(id)
    },
  })
  const handle = await openGallery()
  for (const position of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, pin.catalog.assets.length]) {
    await assert.rejects(client.readAsset(handle, position), { code: 'invalid-position' })
    await assert.rejects(client.readOriginal(handle, position), { code: 'invalid-position' })
  }

  browse.openViewer(0)
  const a = await detail()
  const pending = a.readOriginal(new AbortController().signal)
  const aborted = assert.rejects(pending, { name: 'AbortError' })
  const rawRead = client.readOriginal(handle, 0)
  const obsolete = assert.rejects(rawRead, { code: 'aborted' })
  await originalStarted.promise
  const reopened = browse.open()
  assert.equal(browse.getSnapshot().viewer, undefined)
  assert.equal(browse.getSnapshot().gallery.status, 'loading')
  await aborted
  await reopened
  finishOriginal.resolve()
  await obsolete
  await assert.rejects(a.readOriginal(new AbortController().signal), { name: 'AbortError' })
  await assert.rejects(client.readRange(handle, 0, 1), { code: 'result-expired' })
  await when(({ gallery }) => gallery.status === 'ready')
  assert.ok(browse.openViewer(0))
  assert.equal((await detail()).asset.id, 'photo-0')
})
