import { isMultipartIndex } from './detect'
import { PART } from './constants'
import { dataPageTitle, normalizeBase } from './titles'

/** 读取/清理历史分片页时允许的最大分片数上限（与 probeLegacyPartTitles 的 32 对齐，避免恶意大索引触发海量请求）。 */
const MAX_READABLE_PART_COUNT = 32

export interface MultipartPartDoc {
  part: number
  base?: string
  partCount?: number
  documentFormat?: string
  payload?: string
}

export function mergeMultipartIndex(
  indexDoc: unknown,
  partDocs: MultipartPartDoc[],
): Record<string, unknown> {
  if (!isMultipartIndex(indexDoc)) {
    return indexDoc as Record<string, unknown>
  }
  const index = indexDoc as Record<string, unknown>
  const n = index.partCount as number
  if (n > MAX_READABLE_PART_COUNT) {
    throw new Error(`分片数量超出允许上限（${n} > ${MAX_READABLE_PART_COUNT}）`)
  }
  const sorted = partDocs.slice().sort((a, b) => a.part - b.part)
  if (sorted.length !== n) {
    throw new Error(`分片数量不匹配：索引 ${n}，实际 ${sorted.length}`)
  }
  const key = (base: string) => base.replace(/[ _]+/g, ' ').trim()
  let payload = ''
  for (const [i, part] of sorted.entries()) {
    if (part.part !== i + 1) throw new Error(`缺少分片 part ${i + 1}`)
    // 历史分片允许省略归属信息，显式声明的内容必须与索引一致。
    if ((part.documentFormat !== undefined && part.documentFormat !== PART) ||
        (part.partCount !== undefined && part.partCount !== n) ||
        (part.base !== undefined && index.base &&
          (typeof part.base !== 'string' || typeof index.base !== 'string' || key(part.base) !== key(index.base)))) {
      throw new Error(`分片 ${i + 1} 与索引不符`)
    }
    if (typeof part.payload !== 'string' || !part.payload.length) {
      throw new Error(`分片 ${i + 1} 缺少正文`)
    }
    payload += part.payload
  }
  return {
    documentFormat: 'Envelope',
    payloadEncoding: index.payloadEncoding ?? 'gzip+base64',
    meta: index.meta ?? {},
    payload,
  }
}

export function partTitlesFromIndex(indexDoc: unknown, base?: string): string[] | null {
  if (!isMultipartIndex(indexDoc)) return null
  const idx = indexDoc as Record<string, unknown>
  const n = idx.partCount as number
  if (n > MAX_READABLE_PART_COUNT) return null
  // 显式路径可能带目录，不能按上传文件名去掉父目录。
  const b = idx.base || normalizeBase(base ?? '')
  if (typeof b !== 'string' || !/\S/.test(b) || /[|#\r\n]/.test(b)) return null
  const out: string[] = []
  for (let i = 1; i <= n; i++) {
    out.push(dataPageTitle(b, `_${String(i).padStart(2, '0')}`))
  }
  return out
}
