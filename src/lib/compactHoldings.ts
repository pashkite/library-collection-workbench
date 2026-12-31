import type { BookHolding, StoredBookHolding } from '../types/library'
import { isBookIsbn, toStoredHolding } from '../utils/normalize'

const COLUMNS = [
  'title',
  'author',
  'publisher',
  'publicationYear',
  'isbn',
  'kdc',
  'callNumber',
  'shelfName',
  'registeredAt',
  'registrationNumber',
] as const

/** 빌드할 때 holdings.latest.json에서 만드는 전송·저장용 열 단위 형식입니다. */
export interface CompactHoldings {
  /** 도서 내용이 같으면 항상 같은 값입니다. */
  version: string
  libCode: string
  libraryName: string
  columns: Record<(typeof COLUMNS)[number], string[]>
}

export interface HoldingsVersion {
  version: string
  /** 압축을 푼 파일 크기. 다운로드 진행률 계산에 사용합니다. */
  bytes: number
}

export function encodeHoldings(rows: BookHolding[]): Omit<CompactHoldings, 'version'> {
  // 화면 기본 순서를 미리 맞춰 브라우저에서 정렬하지 않게 합니다.
  // 표지가 거의 없는 DVD 등이 첫 화면을 채우지 않도록 도서 ISBN이 있는 자료를 앞에 둡니다.
  const sorted = rows
    .map((row, index) => ({
      row,
      key: `${isBookIsbn(row.isbn) ? 0 : 1}${toStoredHolding(row, index, '').id}`,
    }))
    .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0))
    .map(({ row }) => row)

  return {
    libCode: rows[0]?.libCode ?? '',
    libraryName: rows[0]?.libraryName ?? '',
    columns: Object.fromEntries(
      COLUMNS.map((column) => [column, sorted.map((row) => row[column] ?? '')]),
    ) as CompactHoldings['columns'],
  }
}

export function decodeHoldings(
  { libCode, libraryName, columns }: CompactHoldings,
  baseDate: string,
): StoredBookHolding[] {
  return columns.title.map((title, index) =>
    toStoredHolding(
      {
        title,
        author: columns.author[index],
        publisher: columns.publisher[index],
        publicationYear: columns.publicationYear[index],
        isbn: columns.isbn[index],
        kdc: columns.kdc[index],
        callNumber: columns.callNumber[index],
        shelfName: columns.shelfName[index],
        registeredAt: columns.registeredAt[index],
        registrationNumber: columns.registrationNumber[index],
        libCode,
        libraryName,
      },
      index,
      baseDate,
    ),
  )
}
