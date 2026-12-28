import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {createWriteStream, openAsBlob} from 'node:fs'
import {mkdtemp, readFile, rm, stat} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Readable} from 'node:stream'
import {pipeline} from 'node:stream/promises'
import test from 'node:test'
import {createLibraryRepository} from '../../web/src/library/repository.ts'
import {createFlickrRepository} from '../../flickr-import/repository.mjs'

const headKey = 'library/head.json'
const sourceKey = 'sample-account'
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const bytes = async blob => Buffer.from(await blob.arrayBuffer())

async function fixtureStore() {
  const fixture = new URL('../../web/src/library/fixtures/flickr-v1.json', import.meta.url)
  const records = JSON.parse(await readFile(fixture, 'utf8'))
  const objects = new Map(Object.entries(records).map(([key, record]) => [
    key, {body: new Blob([Buffer.from(record.base64, 'base64')], {type: record.mimeType}), generation: record.generation},
  ]))
  let generation = objects.size
  const hooks = {}
  const webToken = record => JSON.stringify(['web-write', record.generation])
  async function write(key, body, matches) {
    const copy = new Blob([await body.arrayBuffer()], {type: body.type})
    if (!matches(objects.get(key))) throw Object.assign(new Error('Precondition failed'), {code: 'conflict', status: 412})
    const saved = {body: copy, generation: String(++generation)}
    objects.set(key, saved)
    await hooks.afterWrite?.(key)
    return saved
  }
  return {
    objects, hooks,
    web: {
      libraryId: 'gs://fixture',
      async read(key) {
        const record = objects.get(key)
        if (!record) throw Object.assign(new Error('Missing fixture object'), {code: 'missing'})
        return {body: record.body.stream(), byteLength: record.body.size}
      },
      async readForUpdate(key, {maxBytes}) {
        const record = objects.get(key)
        if (!record) return null
        assert.ok(record.body.size <= maxBytes)
        return {body: new Uint8Array(await record.body.arrayBuffer()), token: webToken(record)}
      },
      async write(key, body, condition) {
        const saved = await write(key, body, record =>
          condition.kind === 'create' ? !record : Boolean(record && webToken(record) === condition.token))
        return {observedVersion: saved.generation}
      },
    },
    flickr: {
      libraryId: 'gs://fixture',
      async get(key, {maxBytes}) {
        const record = objects.get(key)
        if (record) assert.ok(record.body.size <= maxBytes)
        return record ?? null
      },
      async put(key, body, {match}) {
        const saved = await write(key, body, record => (record?.generation ?? '0') === match)
        return {generation: saved.generation}
      },
    },
  }
}

async function revision(objects) {
  const head = JSON.parse(await objects.get(headKey).body.text())
  assert.equal(head.version, 1)
  const manifest = await bytes(objects.get('library/' + head.manifest.key).body)
  assert.equal(manifest.byteLength, head.manifest.byteLength)
  assert.equal(hash(manifest), head.manifest.sha256)
  const value = JSON.parse(manifest)
  assert.equal(head.revisionId, value.revisionId)
  return value
}

