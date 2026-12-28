const maxHead = 64 * 1024
const maxManifest = 4 * 1024 * 1024
export const maxSnapshot = 128 * 1024 * 1024
const maxReceipts = 64
const headKey = 'head.json'
const hashPattern = /^[a-f0-9]{64}$/
const revisionPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const decoder = new TextDecoder('utf-8', {fatal: true})
const encoder = new TextEncoder()
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const nonempty = value => typeof value === 'string' && value.length > 0
const validRevision = value => typeof value === 'string' && revisionPattern.test(value)

function fail(code) {
  throw Object.assign(new Error(code), {code})
}

function check(condition, code = 'corrupt') {
  if (!condition) fail(code)
}

function checkCancellation(signal) {
  if (signal?.aborted) fail(signal.reason?.code === 'expired' ? 'expired' : 'aborted')
}

function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (!record(value)) return JSON.stringify(value)
  return '{' + Object.keys(value).sort().filter(key => value[key] !== undefined)
    .map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}'
}

function decodeJson(bytes) {
  let value
  try {
    value = JSON.parse(decoder.decode(bytes))
  } catch {
    fail('corrupt')
  }
  check(record(value) && Number.isInteger(value.version))
  return value
}

function descriptor(value, expectedKey, maximum) {
  check(record(value) && typeof value.sha256 === 'string' && hashPattern.test(value.sha256) &&
    Number.isSafeInteger(value.byteLength) && value.byteLength >= 0 && value.byteLength <= maximum &&
    value.key === expectedKey(value.sha256))
  return value
}

export function snapshotKey(directory, sha256) {
  return directory + '/' + sha256 + '.json.gz'
}

export function snapshotDescriptor(value, directory) {
  return descriptor(value, sha => snapshotKey(directory, sha), maxSnapshot)
}

export function sourceStateDirectory(sourceKey) {
  const segment = Array.from(encoder.encode(sourceKey), byte => byte.toString(16).padStart(2, '0')).join('')
  return 'sources/flickr/' + segment + '/state'
}

function decodeManifest(bytes, revisionId) {
  const data = decodeJson(bytes)
  check(data.version === 1 || data.version === 2, 'unsupportedVersion')
  check(data.revisionId === revisionId &&
    (data.parentRevisionId === null || validRevision(data.parentRevisionId)) && Array.isArray(data.sources))

  const keys = new Set()
  const accounts = new Set()
  for (const source of data.sources) {
    check(record(source) && record(source.binding))
    const {sourceKey, label, flickrAccountId} = source.binding
    check(nonempty(sourceKey) && sourceKey.length <= 200 && !keys.has(sourceKey) && nonempty(label) &&
      (flickrAccountId === undefined || (nonempty(flickrAccountId) && !accounts.has(flickrAccountId))))
    keys.add(sourceKey)
    if (flickrAccountId) accounts.add(flickrAccountId)
    snapshotDescriptor(source.state, sourceStateDirectory(sourceKey))
  }

  function validateReceipts(receipts, flickr) {
    check(Array.isArray(receipts) && receipts.length <= maxReceipts)
    const seen = new Set()
    for (const receipt of receipts) {
      check(record(receipt) && nonempty(receipt.operationId) && validRevision(receipt.committedRevisionId) &&
        typeof receipt.fingerprint === 'string' && hashPattern.test(receipt.fingerprint) &&
        (!flickr || keys.has(receipt.sourceKey)))
      const id = JSON.stringify([flickr ? receipt.sourceKey : null, receipt.operationId])
      check(!seen.has(id))
      seen.add(id)
    }
    return receipts
  }

  return {
    revisionId,
    catalog: snapshotDescriptor(data.catalog, 'catalog'),
    // Indexes are independently versioned and repairable from a valid catalog.
    textIndex: data.textIndex,
    tagIndex: data.tagIndex,
    indexVersion: data.indexVersion,
    tokenizerVersion: data.tokenizerVersion,
    sources: data.sources,
    receipts: validateReceipts(data.receipts, true),
    libraryReceipts: data.version === 2 ? validateReceipts(data.libraryReceipts, false) : [],
  }
}

