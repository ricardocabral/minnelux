import { connectLibraryClient } from '../library/worker-client.ts'
import { libraryProtocolVersion, type AuthorizedLibrarySource, type LibraryClient, type WorkerStart } from '../library/worker-contract.ts'
import type { ConnectionSettings } from '../storage/connection.ts'
import type { RememberedLogin } from '../storage/remembered-google-login.ts'

type ConnectionWorker = Pick<Worker, 'addEventListener' | 'removeEventListener' | 'postMessage' | 'terminate'>
type Removal = { id: string; notice?: string }

type WorkerClient = ReturnType<typeof connectLibraryClient>
type Operation = {
  authorization?: AbortController
  saving?: AbortController
  closeGrant?: () => void
  worker?: ConnectionWorker
  client?: WorkerClient
  clearExpiry?: () => void
  rememberedId?: string
}

type ConnectionSnapshot = Readonly<{
  notice?: string
} & (
  { status: 'checking' | 'ready' | 'remove-saved-login' } |
  { status: 'connected'; binding: Readonly<{ id: string; client: LibraryClient; isFixture: boolean }> }
)>

type Dependencies = {
  authorize(settings: ConnectionSettings, signal: AbortSignal): Promise<{ source: AuthorizedLibrarySource; close(): void }>
  createWorker(): ConnectionWorker
  savedLogin: {
    restore(): Promise<RememberedLogin | void>
    remember(source: RememberedLogin['source'], signal: AbortSignal): Promise<string>
    forget(id: string): Promise<void>
  }
  now?: () => number
  scheduleExpiry?: (callback: () => void, delay: number) => () => void
}

function scheduleTimeout(callback: () => void, delay: number) {
  const timer = setTimeout(callback, delay)
  return () => clearTimeout(timer)
}

export function createConnectionController({
  authorize, createWorker, savedLogin, now = Date.now, scheduleExpiry = scheduleTimeout,
}: Dependencies) {
  let snapshot: ConnectionSnapshot = { status: 'checking' }
  const listeners = new Set<() => void>()
  let operation: Operation = {}
  let restoreStarted = false
  let removalNeeded: Removal | undefined
  let writes = Promise.resolve()

  function publish(next: ConnectionSnapshot) {
    snapshot = next
    for (const listener of listeners) listener()
  }

  function replaceOperation(next: Operation = {}) {
    const previous = operation
    operation = next
    removalNeeded = undefined
    previous.authorization?.abort()
    previous.saving?.abort()
    previous.clearExpiry?.()
    previous.client?.close()
    previous.worker?.terminate()
    previous.closeGrant?.()
    return next
  }

  function queueWrite(write: () => Promise<void>) {
    const result = writes.then(write)
    writes = result.catch(() => {})
    return result
  }

  async function removeSaved({ id, notice }: Removal) {
    const removal = replaceOperation()
    publish({ status: 'checking', notice: notice ?? 'Removing saved login…' })
    try {
      // An explicit disconnect or expiry can still remove this ID after a new connection starts.
      await queueWrite(() => savedLogin.forget(id))
      if (operation === removal) publish({ status: 'ready', notice })
    } catch {
      if (operation !== removal) return
      const failure = 'The browser could not remove the saved login. Try again.'
      removalNeeded = { id, notice }
      publish({ status: 'remove-saved-login', notice: notice ? notice + ' ' + failure : failure })
    }
  }

  function closeConnection(notice?: string) {
    if (operation.rememberedId !== undefined) {
      return removeSaved({ id: operation.rememberedId, notice })
    }
    replaceOperation()
    publish({ status: 'ready', notice })
  }

  function connectionLost(owner: Operation, notice: string, preserveLogin = false) {
    if (operation !== owner) return
    const publication = owner.client?.hasUnconfirmedPublication()
      ? ' A publication may have succeeded. Check the library before importing the photo again.' : ''
    if (preserveLogin && owner.rememberedId !== undefined) {
      replaceOperation()
      removalNeeded = { id: owner.rememberedId }
      publish({ status: 'remove-saved-login', notice: notice + ' Reload to reconnect, or remove the saved login.' + publication })
    } else {
      void closeConnection(notice + ' Connect again.' + publication)
    }
  }

  function start(owner: Operation, source: WorkerStart['source'], notice?: string) {
    const expire = () => connectionLost(owner, 'The session expired.')
    const delay = source.kind === 'sample' ? undefined : source.expiresAt - now()
    if (delay !== undefined && delay <= 0) {
      expire()
      return
    }

    let id: string
    try {
      id = crypto.randomUUID()
      owner.worker = createWorker()
      owner.client = connectLibraryClient(owner.worker, id, expire)
      owner.worker.addEventListener('error', () => connectionLost(owner, 'The library process stopped.', true), { once: true })
      if (delay !== undefined) owner.clearExpiry = scheduleExpiry(expire, delay)
      owner.worker.postMessage({ kind: 'start', version: libraryProtocolVersion, sessionId: id, source } satisfies WorkerStart)
    } catch (error) {
      if (owner.rememberedId === undefined && source.kind !== 'sample') throw error
      connectionLost(owner, 'The library process stopped.', true)
      return
    }

    if (operation === owner) {
      publish({ status: 'connected', binding: { id, client: owner.client, isFixture: source.kind === 'sample' }, notice })
    }
  }

  async function connect(settings: ConnectionSettings, rememberLogin: boolean) {
    const authorization = new AbortController()
    const owner = replaceOperation({ authorization })
    if (snapshot.status !== 'ready') publish({ status: 'ready' })
    try {
      // Cognito and Google need to open their sign-in windows from the user action.
      const grant = await authorize(settings, authorization.signal)
      if (operation !== owner) {
        grant.close()
        return
      }
      owner.authorization = undefined
      owner.closeGrant = grant.close
      const { source } = grant
      if (!rememberLogin || source.kind !== 'gcs') {
        start(owner, source)
        return
      }

      // Keep a canceled write and its conditional cleanup ahead of any newer save.
      await queueWrite(async () => {
        if (operation !== owner) return
        const saving = new AbortController()
        owner.saving = saving
        let id: string | undefined
        let notice: string | undefined
        try {
          id = await savedLogin.remember(source, saving.signal)
        } catch {
          notice = 'The browser could not save this login. Connect again after reloading.'
        } finally {
          owner.saving = undefined
        }
        if (operation !== owner) {
          if (id !== undefined) await savedLogin.forget(id)
          return
        }
        owner.rememberedId = id
        start(owner, source, notice)
      })
    } catch (error) {
      if (operation !== owner) return
      replaceOperation()
      throw error
    }
  }

  async function restore() {
    if (restoreStarted || snapshot.status !== 'checking') return
    restoreStarted = true
    const owner = operation
    let saved: RememberedLogin | void = undefined
    try {
      saved = await savedLogin.restore()
    } catch {
      // A browser that disallows IndexedDB can still connect for this page.
    }
    if (operation !== owner) return
    if (saved) {
      owner.rememberedId = saved.id
      start(owner, saved.source)
    } else {
      publish({ status: 'ready' })
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    connect,
    restore,
    cancelConnect() {
      if (snapshot.status === 'ready' && (operation.authorization || operation.closeGrant)) replaceOperation()
    },
    disconnect(bindingId: string) {
      if (snapshot.status === 'connected' && snapshot.binding.id === bindingId) return closeConnection()
    },
    removeSavedLogin() {
      if (removalNeeded) return removeSaved(removalNeeded)
    },
    openFixture() {
      start(replaceOperation(), { kind: 'sample' })
    },
  }
}

export type ConnectionController = ReturnType<typeof createConnectionController>
