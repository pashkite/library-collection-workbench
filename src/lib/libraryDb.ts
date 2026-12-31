import { deleteDB, openDB, type DBSchema, type IDBPDatabase } from 'idb'
import type {
  DataMeta,
  HoldingSearchFilters,
  HoldingSearchResult,
  NewReleaseFilters,
  NewReleaseSearchResult,
  PurchaseCandidate,
  StoredBookHolding,
} from '../types/library'
import { decodeHoldings, type CompactHoldings } from './compactHoldings'
import { normalizeCompact, normalizeIsbn, normalizeKdc, normalizeText } from '../utils/normalize'

interface HoldingsRecord {
  version: string
  count: number
  /** 내려받은 CompactHoldings JSON 원본. 한 건씩 저장하는 것보다 훨씬 빠릅니다. */
  source: ArrayBuffer
}

interface LibraryWorkDb extends DBSchema {
  holdings: { key: string; value: HoldingsRecord }
  /** 큰 원본을 읽지 않고 버전과 건수를 확인하기 위한 요약입니다. */
  info: { key: string; value: Omit<HoldingsRecord, 'source'> & { meta: DataMeta } }
}

type MaterialType = 'book' | 'nonbook'

interface SearchDataset {
  rows: StoredBookHolding[]
  byIsbn: Map<string, StoredBookHolding>
  byShelf: Map<string, StoredBookHolding[]>
  byMaterial: Record<MaterialType, StoredBookHolding[]>
  newGeneralRows: StoredBookHolding[]
  estimatedNewGeneralShelf: boolean
}

interface CachedNewReleaseRows {
  rows: StoredBookHolding[]
  undatedCount: number
}

// 이전 버전 탭이 열려 있어도 업그레이드 대기로 멈추지 않도록 새 이름을 사용합니다.
const DB_NAME = 'library-collection-workbench-v2'
const LEGACY_DB_NAME = 'library-collection-workbench'
const DB_VERSION = 1
const CURRENT_KEY = 'current'
const MAX_QUERY_CACHE_ENTRIES = 8
const NEW_GENERAL_SHELF_LABEL = '[신간] 종합자료실'
const NEW_GENERAL_LOOKBACK_DAYS = 90

let dbPromise: Promise<IDBPDatabase<LibraryWorkDb>> | undefined
let searchDatasetPromise: Promise<SearchDataset> | undefined
const materialTypeCache = new WeakMap<StoredBookHolding, MaterialType>()
const holdingQueryCache = new Map<string, StoredBookHolding[]>()
const newReleaseQueryCache = new Map<string, CachedNewReleaseRows>()

function invalidateRuntimeSearchCaches() {
  searchDatasetPromise = undefined
  holdingQueryCache.clear()
  newReleaseQueryCache.clear()
}

function rememberQueryResult<Value>(cache: Map<string, Value>, key: string, value: Value) {
  if (cache.has(key)) cache.delete(key)
  cache.set(key, value)

  while (cache.size > MAX_QUERY_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value
    if (oldestKey === undefined) break
    cache.delete(oldestKey)
  }
}

function selectedShelfNames(
  filters: Pick<HoldingSearchFilters, 'shelfName' | 'shelfNames'>,
): string[] {
  const names =
    filters.shelfNames?.filter(Boolean) ?? (filters.shelfName ? [filters.shelfName] : [])
  return [...new Set(names)].sort((left, right) => left.localeCompare(right, 'ko'))
}

function holdingQueryKey(filters: HoldingSearchFilters) {
  return JSON.stringify({
    keyword: normalizeText(filters.keyword ?? ''),
    kdcMajor: filters.kdcMajor ?? '',
    title: normalizeText(filters.title),
    author: normalizeText(filters.author),
    publisher: normalizeText(filters.publisher),
    isbn: normalizeIsbn(filters.isbn),
    materialType: filters.materialType,
    shelfNames: selectedShelfNames(filters),
  })
}

function newReleaseQueryKey(filters: NewReleaseFilters, baseDate?: string) {
  return JSON.stringify({
    collection: holdingQueryKey(filters),
    datePreset: filters.datePreset,
    kdcMajor: filters.kdcMajor,
    publicationYearFrom: filters.publicationYearFrom,
    includeUndated: filters.includeUndated,
    baseDate: baseDate ?? '',
  })
}

function isNewGeneralShelfName(value: string) {
  const normalized = normalizeText(value)
  return normalized.includes('신간') && normalized.includes('종합자료실')
}

