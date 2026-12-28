export type Descriptor = {key: string; sha256: string; byteLength: number}
export type Source = {
  binding: {sourceKey: string; label: string; flickrAccountId?: string}
  state: Descriptor
}
export type LibraryReceipt = {operationId: string; fingerprint: string; committedRevisionId: string}
export type FlickrReceipt = LibraryReceipt & {sourceKey: string}
export type Manifest = {
  revisionId: string
  catalog: Descriptor
  textIndex: unknown
  tagIndex: unknown
  indexVersion: unknown
  tokenizerVersion: unknown
  sources: Source[]
  receipts: FlickrReceipt[]
  libraryReceipts: LibraryReceipt[]
}
export type Condition = {kind: 'create'} | {kind: 'match'; token: string}
export type Observation = {condition: Condition; manifest: Manifest | null}
type Change = {catalog: Descriptor; textIndex: Descriptor; tagIndex: Descriptor; sources: Source[]}
type Operation = {
  operationId: string
  fingerprint: string
  sourceKey?: string
  matchesBase(observed: Observation): boolean | Promise<boolean>
}
type PublishOptions = {mode: 'publish' | 'recover'; signal?: AbortSignal}
type PublishResult<Failure extends string> =
  | {status: 'published'; revisionId: string}
  | {status: 'unchanged'; revisionId: string | null}
  | {status: 'stale'}
  | {status: 'failed'; code: Failure}
  | {status: 'outcomeUnknown'; operationId: string; code?: Failure}

type Storage<Failure extends string> = {
  // A token describes the returned bytes. Null means confirmed absence.
  readHead(key: string, maxBytes: number, signal?: AbortSignal): Promise<{body: Uint8Array; token: string} | null>
  readManifest(ref: Descriptor, signal?: AbortSignal): Promise<Blob>
  stageManifest(ref: Descriptor, body: Blob, signal?: AbortSignal): Promise<unknown>
  writeHead(key: string, body: Blob, condition: Condition, signal?: AbortSignal): Promise<unknown>
  headWriteFailure(error: unknown): 'rejected' | 'conflict' | 'unknown'
  failure(error: unknown): Failure
  manifestLimitFailure: Failure
}

export const maxSnapshot: number
export function snapshotKey(directory: string, sha256: string): string
export function snapshotDescriptor(value: unknown, directory: string): Descriptor
export function sourceStateDirectory(sourceKey: string): string
export function createRevisionPublisher<Failure extends string>(
  storage: Storage<Failure>,
  hash: (body: Blob, signal?: AbortSignal) => Promise<string>,
): {
  observe(signal?: AbortSignal): Promise<Observation>
  publish(
    operation: Operation,
    prepareChange: (manifest: Manifest | null) => Promise<Change | null>,
    options: PublishOptions,
  ): Promise<PublishResult<Failure>>
}
