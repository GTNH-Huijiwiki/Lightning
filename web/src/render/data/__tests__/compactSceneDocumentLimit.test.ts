import pako from 'pako'
import { describe, expect, it } from 'vitest'

import {
  MAX_ENVELOPE_DECOMPRESSED_BYTES,
  decodeEnvelopePayload,
} from '@/render/data/compactSceneDocument'
import { COMPACT_PAYLOAD_ENCODING } from '@/render/schema/types'

function bytesToBase64(bytes: Uint8Array): string {
  let bin = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(bin)
}

describe('compactSceneDocument 流式解压字节上限防护', () => {
  it('默认上限为 128 MiB', () => {
    expect(MAX_ENVELOPE_DECOMPRESSED_BYTES).toBe(128 * 1024 * 1024)
  })

  it('超过解压上限的 gzip 载荷在 DecompressionStream 读取阶段即中止并报错', async () => {
    const bigJson = JSON.stringify({ pad: 'Z'.repeat(256 * 1024) })
    const b64 = bytesToBase64(pako.gzip(new TextEncoder().encode(bigJson)))
    await expect(
      decodeEnvelopePayload(
        {
          payloadEncoding: COMPACT_PAYLOAD_ENCODING,
          meta: { id: 'bomb' },
          payload: b64,
        },
        { maxDecompressedBytes: 64 * 1024 },
      ),
    ).rejects.toThrow(/超过上限/)
  })

  it('合法小型 gzip 载荷正常解码', async () => {
    const json = JSON.stringify({ geometryPhase: 'baked', frames: [] })
    const b64 = bytesToBase64(pako.gzip(new TextEncoder().encode(json)))
    const decoded = await decodeEnvelopePayload(
      {
        payloadEncoding: COMPACT_PAYLOAD_ENCODING,
        meta: { id: 'ok' },
        payload: b64,
      },
      { maxDecompressedBytes: 64 * 1024 },
    )
    expect(decoded.geometryPhase).toBe('baked')
  })

  it('精确字节边界：上限前一字节与刚好到上限通过，超一字节拒绝', async () => {
    const json = JSON.stringify({ geometryPhase: 'baked', pad: 'K'.repeat(300) })
    const utf8 = new TextEncoder().encode(json)
    const exactBytes = utf8.byteLength
    const b64 = bytesToBase64(pako.gzip(utf8))

    const okPlus1 = await decodeEnvelopePayload(
      { payloadEncoding: COMPACT_PAYLOAD_ENCODING, meta: { id: 'e1' }, payload: b64 },
      { maxDecompressedBytes: exactBytes + 1 },
    )
    expect(okPlus1.pad).toBe('K'.repeat(300))

    const okExact = await decodeEnvelopePayload(
      { payloadEncoding: COMPACT_PAYLOAD_ENCODING, meta: { id: 'e2' }, payload: b64 },
      { maxDecompressedBytes: exactBytes },
    )
    expect(okExact.pad).toBe('K'.repeat(300))

    await expect(
      decodeEnvelopePayload(
        { payloadEncoding: COMPACT_PAYLOAD_ENCODING, meta: { id: 'e3' }, payload: b64 },
        { maxDecompressedBytes: exactBytes - 1 },
      ),
    ).rejects.toThrow(/超过上限/)
  })
})