function getDb() {
  dbPromise ??= openDB<LibraryWorkDb>(DB_NAME, DB_VERSION, {
    upgrade(db) {
      db.createObjectStore('holdings')
      db.createObjectStore('info')
    },
    terminated() {
      dbPromise = undefined
    },
  }).catch((error: unknown) => {
    dbPromise = undefined
    throw error
  })
  return dbPromise
}

/** 목록과 요약을 한 트랜잭션으로 교체하고 첫 도서를 돌려줍니다. */
export async function replaceHoldings(
  source: ArrayBuffer,
  data: CompactHoldings,
  meta: DataMeta,
): Promise<StoredBookHolding | undefined> {
  const db = await getDb()
  const { version } = data
  const count = data.columns.title.length
  const transaction = db.transaction(['holdings', 'info'], 'readwrite')
  await Promise.all([
    transaction.objectStore('holdings').put({ version, count, source }, CURRENT_KEY),
    transaction.objectStore('info').put({ version, count, meta }, CURRENT_KEY),
    transaction.done,
  ])
  invalidateRuntimeSearchCaches()
  // 방금 해석한 데이터를 그대로 써서 저장소를 다시 읽지 않습니다.
  const dataset = buildSearchDataset(decodeHoldings(data, meta.baseDate), meta)
  searchDatasetPromise = Promise.resolve(dataset)

  // 이전 형식의 저장소는 더 이상 쓰지 않으므로 공간을 돌려줍니다.
  void deleteDB(LEGACY_DB_NAME).catch(() => undefined)
  return dataset.rows[0]
}

export async function updateStoredMeta(meta: DataMeta) {
  const db = await getDb()
  const transaction = db.transaction('info', 'readwrite')
  const info = await transaction.store.get(CURRENT_KEY)
  if (info) await transaction.store.put({ ...info, meta }, CURRENT_KEY)
  await transaction.done
  invalidateRuntimeSearchCaches()
}

export async function getStoredVersion(): Promise<string | undefined> {
  const db = await getDb()
  return (await db.get('info', CURRENT_KEY))?.version
}

export async function getStoredDataInfo(): Promise<{ meta?: DataMeta; count: number }> {
  const db = await getDb()
  const info = await db.get('info', CURRENT_KEY)
  return { meta: info?.meta, count: info?.count ?? 0 }
}

export async function searchHoldings(
  filters: HoldingSearchFilters,
  page: number,
  pageSize: number,
): Promise<HoldingSearchResult> {
  const normalizedFilters = {
    title: normalizeText(filters.title),
    author: normalizeText(filters.author),
    publisher: normalizeText(filters.publisher),
    isbn: normalizeIsbn(filters.isbn),
  }
  const keyword = normalizeText(filters.keyword ?? '')
  const kdcMajor = filters.kdcMajor ?? ''
  const shelves = selectedShelfNames(filters)
  const offset = (page - 1) * pageSize
  const hasAnyFilter = Boolean(
    keyword || kdcMajor || normalizedFilters.title ||
      normalizedFilters.author ||
      normalizedFilters.publisher ||
      normalizedFilters.isbn ||
      shelves.length ||
      filters.materialType !== 'all',
  )

  if (!hasAnyFilter) {
    const { rows } = await getSearchDataset()
    return { rows: rows.slice(offset, offset + pageSize), total: rows.length, page, pageSize }
  }

  const queryKey = holdingQueryKey(filters)
  let matchedRows = holdingQueryCache.get(queryKey)

  if (!matchedRows) {
    const dataset = await getSearchDataset()
    const candidates = collectionCandidates(dataset, filters)
    matchedRows = candidates.filter(
      (row) =>
        (!normalizedFilters.title || row.normalizedTitle.includes(normalizedFilters.title)) &&
        (!normalizedFilters.author || row.normalizedAuthor.includes(normalizedFilters.author)) &&
        (!normalizedFilters.publisher ||
          row.normalizedPublisher.includes(normalizedFilters.publisher)) &&
        (!normalizedFilters.isbn || row.normalizedIsbn.includes(normalizedFilters.isbn)) &&
        (!kdcMajor || kdcFromHolding(row).startsWith(kdcMajor)) &&
        (!keyword || [row.normalizedTitle, row.normalizedAuthor, row.normalizedPublisher, normalizeText(row.isbn), normalizeText(row.callNumber), normalizeText(row.kdc)].some((value) => value.includes(keyword))),
    )
    rememberQueryResult(holdingQueryCache, queryKey, matchedRows)
  }

  return {
    rows: matchedRows.slice(offset, offset + pageSize),
    total: matchedRows.length,
    page,
    pageSize,
  }
}