test('alternates revisions and recovers a lost web acknowledgement after a Flickr publish', async t => {
  const storage = await fixtureStore()
  const legacy = await revision(storage.objects)
  assert.equal(legacy.version, 1)
  assert.equal(Object.hasOwn(legacy, 'libraryReceipts'), false)
  const immutableLegacy = new Map(storage.objects)
  immutableLegacy.delete(headKey)

  const web = createLibraryRepository(storage.web)
  const first = await web.open()
  const asset = first.catalog.assets.find(asset => asset.source?.sourceKey === sourceKey && asset.metadata.title === 'Forêt')
  const keyword = first.catalog.tags.find(tag => tag.title === 'Architecture')
  const operationId = 'same-operation-id'
  const ownerEdit = {kind: 'set-tag', baseToken: first.baseToken, operationId,
    assetId: asset.id, tagId: keyword.id, present: false}

  const directory = await mkdtemp(join(tmpdir(), 'minnelux-alternating-publish-'))
  t.after(() => rm(directory, {recursive: true, force: true}))
  const stagedFile = join(directory, 'upload')
  let staged = 0
  const stageLargeObject = async (stream, type, signal) => {
    await pipeline(Readable.fromWeb(stream), createWriteStream(stagedFile), {signal})
    staged++
    return {body: await openAsBlob(stagedFile, {type}), dispose: () => rm(stagedFile)}
  }
  const flickr = createFlickrRepository(storage.flickr, {stageLargeObject})
  const original = await bytes(await web.readOriginal(first, asset.id))
  const pendingOriginal = Buffer.concat([original, Buffer.alloc(16 * 1024 ** 2, 7)])
  const sha256 = hash(pendingOriginal)
  const partId = hash('later export part')

  async function continueAsFlickr() {
    const webRevision = await revision(storage.objects)
    assert.equal(webRevision.version, 2)
    const indexKey = 'library/' + webRevision.tagIndex.key
    const savedIndex = storage.objects.get(indexKey)
    storage.objects.set(indexKey, {...savedIndex, body: new Blob([new Uint8Array(savedIndex.body.size)])})
    const pin = await web.open()
    const indexWasRepairable = await web.loadIndex(pin, 'tags')
    const base = await flickr.readFlickrImport(sourceKey)
    assert.equal(base.revisionId, webRevision.revisionId)
    assert.deepEqual(base.source.memberships[asset.source.photoId][keyword.id], {source: 'authoritative', owner: 'remove'})
    assert.deepEqual(base.assets.find(item => item.id === asset.id).metadata, asset.metadata)
    assert.equal(base.assets.find(item => item.id === asset.id).tagIds.includes(keyword.id), false)

    const source = structuredClone(base.source)
    source.parts[partId] = {members: {0: 'stored'}}
    source.candidates.push({member: [partId, 0], filename: 'Later.jpg', review: 'pending', original: {uploadId: 'later'}})
    const importPlan = {version: 1, sourceKey, baseToken: base.baseToken, operationId, source, assets: [], tags: [],
      uploads: [{uploadId: 'later', kind: 'original', mimeType: 'image/jpeg', byteLength: pendingOriginal.length, sha256,
        openBytes: async () => new Blob([pendingOriginal]).stream()}]}
    const importResult = await flickr.publishFlickrImport(importPlan)
    return {webRevision, importPlan, importResult, indexWasRepairable}
  }

  let followingPublication
  storage.hooks.afterWrite = async key => {
    if (key !== headKey) return
    delete storage.hooks.afterWrite
    followingPublication = continueAsFlickr()
    await followingPublication
    throw new Error('Lost head acknowledgement')
  }
  const edited = await web.publish(ownerEdit)
  assert.ok(followingPublication)
  const {webRevision, importPlan, importResult, indexWasRepairable} = await followingPublication
  assert.deepEqual(indexWasRepairable, {status: 'repairable', reason: 'corrupt'})
  assert.equal(importResult.status, 'published')
  assert.deepEqual(edited, {status: 'published', revisionId: webRevision.revisionId})
  assert.equal(staged, 1)
  await assert.rejects(stat(stagedFile), {code: 'ENOENT'})
  const latest = await revision(storage.objects)
  assert.equal(latest.version, 2)
  assert.equal(latest.revisionId, importResult.revisionId)
  assert.equal(latest.parentRevisionId, webRevision.revisionId)
  assert.deepEqual(latest.receipts.slice(0, -1), legacy.receipts)
  assert.equal(latest.receipts.at(-1).operationId, operationId)
  assert.equal(latest.receipts.at(-1).sourceKey, sourceKey)
  assert.deepEqual(latest.libraryReceipts, webRevision.libraryReceipts)
  assert.deepEqual(latest.catalog, webRevision.catalog)
  assert.notEqual(latest.tagIndex.key, webRevision.tagIndex.key)
  assert.deepEqual(latest.textIndex, webRevision.textIndex)

  const freshWeb = createLibraryRepository(storage.web)
  const final = await freshWeb.open()
  assert.equal(final.revisionId, latest.revisionId)
  assert.equal(final.catalog.assets.find(item => item.id === asset.id).tagIds.includes(keyword.id), false)
  assert.deepEqual(await bytes(await freshWeb.readOriginal(final, asset.id)), original)
  assert.equal((await freshWeb.loadIndex(final, 'text')).status, 'ready')
  assert.equal((await freshWeb.loadIndex(final, 'tags')).status, 'ready')
  assert.deepEqual(await freshWeb.publish(ownerEdit, {mode: 'recover'}), edited)

  const freshFlickr = createFlickrRepository(storage.flickr)
  assert.deepEqual(await freshFlickr.publishFlickrImport(importPlan, {mode: 'recover'}), importResult)
  const saved = await freshFlickr.readFlickrImport(sourceKey)
  const pending = saved.source.candidates.find(item => item.member[0] === partId)
  assert.equal(pending.original.sha256, sha256)
  const content = await freshFlickr.openImportObject(saved.baseToken, pending.original)
  assert.deepEqual(await bytes(await new Response(content).blob()), pendingOriginal)
  for (const [key, record] of immutableLegacy) assert.equal(storage.objects.get(key), record)
})
