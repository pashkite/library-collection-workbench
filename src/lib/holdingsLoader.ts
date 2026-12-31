import type { BootstrapProgress, DataMeta, StoredBookHolding } from '../types/library'
import type { CompactHoldings, HoldingsVersion } from './compactHoldings'
import { getStoredVersion, replaceHoldings, updateStoredMeta } from './libraryDb'

const DATA_PATH = `${import.meta.env.BASE_URL}data`

async function fetchOk(path: string, label: string): Promise<Response> {
  const response = await fetch(path, { cache: 'no-cache' })
  if (!response.ok) {
    throw new Error(`${label} 다운로드에 실패했습니다. HTTP ${response.status}`)
  }
  return response
}

async function readWithProgress(
  response: Response,
  onProgress: (receivedBytes: number) => void,
): Promise<ArrayBuffer> {
  if (!response.body) return response.arrayBuffer()

  const reader = response.body.getReader()
  const chunks: BlobPart[] = []
  let received = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    received += value.byteLength
    onProgress(received)
  }
  return new Blob(chunks).arrayBuffer()
}

export async function bootstrapHoldings(
  onProgress: (progress: BootstrapProgress) => void,
): Promise<{
  meta?: DataMeta
  updated: boolean
  sampleBook?: StoredBookHolding
  warning?: string
}> {
  onProgress({
    stage: '최신 데이터 확인 중...',
    percent: 5,
    processed: 0,
    total: 0,
    message: '소장목록을 준비하고 있습니다.',
  })

  const [storedVersion, remoteMeta, remote] = await Promise.all([
    getStoredVersion(),
    fetchOk(`${DATA_PATH}/holdings.meta.json`, '메타 정보').then(
      (response) => response.json() as Promise<DataMeta>,
    ),
    fetchOk(`${DATA_PATH}/holdings.version.json`, '버전 정보').then(
      (response) => response.json() as Promise<HoldingsVersion>,
    ),
  ])

  // 기준일은 매일 바뀌므로, 도서 내용이 같으면 목록은 다시 받지 않고 기준일만 갱신합니다.
  if (storedVersion === remote.version) {
    await updateStoredMeta(remoteMeta)
    return { meta: remoteMeta, updated: false }
  }

  const reportDownload = (ratio: number) =>
    onProgress({
      stage: '소장목록 다운로드 중...',
      percent: Math.round(10 + Math.min(1, ratio) * 75),
      processed: Math.round(Math.min(1, ratio) * remoteMeta.totalCount),
      total: remoteMeta.totalCount,
      message:
        '최신 소장목록을 내려받아 브라우저에 저장합니다. 다음부터는 목록이 바뀐 경우에만 다시 받습니다.',
    })

  reportDownload(0)
  const response = await fetchOk(
    `${DATA_PATH}/holdings.compact.json?v=${remote.version}`,
    '소장목록',
  )
  let reportedPercent = 0
  const source = await readWithProgress(response, (received) => {
    const percent = Math.floor((received / remote.bytes) * 100)
    if (percent === reportedPercent) return
    reportedPercent = percent
    reportDownload(received / remote.bytes)
  })
  const data = JSON.parse(new TextDecoder().decode(source)) as CompactHoldings
  const totalCount = data.columns.title.length

  if (totalCount === 0) {
    throw new Error('소장목록 JSON에 저장할 도서 데이터가 없습니다.')
  }

  onProgress({
    stage: '브라우저 저장소에 저장 중...',
    percent: 90,
    processed: totalCount,
    total: totalCount,
    message: '검색과 중복 검토에 사용할 데이터를 브라우저에 저장하고 있습니다.',
  })

  const meta = { ...remoteMeta, totalCount }
  const sampleBook = await replaceHoldings(source, data, meta)
  return { meta, updated: true, sampleBook }
}