function parseDateValue(value: string): number | undefined {
  const normalized = value.trim().replace(/[./]/g, '-')
  const compact = normalized.replace(/-/g, '')
  const iso =
    /^\d{8}$/.test(compact)
      ? `${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6, 8)}`
      : normalized
  const time = Date.parse(`${iso}T00:00:00.000Z`)
  return Number.isNaN(time) ? undefined : time
}

function kdcFromHolding(row: StoredBookHolding): string {
  const direct = normalizeKdc(row.kdc)
  if (direct) return direct
  const match = row.callNumber.match(/\d{1,3}(?:\.\d+)?/)
  return normalizeKdc(match?.[0])
}

function publicationYear(row: StoredBookHolding): number | undefined {
  const match = row.publicationYear.match(/\d{4}/)
  if (!match) return undefined
  const value = Number(match[0])
  return Number.isFinite(value) ? value : undefined
}

export function getMaterialType(
  row: Pick<StoredBookHolding, 'title' | 'author' | 'publisher' | 'callNumber' | 'shelfName' | 'kdc'>,
) {
  const shelfAndCall = normalizeText(`${row.shelfName} ${row.callNumber}`)
  const title = normalizeText(row.title)
  const author = normalizeText(row.author)
  const publisher = normalizeText(row.publisher)
  const kdc = normalizeKdc(row.kdc)
  const mediaLocationOrPublisher =
    /(디지털자료실|비도서|오디오북|녹음|영상|전자자료|dvd|cd-rom|multimedia|blu-ray|블루레이)/i.test(
      `${shelfAndCall} ${publisher}`,
    )
  const mediaTitleMarker = /(\[dvd\]|\(dvd\)|: ?dvd|\[blu-ray\]|\(blu-ray\)|\[cd\]|\(cd\))/i.test(
    title,
  )
  const movieRecord = /^688(?:\.|$)/.test(kdc) && /(감독|연출|제작|(^|\s)감(\s|$))/.test(author)

  if (mediaLocationOrPublisher || mediaTitleMarker || movieRecord) {
    return 'nonbook' as const
  }
  return 'book' as const
}

function getCachedMaterialType(row: StoredBookHolding): MaterialType {
  const cached = materialTypeCache.get(row)
  if (cached) return cached
  const materialType = getMaterialType(row)
  materialTypeCache.set(row, materialType)
  return materialType
}

function buildSearchDataset(rows: StoredBookHolding[], meta?: DataMeta): SearchDataset {
  const byIsbn = new Map<string, StoredBookHolding>()
  const byShelf = new Map<string, StoredBookHolding[]>()
  const byMaterial: Record<MaterialType, StoredBookHolding[]> = {
    book: [],
    nonbook: [],
  }

  for (const row of rows) {
    if (row.normalizedIsbn && !byIsbn.has(row.normalizedIsbn)) byIsbn.set(row.normalizedIsbn, row)
    const materialType = getCachedMaterialType(row)
    byMaterial[materialType].push(row)

    if (row.shelfName) {
      const shelfRows = byShelf.get(row.shelfName)
      if (shelfRows) shelfRows.push(row)
      else byShelf.set(row.shelfName, [row])
    }
  }

  const actualNewGeneralRows = [...byShelf.entries()]
    .filter(([shelfName]) => isNewGeneralShelfName(shelfName))
    .flatMap(([, shelfRows]) => shelfRows)
  const estimatedNewGeneralShelf = actualNewGeneralRows.length === 0
  let newGeneralRows = actualNewGeneralRows

  if (estimatedNewGeneralShelf) {
    const latestRegisteredTime = rows.reduce((latest, row) => {
      const time = parseDateValue(row.registeredAt)
      return time !== undefined && time > latest ? time : latest
    }, 0)
    const baseTime =
      (parseDateValue(meta?.baseDate ?? '') ?? latestRegisteredTime) || Date.now()
    const cutoff = baseTime - (NEW_GENERAL_LOOKBACK_DAYS - 1) * 24 * 60 * 60 * 1000
    newGeneralRows = rows.filter((row) => {
      if (!normalizeText(row.shelfName).includes('종합자료실')) return false
      const registeredTime = parseDateValue(row.registeredAt)
      return registeredTime !== undefined && registeredTime >= cutoff
    })
  }

  return { rows, byIsbn, byShelf, byMaterial, newGeneralRows, estimatedNewGeneralShelf }
}

