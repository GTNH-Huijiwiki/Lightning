/**
 * Envelope 信封构建与元数据 patch（纯函数，不依赖浏览器 API）。
 */

import pako from 'pako'

import { envelopeBodyLimit, MAX_ENVELOPE_PAYLOAD_BYTES } from '@/domain/envelopeLimits'
import {
  ENVELOPE_META_KEYS,
  ROOT_META_FORM_KEYS,
  omitEnvelopeMetaKeys,
  pickEnvelopeMeta,
  type RootMetaFormKey,
} from '@/pure/envelopeMetaKeys'
import { isEnvelopeDocument } from '@/render/data/compactSceneDocument'
import type { EnvelopeDocument } from '@/render/schema/types'
import { COMPACT_PAYLOAD_ENCODING } from '@/render/schema/types'

export type { RootMetaFormKey }

function uint8ToBase64(bytes: Uint8Array): string {
  let bin = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(bin)
}

/** 合并表单字段到 Plain 文档根级。纯函数，不修改入参。 */
export function mergeRootStringFields(
  document: unknown,
  fields: Record<RootMetaFormKey, string>,
): Record<string, unknown> {
  if (document === null || typeof document !== 'object' || Array.isArray(document)) {
    throw new Error('document 须为非 null 对象')
  }
  const doc = { ...(document as Record<string, unknown>) }
  for (const k of ROOT_META_FORM_KEYS) {
    const v = fields[k]
    if (v === '') {
      delete doc[k]
    } else {
      doc[k] = v
    }
  }
  return doc
}

/** 元数据 patch：浅合并到 Plain 文档根级。纯函数，不修改入参。 */
export function patchSceneMetadataRoot(
  document: unknown,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  if (document === null || typeof document !== 'object' || Array.isArray(document)) {
    throw new Error('document 须为非 null 对象')
  }
  return { ...(document as Record<string, unknown>), ...patch }
}

export interface BuildEnvelopeOptions {
  metaKeys?: readonly string[]
  /** 未压缩正文 UTF-8 字节上限，可收紧默认的 128 MiB 硬上限。 */
  maxDecompressedBytes?: number
}

function checkEnvelopeSize(kind: string, actualBytes: number, maxBytes: number): void {
  if (actualBytes <= maxBytes) return
  const err = new Error(
    `Envelope ${kind}体积（${actualBytes} 字节）超过可读上限（${maxBytes} 字节），已中止写入以避免保存后无法重新打开；请改用导出 Plain JSON 或拆分为多个较小结构。`,
  )
  throw Object.assign(err, { code: 'envelope-payload-too-large', maxBytes, actualBytes })
}

/** 将 Plain 文档打包为 Envelope 信封。纯函数。 */
export function buildEnvelopePackage(
  document: unknown,
  options: BuildEnvelopeOptions = {},
): EnvelopeDocument {
  if (isEnvelopeDocument(document)) {
    throw new Error('buildEnvelopePackage 仅接受 Plain 形文档')
  }
  const keys = options.metaKeys ?? ENVELOPE_META_KEYS
  const maxBytes = envelopeBodyLimit(options.maxDecompressedBytes)
  const src = document as Record<string, unknown>
  const meta = pickEnvelopeMeta(src, keys)
  const body = omitEnvelopeMetaKeys(src, keys)
  const utf8 = new TextEncoder().encode(JSON.stringify(body))
  checkEnvelopeSize('正文未压缩', utf8.byteLength, maxBytes)
  const gz = pako.gzip(utf8)
  checkEnvelopeSize('gzip 载荷', gz.byteLength, MAX_ENVELOPE_PAYLOAD_BYTES)
  const b64 = uint8ToBase64(gz)
  return {
    documentFormat: 'Envelope',
    payloadEncoding: COMPACT_PAYLOAD_ENCODING,
    meta,
    payload: b64,
  }
}
