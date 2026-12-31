import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { Plugin } from 'vite'
import { encodeHoldings, type HoldingsVersion } from '../src/lib/compactHoldings'
import type { BookHolding } from '../src/types/library'

const SOURCE_PATH = 'public/data/holdings.latest.json'
const COMPACT_FILE = 'data/holdings.compact.json'
const VERSION_FILE = 'data/holdings.version.json'

async function createFiles(): Promise<Record<string, string>> {
  const rows = JSON.parse(await readFile(SOURCE_PATH, 'utf-8')) as BookHolding[]
  if (rows.length === 0) throw new Error(`${SOURCE_PATH}에 도서 데이터가 없습니다.`)

  const data = encodeHoldings(rows)
  const version = createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 16)
  const compact = JSON.stringify({ version, ...data })
  const info: HoldingsVersion = { version, bytes: Buffer.byteLength(compact) }

  return { [COMPACT_FILE]: compact, [VERSION_FILE]: JSON.stringify(info) }
}

/** holdings.latest.json을 브라우저용 경량 파일로 변환합니다. 원본 파일은 바꾸지 않습니다. */
export function compactHoldings(): Plugin {
  return {
    name: 'compact-holdings',
    async generateBundle() {
      for (const [fileName, source] of Object.entries(await createFiles())) {
        this.emitFile({ type: 'asset', fileName, source })
      }
    },
    configureServer(server) {
      let files: ReturnType<typeof createFiles> | undefined
      server.middlewares.use((request, response, next) => {
        const path = request.url?.split('?')[0] ?? ''
        const fileName = [COMPACT_FILE, VERSION_FILE].find((name) => path.endsWith(`/${name}`))
        if (!fileName) return next()

        files ??= createFiles()
        files.then((result) => {
          response.setHeader('Content-Type', 'application/json')
          response.end(result[fileName])
        }, next)
      })
    },
  }
}