async function loadSearchDataset(): Promise<SearchDataset> {
  const db = await getDb()
  const transaction = db.transaction(['holdings', 'info'])
  const [holdings, info] = await Promise.all([
    transaction.objectStore('holdings').get(CURRENT_KEY),
    transaction.objectStore('info').get(CURRENT_KEY),
  ])
  if (!holdings) return buildSearchDataset([])

  const data = JSON.parse(new TextDecoder().decode(holdings.source)) as CompactHoldings
  return buildSearchDataset(decodeHoldings(data, info?.meta.baseDate ?? ''), info?.meta)
}

function getSearchDataset(): Promise<SearchDataset> {
  if (!searchDatasetPromise) {
    const pending = loadSearchDataset()
    searchDatasetPromise = pending
    pending.catch(() => {
      if (searchDatasetPromise === pending) searchDatasetPromise = undefined
    })
  }
  return searchDatasetPromise
}

export async function findHoldingByIsbn(isbn: string): Promise<StoredBookHolding | undefined> {
  const normalizedIsbn = normalizeIsbn(isbn)
  if (!normalizedIsbn) return undefined
  return (await getSearchDataset()).byIsbn.get(normalizedIsbn)
}

function collectionCandidates(
  dataset: SearchDataset,
  filters: Pick<HoldingSearchFilters, 'materialType' | 'shelfName' | 'shelfNames'>,
): StoredBookHolding[] {
  const shelves = selectedShelfNames(filters)

  if (shelves.length > 0) {
    const rows: StoredBookHolding[] = []
    const seenIds = new Set<string>()

    for (const shelfName of shelves) {
      const shelfRows =
        shelfName === NEW_GENERAL_SHELF_LABEL
          ? dataset.newGeneralRows
          : dataset.byShelf.get(shelfName) ?? []
      for (const row of shelfRows) {
        if (seenIds.has(row.id)) continue
        seenIds.add(row.id)
        rows.push(row)
      }
    }

    if (filters.materialType === 'all') return rows
    return rows.filter((row) => getCachedMaterialType(row) === filters.materialType)
  }

  if (filters.materialType === 'book') return dataset.byMaterial.book
  if (filters.materialType === 'nonbook') return dataset.byMaterial.nonbook
  return dataset.rows
}

export async function getHoldingFacetSnapshot() {
  const dataset = await getSearchDataset()
  const shelfNames = [...dataset.byShelf.keys()].filter(
    (shelfName) => !isNewGeneralShelfName(shelfName),
  )
  if (dataset.newGeneralRows.length > 0) shelfNames.push(NEW_GENERAL_SHELF_LABEL)

  return {
    shelfNames: shelfNames.sort((left, right) => left.localeCompare(right, 'ko')),
    bookCount: dataset.byMaterial.book.length,
    nonbookCount: dataset.byMaterial.nonbook.length,
    missingShelfCount: dataset.rows.filter((row) => !row.shelfName).length,
    estimatedNewGeneralShelf: dataset.estimatedNewGeneralShelf,
    newGeneralCount: dataset.newGeneralRows.length,
  }
}

export function getMaterialTypeLabel(
  row: Pick<StoredBookHolding, 'title' | 'author' | 'publisher' | 'callNumber' | 'shelfName' | 'kdc'>,
) {
  return getMaterialType(row) === 'nonbook' ? '비도서자료' : '도서자료'
}

function dateCutoff(datePreset: NewReleaseFilters['datePreset'], baseDate?: string) {
  if (datePreset === 'all') return undefined
  const days = Number(datePreset)
  const baseTime = parseDateValue(baseDate ?? '') ?? Date.now()
  return baseTime - (days - 1) * 24 * 60 * 60 * 1000
}

