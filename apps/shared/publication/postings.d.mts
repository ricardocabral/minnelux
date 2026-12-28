type PostingsV1 = {version: 1; postings: Record<string, number[]>; repairId?: string}
type Catalog = {tags: readonly {id: string}[]; assets: readonly unknown[]}

export function searchTerms(value: string): Set<string>
export function validatePostings(kind: 'text' | 'tags', value: unknown, catalog: Catalog): value is PostingsV1
