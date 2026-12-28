import { queryCatalog, searchTerms } from '../search/search.ts'
import type { PostingsV1 } from '../search/contract.ts'
import { resolveAlbumCover } from './catalog.ts'
import type { AssetV1, LibraryRepository, PinnedLibrary } from './contract.ts'
import {
  libraryProtocolVersion,
  type LibraryReply,
  type LibraryRequest,
} from './worker-contract.ts'

function failure(code: string) {
  return Object.assign(new Error(code), { code })
}

export function serveLibrary(
  sessionId: string,
  repository: LibraryRepository,
  canWrite: boolean,
  reply: (data: LibraryReply) => void,
) {
  let openAttempt = 0
  let current: PinnedLibrary | undefined
  let assets = new Map<string, AssetV1>()
  const postings = new Map<'text' | 'tags', PostingsV1>()
  const results = new Map<string, string[]>()
  const running = new Map<string, AbortController>()

  async function run(request: Exclude<LibraryRequest, { operation: 'cancel' }>, signal: AbortSignal) {
    if (request.operation === 'open') {
      const attempt = ++openAttempt
      current = undefined
      assets.clear()
      postings.clear()
      results.clear()
      const pin = await repository.open(signal)
      signal.throwIfAborted()
      if (attempt !== openAttempt) throw failure('aborted')
      current = pin
      assets = new Map(pin.catalog.assets.map(asset => [asset.id, asset]))
      return { revisionId: pin.revisionId, baseToken: pin.baseToken, tags: pin.catalog.tags, canWrite }
    }

    if (!current) throw failure('library-not-open')
    const pin = current
    const attempt = openAttempt

    function requireCurrent() {
      signal.throwIfAborted()
      if (attempt !== openAttempt) throw failure('aborted')
    }

    async function load(kind: 'text' | 'tags') {
      const cached = postings.get(kind)
      if (cached) return cached
      const result = await repository.loadIndex(pin, kind, signal)
      requireCurrent()
      if (result.status === 'repairable') throw failure('index-' + result.reason)
      postings.set(kind, result.value)
      return result.value
    }

    switch (request.operation) {
      case 'query': {
        const query = request.input
        const hasText = searchTerms(query.text ?? '').size > 0
        const [text, tags] = await Promise.all([
          hasText ? load('text') : undefined,
          hasText || query.tagIds?.length ? load('tags') : undefined,
        ])
        requireCurrent()
        const { ids, total } = queryCatalog(pin.catalog, query, { text, tags })
        const handle = request.requestId
        results.set(handle, ids)
        return { handle, total, revisionId: pin.revisionId }
      }
      case 'readRange': {
        const { handle, offset, limit } = request.input
        const ids = results.get(handle)
        if (!ids) throw failure('result-expired')
        if (!Number.isSafeInteger(offset) || offset < 0 ||
          !Number.isSafeInteger(limit) || limit < 1 || limit > 128) throw failure('invalid-range')
        return ids.slice(offset, offset + limit).map((id) => {
          const asset = assets.get(id)
          if (!asset) throw failure('asset-missing')
          return {
            id, filename: asset.filename, mediaKind: asset.mediaKind, addedAt: asset.addedAt,
            tagIds: asset.tagIds, title: asset.metadata.title, capturedAt: asset.metadata.capturedAt,
            hasPreview: Boolean(asset.previews.length),
          }
        })
      }
      case 'readAsset':
      case 'readOriginal': {
        const { position, handle } = request.input
        const ids = results.get(handle)
        if (!ids) throw failure('result-expired')
        if (!Number.isSafeInteger(position) || position < 0 || position >= ids.length) throw failure('invalid-position')
        const assetId = ids[position]!
        const asset = assets.get(assetId)
        if (!asset) throw failure('asset-missing')
        if (request.operation === 'readAsset') return asset
        const blob = await repository.readOriginal(pin, assetId, signal)
        requireCurrent()
        if (results.get(handle) !== ids) throw failure('result-expired')
        return blob
      }
      case 'readPreview': {
        const blob = await repository.readPreview(pin, request.input.assetId, signal)
        requireCurrent()
        return blob
      }
      case 'readAlbumCover': {
        const asset = resolveAlbumCover(pin.catalog, request.input.tagId)
        if (!asset) return undefined
        const blob = await repository.readPreview(pin, asset.id, signal)
        requireCurrent()
        return blob
      }
      case 'release':
        results.delete(request.input.handle)
        return undefined
      case 'publish':
        if (!canWrite) return { status: 'failed', code: 'denied' }
        return repository.publish(request.input.intent, { mode: request.input.mode, signal })
    }
  }

  return async (request: LibraryRequest) => {
    if (request?.version !== libraryProtocolVersion || request.sessionId !== sessionId ||
      typeof request.requestId !== 'string') return
    if (request.operation === 'cancel') {
      running.get(request.input.requestId)?.abort()
      results.delete(request.input.requestId)
      return
    }
    if (running.has(request.requestId)) return
    const controller = new AbortController()
    running.set(request.requestId, controller)
    const envelope = {
      version: libraryProtocolVersion, sessionId, requestId: request.requestId,
      operation: request.operation,
    } as const
    try {
      const value = await run(request, controller.signal)
      if (!controller.signal.aborted) reply({ ...envelope, status: 'ok', value } as LibraryReply)
    } catch (error) {
      const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
        ? error.code : controller.signal.aborted ? 'aborted' : 'library-error'
      if (!controller.signal.aborted) reply({ ...envelope, status: 'error', code } satisfies LibraryReply)
    } finally {
      running.delete(request.requestId)
    }
  }
}
