import { createGcsStore } from '../storage/gcs.ts'
import { record } from '../storage/io.ts'
import { createBrowserFixtureStore } from '../test-fixtures/browser-store.ts'
import { relativeKey } from './catalog.ts'
import { createLibraryRepository } from './repository.ts'
import { libraryProtocolVersion, type LibraryRequest, type WorkerStart } from './worker-contract.ts'
import { serveLibrary } from './worker-service.ts'

async function startLibrary({ source, sessionId }: WorkerStart) {
  if (source.kind === 'sample') {
    if (import.meta.env.MODE === 'test') {
      return serveLibrary(sessionId, createLibraryRepository(createBrowserFixtureStore()), true, data => postMessage(data))
    }
    return undefined
  }

  const live = () => Date.now() < source.expiresAt
  const store = source.kind === 'gcs'
    ? createGcsStore(source.bucket, () => live() ? source.token : null)
    : (await import('../storage/s3.ts')).createS3Store(
      source.bucket, source.region, () => live() ? source.credentials : null,
    )
  return serveLibrary(
    sessionId, createLibraryRepository(store, { libraryPrefix: source.prefix }), source.canWrite,
    data => postMessage(data),
  )
}

function validSource(source: unknown): source is WorkerStart['source'] {
  if (!record(source)) return false
  if (source.kind === 'sample') return import.meta.env.MODE === 'test'
  const {bucket, prefix, expiresAt, canWrite} = source
  if (typeof bucket !== 'string' || !bucket || !relativeKey(prefix) ||
      typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= 0 ||
      typeof canWrite !== 'boolean') return false

  const validCredential = (value: unknown) => typeof value === 'string' && /^[!-~]+$/.test(value)
  if (source.kind === 'gcs') return validCredential(source.token)
  if (source.kind !== 's3' || typeof source.region !== 'string' || !source.region ||
      !record(source.credentials)) return false
  const {accessKeyId, secretAccessKey, sessionToken} = source.credentials
  return [accessKeyId, secretAccessKey, sessionToken].every(validCredential)
}

let receive: ReturnType<typeof startLibrary> | undefined

self.addEventListener('message', ({ data }: MessageEvent<WorkerStart | LibraryRequest>) => {
  if (!data || typeof data !== 'object') return
  if ('kind' in data) {
    if (receive || data.kind !== 'start' || data.version !== libraryProtocolVersion ||
        typeof data.sessionId !== 'string' || !data.sessionId || !validSource(data.source)) return
    receive = startLibrary(data).catch(() => {
      reportError(new Error('The library worker could not start.'))
      return undefined
    })
    return
  }
  void receive?.then(handler => handler?.(data))
})
