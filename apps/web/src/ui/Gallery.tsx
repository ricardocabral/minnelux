import { type FormEvent, type MouseEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import type { TagV1 } from '../library/contract.ts'
import type { GalleryState } from '../library/browse-controller.ts'
import type { AssetRow, LibraryClient } from '../library/worker-contract.ts'
import type { Query } from '../search/contract.ts'
import { searchTerms } from '../search/search.ts'
import { Icon, Sheet, countLabel, libraryError, useStoredImage } from './components.tsx'
import { AlbumDetails } from './Details.tsx'

export type Scope = { kind: 'all' } | { kind: 'untagged' } | { kind: 'tag'; id: string }
export type Filters = { tagId: string; from: string; through: string }
export const emptyFilters: Filters = { tagId: '', from: '', through: '' }
export const allMedia: Scope = { kind: 'all' }
export const libraryRoute = '/library'
const monthName = new Intl.DateTimeFormat('en', { month: 'long', year: 'numeric', timeZone: 'UTC' })
const normalize = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()

export function CollectionNavigation({ tags, scope, onScope }: {
  tags: readonly TagV1[]
  scope: Scope
  onScope: (scope: Scope) => void
}) {
  const [search, setSearch] = useState('')
  const needle = normalize(search.trim())
  const matches = tags.filter(tag => normalize(tag.title).includes(needle))

  return <nav aria-label="Library navigation">
    <p className="nav-label">Library</p>
    <button type="button" className="nav-button" aria-current={scope.kind === 'all' ? 'page' : undefined} onClick={() => onScope(allMedia)}>
      <Icon name="library" /><span className="nav-name">All Media</span>
    </button>
    <button type="button" className="nav-button" aria-current={scope.kind === 'untagged' ? 'page' : undefined} onClick={() => onScope({ kind: 'untagged' })}>
      <Icon name="tag" /><span className="nav-name">Untagged</span>
    </button>
    <hr className="nav-rule" />
    <p className="nav-label">Tags</p>
    <label className="collection-search">
      <span className="visually-hidden">Find a collection</span>
      <input type="search" placeholder="Find a collection" value={search} onChange={event => setSearch(event.currentTarget.value)} />
    </label>
    {matches.length ? matches.map(tag => <button
      key={tag.id}
      type="button"
      className="nav-button"
      aria-current={scope.kind === 'tag' && tag.id === scope.id ? 'page' : undefined}
      onClick={() => onScope({ kind: 'tag', id: tag.id })}
    ><Icon name="tag" /><span className="nav-name">{tag.title}</span></button>)
      : <p className="empty-nav">{needle ? 'No matching collections' : 'No tags yet'}</p>}
  </nav>
}

export function FiltersSheet({ tags, filters, onApply, onDismiss }: {
  tags: readonly TagV1[]
  filters: Filters
  onApply: (filters: Filters) => void
  onDismiss: () => void
}) {
  const [error, setError] = useState(false)

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const values = new FormData(event.currentTarget)
    const next = {
      tagId: String(values.get('tag') ?? ''),
      from: String(values.get('from') ?? ''),
      through: String(values.get('through') ?? ''),
    }
    if (next.from && next.through && next.from > next.through) {
      setError(true)
      return
    }
    onApply(next)
  }

  return <Sheet title="Filters" titleId="filter-title" onDismiss={onDismiss}>
    <form onSubmit={submit}>
      <label>Also tagged with
        <select name="tag" defaultValue={filters.tagId}>
          <option value="">Any tag</option>
          {tags.map(tag => <option key={tag.id} value={tag.id}>{tag.title}</option>)}
        </select>
      </label>
      <label>Captured on or after <input name="from" type="date" max="9999-12-31" defaultValue={filters.from} /></label>
      <label>Captured on or before <input name="through" type="date" max="9999-12-31" defaultValue={filters.through} /></label>
      {error ? <p className="form-error" role="alert">Choose an end date on or after the start date.</p> : null}
      <div className="form-actions">
        <button type="button" className="control" onClick={() => onApply(emptyFilters)}>Clear</button>
        <button type="submit" className="control primary">Apply filters</button>
      </div>
    </form>
  </Sheet>
}

