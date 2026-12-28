import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { libraryProtocolVersion, type LibraryRequest, type WorkerStart } from '../library/worker-contract.ts'
import type { ConnectionSettings } from '../storage/connection.ts'
import type { RememberedLogin } from '../storage/remembered-google-login.ts'
import { createConnectionController } from './controller.ts'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

function settings(bucket: string): ConnectionSettings {
  return { provider: 'gcs', bucket, prefix: 'library', clientId: 'fixture-client', access: 'read' }
}

function source(bucket: string): RememberedLogin['source'] {
  return { kind: 'gcs', bucket, prefix: 'library', token: 'token-' + bucket, canWrite: false, expiresAt: 5000 }
}

class TestWorker extends EventTarget {
  messages: (WorkerStart | LibraryRequest)[] = []
  terminate = mock.fn()
  removeEventListener = mock.fn(super.removeEventListener)

  postMessage(message: WorkerStart | LibraryRequest) {
    this.messages.push(message)
  }
}

function setup() {
  const workers: TestWorker[] = []
  const timers: { fire(): void; clear: ReturnType<typeof mock.fn> }[] = []
  const closeGrant = mock.fn()
  const clock = { now: 0 }
  const storage = {
    current: undefined as RememberedLogin | undefined,
    beforeRestore: async () => {},
    beforeRemember: async (_source: RememberedLogin['source'], _signal: AbortSignal) => {},
    beforeForget: async (_id: string) => {},
  }
  const savedLogin = {
    restore: mock.fn(async () => {
      await storage.beforeRestore()
      return storage.current
    }),
    remember: mock.fn(async (value: RememberedLogin['source'], signal: AbortSignal) => {
      await storage.beforeRemember(value, signal)
      const id = 'saved-' + value.bucket
      storage.current = { id, source: value }
      return id
    }),
    forget: mock.fn(async (id: string) => {
      await storage.beforeForget(id)
      if (storage.current?.id === id) storage.current = undefined
    }),
  }
  const platform = {
    authorize: mock.fn(async ({ bucket }: ConnectionSettings, _signal: AbortSignal) => ({
      source: source(bucket), close: () => { closeGrant(bucket) },
    })),
    createWorker: () => new TestWorker(),
  }
  const controller = createConnectionController({
    authorize: (configuration, signal) => platform.authorize(configuration, signal),
    createWorker() {
      const worker = platform.createWorker()
      workers.push(worker)
      return worker
    },
    savedLogin,
    now: () => clock.now,
    scheduleExpiry(fire) {
      const clear = mock.fn()
      timers.push({ fire, clear })
      return clear
    },
  })
  function binding() {
    const snapshot = controller.getSnapshot()
    assert.equal(snapshot.status, 'connected')
    return snapshot.binding
  }
  return { controller, binding, platform, storage, clock, savedLogin, workers, timers, closeGrant }
}

test('an obsolete authorization closes its late grant without starting a worker', async () => {
  const { controller, platform, workers } = setup()
  const authorized = deferred<Awaited<ReturnType<typeof platform.authorize>>>()
  const lateClose = mock.fn()
  platform.authorize.mock.mockImplementationOnce(() => authorized.promise)
  await controller.restore()
  const older = controller.connect(settings('older'), false)
  const signal = platform.authorize.mock.calls[0].arguments[1]
  await controller.connect(settings('newer'), false)
  const newer = controller.getSnapshot()
  assert.equal(signal.aborted, true)

  authorized.resolve({ source: source('older'), close: lateClose })
  await older
  assert.equal(lateClose.mock.callCount(), 1)
  assert.equal(workers.length, 1)
  assert.equal(controller.getSnapshot(), newer)
})