export function createRevisionPublisher(storage, hash) {
  async function observe(signal) {
    checkCancellation(signal)
    const head = await storage.readHead(headKey, maxHead, signal)
    checkCancellation(signal)
    if (head === null) return {condition: {kind: 'create'}, manifest: null}

    check(head.body.byteLength <= maxHead && nonempty(head.token))
    const data = decodeJson(head.body)
    check(data.version === 1, 'unsupportedVersion')
    const {revisionId} = data
    check(validRevision(revisionId))
    const ref = descriptor(data.manifest, () => 'revisions/' + revisionId + '.json', maxManifest)
    const bytes = await storage.readManifest(ref, signal)
    check(bytes.size === ref.byteLength && await hash(bytes, signal) === ref.sha256, 'integrity')
    const manifest = decodeManifest(new Uint8Array(await bytes.arrayBuffer()), revisionId)
    checkCancellation(signal)
    return {condition: {kind: 'match', token: head.token}, manifest}
  }

  async function publish(operation, prepareChange, {mode, signal}) {
    const {operationId, fingerprint, sourceKey} = operation
    const flickr = sourceKey !== undefined
    const unknown = code => ({status: 'outcomeUnknown', operationId, ...(code ? {code} : {})})
    const stale = () => mode === 'recover' ? unknown() : {status: 'stale'}
    const receipt = manifest => {
      const match = flickr
        ? manifest?.receipts.find(item => item.sourceKey === sourceKey && item.operationId === operationId)
        : manifest?.libraryReceipts.find(item => item.operationId === operationId)
      if (match) return match.fingerprint === fingerprint
        ? {status: 'published', revisionId: match.committedRevisionId}
        : {status: 'failed', code: 'invalidPlan'}
    }

    let current
    try {
      current = await observe(signal)
      const recovered = receipt(current.manifest)
      if (recovered) return recovered
      if (!await operation.matchesBase(current)) return stale()
    } catch (error) {
      const code = storage.failure(error)
      return mode === 'recover' ? unknown(code) : {status: 'failed', code}
    }

    const parentRevisionId = current.manifest?.revisionId ?? null
    let head
    let revisionId
    try {
      const change = await prepareChange(current.manifest)
      checkCancellation(signal)
      if (change === null) return {status: 'unchanged', revisionId: parentRevisionId}
      revisionId = crypto.randomUUID()
      const committed = {operationId, fingerprint, committedRevisionId: revisionId}
      const receipts = current.manifest?.receipts ?? []
      const libraryReceipts = current.manifest?.libraryReceipts ?? []
      const {catalog, textIndex, tagIndex, sources} = change
      const body = new Blob([canonical({
        version: 2, revisionId, parentRevisionId, catalog, textIndex, tagIndex, sources,
        indexVersion: 1, tokenizerVersion: 1,
        receipts: flickr ? [...receipts, {...committed, sourceKey}].slice(-maxReceipts) : receipts,
        libraryReceipts: flickr ? libraryReceipts : [...libraryReceipts, committed].slice(-maxReceipts),
      })], {type: 'application/json'})
      check(body.size <= maxManifest, storage.manifestLimitFailure)
      const manifest = {key: 'revisions/' + revisionId + '.json', sha256: await hash(body, signal), byteLength: body.size}
      await storage.stageManifest(manifest, body, signal)
      head = new Blob([canonical({version: 1, revisionId, manifest})], {type: 'application/json'})
      checkCancellation(signal)
    } catch (error) {
      return {status: 'failed', code: storage.failure(error)}
    }

    try {
      await storage.writeHead(headKey, head, current.condition, signal)
      checkCancellation(signal)
      return {status: 'published', revisionId}
    } catch (error) {
      const disposition = storage.headWriteFailure(error)
      const code = storage.failure(error)
      if (disposition === 'rejected') return {status: 'failed', code}
      try {
        const latest = await observe(signal)
        return receipt(latest.manifest) ?? (disposition === 'conflict' ? stale() : unknown(code))
      } catch (recheck) {
        return unknown(storage.failure(recheck))
      }
    }
  }

  return {observe, publish}
}
