/** 未压缩的 JSON 正文与 base64 解码所得载荷分别受限，gzip 头尾只计入后者。 */
export const MAX_ENVELOPE_DECOMPRESSED_BYTES = 128 * 1024 * 1024
export const MAX_ENVELOPE_PAYLOAD_BYTES = 128 * 1024 * 1024
/** 在 atob 分配内存前先排除过长输入，解码后再按精确字节数检查。 */
export const MAX_ENVELOPE_BASE64_LENGTH = 4 * Math.ceil(MAX_ENVELOPE_PAYLOAD_BYTES / 3)

/** 可选上限只能收紧正文限制。负值和 NaN 均拒绝非空正文。 */
export function envelopeBodyLimit(requested = MAX_ENVELOPE_DECOMPRESSED_BYTES): number {
  return requested >= 0 ? Math.min(requested, MAX_ENVELOPE_DECOMPRESSED_BYTES) : 0
}

/** 两种编码标记都允许直读 JSON。只有 gzip 头可延后到流式解压时再检查正文大小。 */
export function envelopePayloadLimit(bytes: Uint8Array, bodyLimit: number): number {
  return bytes[0] === 0x1f && bytes[1] === 0x8b ? MAX_ENVELOPE_PAYLOAD_BYTES : bodyLimit
}
