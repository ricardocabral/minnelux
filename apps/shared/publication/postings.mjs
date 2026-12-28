export function searchTerms(value) {
  return new Set(value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
}

const repairId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const termKey = /^[\p{L}\p{N}]+$/u

function dictionary(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function validatePostings(kind, value, catalog) {
  if (!dictionary(value) || value.version !== 1 || !dictionary(value.postings) ||
      (value.repairId !== undefined && (typeof value.repairId !== 'string' || !repairId.test(value.repairId)))) {
    return false
  }
  const tagIds = kind === 'tags' ? new Set(catalog.tags.map(tag => tag.id)) : undefined
  const stride = tagIds ? 1 : 2
  for (const [key, list] of Object.entries(value.postings)) {
    if (tagIds ? !tagIds.has(key) : !termKey.test(key) || !searchTerms(key).has(key)) return false
    if (!Array.isArray(list) || list.length === 0 || list.length % stride !== 0) return false
    let last = -1
    for (let i = 0; i < list.length; i += stride) {
      const ordinal = list[i]
      if (!Number.isInteger(ordinal) || ordinal <= last || ordinal >= catalog.assets.length) return false
      if (kind === 'text') {
        const weight = list[i + 1]
        if (!Number.isInteger(weight) || weight < 1 || weight > 7) return false
      }
      last = ordinal
    }
  }
  return true
}
