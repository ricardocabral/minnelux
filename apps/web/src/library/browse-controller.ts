import type { AssetV1 } from './contract.ts'
import type { AssetRow, LibraryClient, LibraryOverview, ResultHandle } from './worker-contract.ts'
import type { Query } from '../search/contract.ts'

const pageSize = 48

type LibraryState =
  | { status: 'loading' }
  | { status: 'failed'; error: unknown }
  | { status: 'ready'; overview: LibraryOverview }

export type GalleryState =
  | { status: 'loading' }
  | { status: 'failed'; error: unknown }
  | { status: 'ready'; total: number; rows: readonly AssetRow[]; loadingMore?: boolean; pageError?: unknown }

export type ReadSelectedOriginal = (signal: AbortSignal) => Promise<Blob>

export type ViewerSelection = {
  position: number
  total: number
  title: string
  row?: AssetRow
  detail?: { status: 'ready'; asset: AssetV1; readOriginal: ReadSelectedOriginal } | { status: 'failed'; error: unknown }
  fromGallery: boolean
}

type BrowseSnapshot = { library: LibraryState; gallery: GalleryState; viewer?: ViewerSelection }
type GalleryQuery = { query: Query; title: string }
type GalleryRead = { abort: AbortController; title: string; result?: ResultHandle; viewerPosition?: number }
type SelectionRead = { abort: AbortController; result: ResultHandle; view: Omit<ViewerSelection, 'fromGallery'> }

export function createBrowseController(client: LibraryClient) {
  const listeners = new Set<() => void>()
  let snapshot: BrowseSnapshot = { library: { status: 'loading' }, gallery: { status: 'loading' } }
  let openRead: AbortController | undefined
  let requestedGallery: GalleryQuery | undefined
  let gallery: GalleryRead | undefined
  let selection: SelectionRead | undefined

  function update(change: Partial<Pick<BrowseSnapshot, 'library' | 'gallery'>>) {
    snapshot = {
      ...snapshot,
      ...change,
      viewer: selection && { ...selection.view, fromGallery: gallery?.result === selection.result },
    }
    for (const listener of listeners) listener()
  }

  function releaseIfUnused(result?: ResultHandle) {
    if (result && result !== gallery?.result && result !== selection?.result) {
      void client.release(result.handle).catch(() => {})
    }
  }

  function dropGallery() {
    const previous = gallery
    gallery = undefined
    previous?.abort.abort()
    releaseIfUnused(previous?.result)
  }

  function dropSelection() {
    const previous = selection
    selection = undefined
    previous?.abort.abort()
    releaseIfUnused(previous?.result)
  }

  function reset() {
    openRead?.abort()
    openRead = undefined
    dropGallery()
    dropSelection()
    update({ library: { status: 'loading' }, gallery: { status: 'loading' } })
  }

  async function open() {
    reset()
    const abort = new AbortController()
    openRead = abort
    try {
      const overview = await client.open(abort.signal)
      if (openRead !== abort) return
      update({ library: { status: 'ready', overview } })
      if (requestedGallery) void readGallery(requestedGallery, overview)
    } catch (error) {
      if (openRead === abort) update({ library: { status: 'failed', error } })
    }
  }

  async function readGallery({ query, title }: GalleryQuery, overview: LibraryOverview) {
    dropGallery()
    const read: GalleryRead = { abort: new AbortController(), title }
    gallery = read
    update({ gallery: { status: 'loading' } })
    try {
      const result = await client.query(query, read.abort.signal)
      if (gallery !== read) {
        releaseIfUnused(result)
        return
      }
      read.result = result
      if (result.revisionId !== overview.revisionId) throw new Error('stale')
      const rows = result.total ? await client.readRange(result.handle, 0, pageSize, read.abort.signal) : []
      if (gallery !== read) return
      if (result.total && !rows.length) throw new Error('missing')
      update({ gallery: { status: 'ready', total: result.total, rows } })
    } catch (error) {
      if (gallery !== read) return
      dropGallery()
      update({ gallery: { status: 'failed', error } })
    }
  }

  function setQuery(query: Query, title: string) {
    if (requestedGallery?.query === query) {
      requestedGallery.title = title
      if (gallery) gallery.title = title
      return
    }
    requestedGallery = { query, title }
    if (snapshot.library.status === 'ready') void readGallery(requestedGallery, snapshot.library.overview)
  }

  async function loadMore() {
    const read = gallery
    const result = read?.result
    const page = snapshot.gallery
    if (!read || !result || page.status !== 'ready' || page.loadingMore || page.rows.length >= page.total) return
    update({ gallery: { ...page, loadingMore: true, pageError: undefined } })
    try {
      const rows = await client.readRange(result.handle, page.rows.length, pageSize, read.abort.signal)
      if (gallery !== read) return
      if (!rows.length) throw new Error('missing')
      update({ gallery: { status: 'ready', total: page.total, rows: [...page.rows, ...rows] } })
    } catch (error) {
      if (gallery === read) update({ gallery: { ...page, pageError: error } })
    }
  }

  function select(position: number, result: ResultHandle, title: string) {
    if (!Number.isSafeInteger(position) || position < 0 || position >= result.total) return false
    const previous = selection
    if (previous?.result === result && previous.view.position === position) return false
    const page = snapshot.gallery
    const row = gallery?.result === result && page.status === 'ready' ? page.rows[position] : undefined
    const read: SelectionRead = {
      abort: new AbortController(),
      result,
      view: { position, title, row, total: result.total },
    }
    selection = read
    previous?.abort.abort()
    releaseIfUnused(previous?.result)
    update({})
    void readDetail()
    return true

    async function readOriginal(signal: AbortSignal) {
      const active = AbortSignal.any([signal, read.abort.signal])
      active.throwIfAborted()
      const blob = await client.readOriginal(result.handle, position, active)
      active.throwIfAborted()
      return blob
    }

    async function readDetail() {
      try {
        const asset = await client.readAsset(result.handle, position, read.abort.signal)
        if (selection !== read) return
        read.view.detail = { status: 'ready', asset, readOriginal }
      } catch (error) {
        if (selection !== read) return
        read.view.detail = { status: 'failed', error }
      }
      update({})
    }
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    getSnapshot: () => snapshot,
    open,
    reset,
    setQuery,
    loadMore,
    openViewer(position: number) {
      const page = snapshot.gallery
      if (page.status !== 'ready' || !page.rows[position] || !gallery?.result) return false
      return select(position, gallery.result, gallery.title)
    },
    stepViewer(position: number) {
      if (selection) select(position, selection.result, selection.view.title)
    },
    resumeViewer() {
      if (gallery?.result && gallery.viewerPosition !== undefined) {
        return select(gallery.viewerPosition, gallery.result, gallery.title)
      }
      return false
    },
    closeViewer() {
      if (!selection) return
      if (gallery?.result === selection.result) gallery.viewerPosition = selection.view.position
      dropSelection()
      update({})
    },
  }
}