export function GalleryResults({
  client, gallery, searching, usesSearchIndex, scopeLabel, filtered, album, controls, opening, libraryFailure, keptPreviewId,
  onReset, onOpenViewer, onLoadMore, onImport, onCollections,
}: {
  client: LibraryClient
  gallery: GalleryState
  searching: boolean
  usesSearchIndex: boolean
  scopeLabel: string
  filtered: boolean
  album?: TagV1
  controls: ReactNode
  opening: boolean
  libraryFailure?: string
  keptPreviewId?: string
  onReset: () => void
  onOpenViewer: (event: MouseEvent<HTMLButtonElement>, position: number, row: AssetRow) => void
  onLoadMore: () => void
  onImport?: () => void
  onCollections: () => void
}) {
  const title = searching ? 'Search results' : scopeLabel
  const page = gallery.status === 'ready' ? gallery : undefined
  const rowGroups = new Map<string, { row: AssetRow; position: number }[]>()
  for (const [position, row] of (page?.rows ?? []).entries()) {
    const date = (row.capturedAt?.wallTime ?? row.addedAt).slice(0, 7)
    const group = searching ? 'Best matches' : monthName.format(new Date(`${date}-01T00:00:00Z`))
    const existing = rowGroups.get(group)
    if (existing) existing.push({ row, position })
    else rowGroups.set(group, [{ row, position }])
  }

  const failure = gallery.status === 'failed' ? libraryError(gallery.error, usesSearchIndex
    ? 'Search is unavailable. Browse All Media or try again.'
    : 'The gallery could not be loaded. Try reopening the library.') : libraryFailure
  const count = page && countLabel(page.total, searching ? 'result' : 'item')

  return <>
    <div className="heading">
      <div>
        <h1>{title}</h1>
        <p className="scope-count" role="status">{count ? count + (searching && scopeLabel !== 'All Media' ? ` in ${scopeLabel}` : '')
          : failure ? '' : opening ? 'Opening library…' : 'Loading items…'}</p>
      </div>
      <button type="button" className="control mobile-collections" onClick={onCollections}>
        <Icon name="collections" />Collections
      </button>
    </div>
    {controls}
    {album && !searching ? <AlbumDetails client={client} tag={album} /> : null}
    {failure ? <section className="empty">
      <h2>Library unavailable</h2>
      <p role="alert">{failure}</p>
      {filtered || scopeLabel !== 'All Media' ? <button type="button" className="control" onClick={onReset}>Browse All Media</button> : null}
    </section> : page ? <>
      {rowGroups.size ? [...rowGroups].map(([group, items]) => <section className="collection-group" key={group}>
        <h2 className="group-title">{group}<span>{countLabel(rowGroups.size === 1 && searching ? page.total : items.length, 'item')}</span></h2>
        <div className="grid">
          {items.map(({ row, position }) => <GalleryTile key={row.id} row={row} client={client}
            keepPreview={keptPreviewId === row.id} onOpen={event => onOpenViewer(event, position, row)} />)}
        </div>
      </section>) : <section className="empty">
        <h2>{filtered ? 'No matches' : 'No items here yet'}</h2>
        <p>{filtered ? 'Try another search or browse All Media.' : scopeLabel === 'All Media' ? 'This library is empty.' : `No items in ${scopeLabel}.`}</p>
        {scopeLabel !== 'All Media' || filtered ? <button type="button" className="control" onClick={onReset}>Browse All Media</button>
          : onImport ? <button type="button" className="control primary" onClick={onImport}>Import a photo</button> : null}
      </section>}
      {page.pageError === undefined ? null : <p role="alert" className="form-error">
        {libraryError(page.pageError, 'Could not load more items. Try again.')}
      </p>}
      {page.rows.length < page.total ? <div className="more-results">
        <button type="button" className="control" onClick={onLoadMore} disabled={page.loadingMore}>
          {page.loadingMore ? 'Loading more…' : 'Load more'}
        </button>
      </div> : null}
    </> : null}
  </>
}

function GalleryTile({ row, client, keepPreview, onOpen }: {
  row: AssetRow
  client: LibraryClient
  keepPreview: boolean
  onOpen: (event: MouseEvent<HTMLButtonElement>) => void
}) {
  const tile = useRef<HTMLElement>(null)
  const [visible, setVisible] = useState(false)
  const title = row.title || row.filename
  const video = row.mediaKind === 'video'

  useEffect(() => {
    if (!row.hasPreview) return
    const observer = new IntersectionObserver(entries => {
      const entry = entries.at(-1)
      if (entry) setVisible(entry.isIntersecting)
    })
    if (tile.current) observer.observe(tile.current)
    return () => observer.disconnect()
  }, [row.hasPreview])

  return <article className="tile" ref={tile}>
    <button type="button" className="tile-open" aria-label={`Open ${title}${video ? ', video' : ''}`} onClick={onOpen}>
      {row.hasPreview ? visible || keepPreview ? <TilePreview client={client} id={row.id} /> : null
        : <TilePlaceholder loading={false} />}
      <span className="caption" aria-hidden="true">{title}</span>
      {video ? <span className="clip"><Icon name="play" />Video</span> : null}
    </button>
  </article>
}

function TilePreview({ client, id }: { client: LibraryClient; id: string }) {
  const [failed, setFailed] = useState(false)
  const { url, loading } = useStoredImage(client, 'preview', id)
  return url && !failed ? <img alt="" src={url} onError={() => setFailed(true)} /> : <TilePlaceholder loading={loading} />
}

function TilePlaceholder({ loading }: { loading: boolean }) {
  return <span className="placeholder"><Icon name="library" />{loading ? 'Loading preview…' : 'Preview unavailable'}</span>
}

export function galleryQuery(scope: Scope, text: string, mediaKind: Query['mediaKind'], filters: Filters): Query {
  const scopedTag = scope.kind === 'tag' ? scope.id : undefined
  const tagIds = [...new Set([scopedTag, filters.tagId].filter((id): id is string => Boolean(id)))]
  const dayAfter = filters.through && filters.through !== '9999-12-31'
    ? new Date(Date.parse(`${filters.through}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)
    : undefined

  return {
    text: searchTerms(text).size ? text : undefined,
    tagIds: tagIds.length ? tagIds : undefined,
    untagged: scope.kind === 'untagged' || undefined,
    mediaKind,
    fromDate: filters.from || undefined,
    beforeDate: dayAfter,
  }
}