test('a canceled pending save aborts before it can replace a memory-only session', async () => {
  const { controller, binding, storage, platform, workers, closeGrant, savedLogin } = setup()
  const saving = deferred<AbortSignal>()
  storage.beforeRemember = async (_source, signal) => {
    await new Promise<void>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      saving.resolve(signal)
    })
  }
  await controller.restore()
  const canceled = controller.connect(settings('older'), true)
  assert.equal(platform.authorize.mock.callCount(), 1)
  const signal = await saving.promise
  controller.cancelConnect()
  assert.equal(signal.aborted, true)
  assert.deepEqual(closeGrant.mock.calls.map(call => call.arguments), [['older']])

  await controller.connect(settings('newer'), false)
  await canceled
  assert.equal(storage.current, undefined)
  assert.equal(savedLogin.forget.mock.callCount(), 0)
  assert.deepEqual(workers[0].messages[0], {
    kind: 'start', version: libraryProtocolVersion, sessionId: binding().id, source: source('newer'),
  })
  assert.equal(workers.length, 1)
})

test('a save that wins the abort race is removed before the next opted-in save', async () => {
  const { controller, storage, savedLogin, workers } = setup()
  const oldSave = deferred<void>()
  const saving = deferred<void>()
  const events: string[] = []
  storage.beforeRemember = async (value, signal) => {
    events.push('save ' + value.bucket)
    if (value.bucket === 'older') {
      saving.resolve()
      await oldSave.promise
      assert.equal(signal.aborted, true)
    }
  }
  storage.beforeForget = async id => { events.push('remove ' + id) }
  await controller.restore()
  const older = controller.connect(settings('older'), true)
  await saving.promise
  controller.cancelConnect()
  const newer = controller.connect(settings('newer'), true)
  await setImmediate()
  assert.equal(savedLogin.remember.mock.callCount(), 1)
  oldSave.resolve()
  await Promise.all([older, newer])

  assert.deepEqual(events, ['save older', 'remove saved-older', 'save newer'])
  assert.equal(storage.current?.id, 'saved-newer')
  assert.equal(workers.length, 1)
  assert.equal(controller.getSnapshot().status, 'connected')
})

test('bootstrap restores once and a late restore cannot replace a newer connection', async () => {
  const { controller, savedLogin, storage, workers } = setup()
  const read = deferred<void>()
  storage.current = { id: 'saved-older', source: source('older') }
  storage.beforeRestore = () => read.promise
  const restored = controller.restore()
  await controller.restore()
  assert.equal(savedLogin.restore.mock.callCount(), 1)
  await controller.connect(settings('newer'), false)
  const active = controller.getSnapshot()
  const notifications = mock.fn()
  const unsubscribe = controller.subscribe(notifications)
  read.resolve()
  await restored
  assert.equal(controller.getSnapshot(), active)
  assert.equal(workers.length, 1)
  assert.equal(notifications.mock.callCount(), 0)
  unsubscribe()
})

test('old worker, expiry and disconnect callbacks leave a newer binding intact', async () => {
  const { controller, binding, storage, workers, timers, closeGrant } = setup()
  await controller.restore()
  await controller.connect(settings('older'), true)
  const older = binding()
  const requestClosed = assert.rejects(older.client.open(), { name: 'AbortError' })
  await controller.disconnect(older.id)
  await requestClosed
  await controller.connect(settings('newer'), true)
  const active = controller.getSnapshot()

  workers[0].dispatchEvent(new Event('error'))
  timers[0].fire()
  await controller.disconnect(older.id)
  assert.equal(controller.getSnapshot(), active)
  assert.equal(storage.current?.id, 'saved-newer')
  assert.equal(timers[0].clear.mock.callCount(), 1)
  assert.equal(workers[0].terminate.mock.callCount(), 1)
  assert.equal(workers[0].removeEventListener.mock.callCount(), 1)
  assert.deepEqual(closeGrant.mock.calls.map(call => call.arguments), [['older']])
})

test('storage refusal allows a memory-only connection and a later remembered attempt', async () => {
  const { controller, binding, storage } = setup()
  storage.beforeRestore = async () => { throw new Error('IndexedDB unavailable') }
  storage.beforeRemember = async () => { throw new Error('IndexedDB unavailable') }
  await controller.restore()
  assert.equal(controller.getSnapshot().status, 'ready')
  await controller.connect(settings('older'), true)
  const older = binding()
  assert.equal(controller.getSnapshot().notice, 'The browser could not save this login. Connect again after reloading.')
  assert.equal(Boolean(storage.current), false)
  await controller.disconnect(older.id)
  storage.beforeRemember = async () => {}
  await controller.connect(settings('newer'), true)
  assert.equal(controller.getSnapshot().notice, undefined)
  assert.equal(storage.current?.id, 'saved-newer')
})