export async function searchNewReleases(
  filters: NewReleaseFilters,
  page: number,
  pageSize: number,
  baseDate?: string,
): Promise<NewReleaseSearchResult> {
  const normalizedFilters = {
    title: normalizeText(filters.title),
    author: normalizeText(filters.author),
    publisher: normalizeText(filters.publisher),
    isbn: normalizeIsbn(filters.isbn),
    kdcMajor: filters.kdcMajor,
    publicationYearFrom: Number(filters.publicationYearFrom),
  }
  const cutoff = dateCutoff(filters.datePreset, baseDate)
  const offset = (page - 1) * pageSize
  const queryKey = newReleaseQueryKey(filters, baseDate)
  let cached = newReleaseQueryCache.get(queryKey)

  if (!cached) {
    const dataset = await getSearchDataset()
    const candidates = collectionCandidates(dataset, filters)
    const rows: StoredBookHolding[] = []
    let undatedCount = 0

    for (const row of candidates) {
      const rowKdc = kdcFromHolding(row)
      const rowDate = parseDateValue(row.registeredAt)
      const rowYear = publicationYear(row)
      const isUndated = !rowDate
      const matchedDate =
        !cutoff ||
        (rowDate !== undefined && rowDate >= cutoff) ||
        (filters.includeUndated && isUndated)
      const matchedYear =
        !Number.isFinite(normalizedFilters.publicationYearFrom) ||
        (rowYear !== undefined && rowYear >= normalizedFilters.publicationYearFrom)
      const matched =
        matchedDate &&
        matchedYear &&
        (!normalizedFilters.kdcMajor || rowKdc.startsWith(normalizedFilters.kdcMajor)) &&
        (!normalizedFilters.title || row.normalizedTitle.includes(normalizedFilters.title)) &&
        (!normalizedFilters.author || row.normalizedAuthor.includes(normalizedFilters.author)) &&
        (!normalizedFilters.publisher ||
          row.normalizedPublisher.includes(normalizedFilters.publisher)) &&
        (!normalizedFilters.isbn || row.normalizedIsbn.includes(normalizedFilters.isbn))

      if (matched) {
        if (isUndated) undatedCount += 1
        rows.push(row)
      }
    }

    cached = { rows, undatedCount }
    rememberQueryResult(newReleaseQueryCache, queryKey, cached)
  }

  return {
    rows: cached.rows.slice(offset, offset + pageSize),
    total: cached.rows.length,
    page,
    pageSize,
    undatedCount: cached.undatedCount,
  }
}

function tokenSet(value: string) {
  return new Set(
    normalizeText(value)
      .split(/[^0-9a-z가-힣]+/i)
      .map((token) => token.trim())
      .filter((token) => token.length >= 2),
  )
}

function overlapScore(left: Set<string>, right: Set<string>) {
  if (left.size === 0 || right.size === 0) return 0
  let hit = 0
  for (const token of left) {
    if (right.has(token)) hit += 1
  }
  return hit / Math.max(left.size, right.size)
}

function similarScore(candidate: PurchaseCandidate, row: StoredBookHolding) {
  const candidateTitle = normalizeText(candidate.title)
  const rowTitle = row.normalizedTitle
  const compactCandidateTitle = normalizeCompact(candidate.title)
  const compactRowTitle = normalizeCompact(row.title)
  let score = 0

  if (candidateTitle && candidateTitle === rowTitle) score += 60
  else if (
    compactCandidateTitle.length >= 4 &&
    (compactRowTitle.includes(compactCandidateTitle) ||
      compactCandidateTitle.includes(compactRowTitle))
  ) {
    score += 44
  } else {
    score += overlapScore(tokenSet(candidate.title), tokenSet(row.title)) * 42
  }

  score += overlapScore(tokenSet(candidate.author), tokenSet(row.author)) * 24
  score += overlapScore(tokenSet(candidate.publisher), tokenSet(row.publisher)) * 14
  if (candidate.normalizedIsbn && row.normalizedIsbn.includes(candidate.normalizedIsbn.slice(0, 10))) {
    score += 10
  }

  return score
}

export async function findSimilarHoldings(
  candidate: PurchaseCandidate,
  limit = 3,
): Promise<StoredBookHolding[]> {
  if (!normalizeCompact(candidate.title) && !candidate.normalizedIsbn) return []

  const dataset = await getSearchDataset()
  const scored: Array<{ row: StoredBookHolding; score: number }> = []

  for (const row of dataset.rows) {
    const score = similarScore(candidate, row)
    if (score >= 40) scored.push({ row, score })
  }

  return scored
    .sort((left, right) => right.score - left.score)
    .slice(0, limit)
    .map((item) => item.row)
}

export async function getAllHoldings(): Promise<StoredBookHolding[]> {
  const dataset = await getSearchDataset()
  return dataset.rows
}

export async function clearHoldingsCache() {
  const db = await getDb()
  const transaction = db.transaction(['holdings', 'info'], 'readwrite')
  await Promise.all([
    transaction.objectStore('holdings').clear(),
    transaction.objectStore('info').clear(),
    transaction.done,
  ])
  invalidateRuntimeSearchCaches()
}

export async function resetAllData() {
  await clearHoldingsCache()
  localStorage.removeItem('aladin-ttb-key')
}