test('checks expiry after persistence before starting the worker', async () => {
  const { controller, storage, workers, timers, closeGrant, clock } = setup()
  storage.beforeRemember = async () => { clock.now = 5000 }
  await controller.restore()
  await controller.connect(settings('expired'), true)
  await setImmediate()

  assert.deepEqual(controller.getSnapshot(), { status: 'ready', notice: 'The session expired. Connect again.' })
  assert.equal(workers.length, 0)
  assert.equal(timers.length, 0)
  assert.equal(storage.current, undefined)
  assert.equal(closeGrant.mock.callCount(), 1)
})

test('worker failure captures pending publication and keeps login until removal can succeed', async () => {
  const { controller, binding, storage, workers, timers, closeGrant } = setup()
  await controller.restore()
  await controller.connect(settings('older'), true)
  const pending = binding().client.publish({ kind: 'create-tag', title: 'Family', operationId: 'op', baseToken: 'base' })
  const publicationClosed = assert.rejects(pending, { name: 'AbortError' })
  workers[0].dispatchEvent(new Event('error'))
  await publicationClosed

  assert.equal(controller.getSnapshot().status, 'remove-saved-login')
  assert.match(controller.getSnapshot().notice ?? '', /Reload to reconnect.*A publication may have succeeded/)
  assert.equal(storage.current?.id, 'saved-older')
  assert.equal(closeGrant.mock.callCount(), 1)
  assert.equal(timers[0].clear.mock.callCount(), 1)
  storage.beforeForget = async () => { throw new Error('IndexedDB unavailable') }
  await controller.removeSavedLogin()
  assert.deepEqual(controller.getSnapshot(), {
    status: 'remove-saved-login', notice: 'The browser could not remove the saved login. Try again.',
  })
  storage.beforeForget = async () => {}
  await controller.removeSavedLogin()
  assert.equal(controller.getSnapshot().status, 'ready')
  assert.equal(storage.current, undefined)
})

test('a late failed removal cannot replace the notice or client of a newer session', async () => {
  const { controller, binding, storage } = setup()
  const removal = deferred<void>()
  storage.beforeForget = () => removal.promise
  await controller.restore()
  await controller.connect(settings('older'), true)
  const disconnecting = controller.disconnect(binding().id)
  await controller.connect(settings('newer'), false)
  const active = controller.getSnapshot()
  removal.reject(new Error('IndexedDB unavailable'))
  await disconnecting
  assert.equal(controller.getSnapshot(), active)
})

test('keeps a saved login when constructing its worker during restore throws', async () => {
  const { controller, platform, storage } = setup()
  storage.current = { id: 'saved-older', source: source('older') }
  platform.createWorker = () => { throw new Error('Could not construct worker') }
  await controller.restore()
  assert.equal(controller.getSnapshot().status, 'remove-saved-login')
  assert.match(controller.getSnapshot().notice ?? '', /The library process stopped\. Reload to reconnect/)
  assert.equal(platform.authorize.mock.callCount(), 0)
  assert.equal(storage.current?.id, 'saved-older')
})

test('keeps a newly saved login when posting credentials fails and disposes allocated resources', async () => {
  const { controller, platform, storage, workers, timers, closeGrant } = setup()
  platform.createWorker = () => {
    const worker = new TestWorker()
    worker.postMessage = () => { throw new Error('Worker start failed') }
    return worker
  }
  await controller.restore()
  await controller.connect(settings('older'), true)
  assert.equal(controller.getSnapshot().status, 'remove-saved-login')
  assert.equal(storage.current?.id, 'saved-older')
  assert.equal(workers[0].terminate.mock.callCount(), 1)
  assert.equal(workers[0].removeEventListener.mock.callCount(), 1)
  assert.equal(timers[0].clear.mock.callCount(), 1)
  assert.equal(closeGrant.mock.callCount(), 1)
})
