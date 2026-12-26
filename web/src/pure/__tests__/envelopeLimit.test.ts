import { describe, expect, it } from 'vitest'

import { decodeEnvelope, encodeEnvelope } from '@/adapters/files/envelopeCodec'
import { RuntimeDocument } from '@/context/runtimeDocument'
import { envelopeBodyLimit, envelopePayloadLimit } from '@/domain/envelopeLimits'
import { buildEnvelopePackage } from '@/pure/envelope'
import { decodeEnvelopePayload } from '@/render/data/compactSceneDocument'

describe('Envelope 写入端上限与多帧共享调色板往返', () => {
  it('正文和 gzip 载荷各有 128 MiB 硬上限，配置只能收紧正文上限', () => {
    const hardLimit = 128 * 1024 * 1024
    expect(envelopeBodyLimit(hardLimit + 1)).toBe(hardLimit)
    expect(envelopeBodyLimit(Infinity)).toBe(hardLimit)
    expect(envelopeBodyLimit(NaN)).toBe(0)
    expect(envelopePayloadLimit(Uint8Array.of(0x1f, 0x8b), 7)).toBe(hardLimit)
  })

  it('7 字节正文压缩后更大，两套编解码器按原始正文大小互读', async () => {
    const plain = { x: 1 }
    const options = { maxDecompressedBytes: 7 }
    const encoded = encodeEnvelope({ plain }, options)
    if (!encoded.ok) throw new Error(String(encoded.error.params.reason))
    for (const doc of [buildEnvelopePackage(plain, options), encoded.value]) {
      const payload = doc.payload as string
      expect(atob(payload).length).toBeGreaterThan(options.maxDecompressedBytes)
      for (const payloadEncoding of ['gzip+base64', 'base64(json)']) {
        const envelope = { payload, payloadEncoding, meta: {} }
        expect(decodeEnvelope(envelope, options)).toMatchObject({ ok: true, value: { inner: plain } })
        await expect(decodeEnvelopePayload(envelope, options)).resolves.toEqual(plain)
        const smaller = { maxDecompressedBytes: 6 }
        expect(decodeEnvelope(envelope, smaller)).toMatchObject({
          ok: false, error: { params: { reason: 'envelopePayloadTooLarge', maxBytes: 6 } },
        })
        await expect(decodeEnvelopePayload(envelope, smaller)).rejects.toThrow(/超过上限/)
      }
    }
  })

  it('未压缩正文按 UTF-8 字节数限制，即使编码标记为 gzip 也不能越限', async () => {
    const plain = { x: '矿' }
    const utf8 = new TextEncoder().encode(JSON.stringify(plain))
    const envelope = { payloadEncoding: 'gzip+base64', payload: btoa(String.fromCharCode(...utf8)), meta: {} }
    const exact = { maxDecompressedBytes: utf8.byteLength }
    const smaller = { maxDecompressedBytes: utf8.byteLength - 1 }
    expect(decodeEnvelope(envelope, exact)).toMatchObject({ ok: true, value: { inner: plain } })
    await expect(decodeEnvelopePayload(envelope, exact)).resolves.toEqual(plain)
    expect(decodeEnvelope(envelope, smaller)).toMatchObject({
      ok: false, error: { params: { reason: 'envelopePayloadTooLarge' } },
    })
    await expect(decodeEnvelopePayload(envelope, smaller)).rejects.toThrow(/超过上限/)
  })

  it('buildEnvelopePackage 在上限前一字节与刚好到上限通过，超一字节拒绝且带错误码', () => {
    const plain = { id: 'write-edge', data: 'M'.repeat(400) }
    const exactBytes = new TextEncoder().encode(JSON.stringify({ data: plain.data })).byteLength

    expect(buildEnvelopePackage(plain, { maxDecompressedBytes: exactBytes + 1 }).documentFormat).toBe('Envelope')
    expect(buildEnvelopePackage(plain, { maxDecompressedBytes: exactBytes }).documentFormat).toBe('Envelope')

    let caught: (Error & { code?: string; maxBytes?: number; actualBytes?: number }) | null = null
    try {
      buildEnvelopePackage(plain, { maxDecompressedBytes: exactBytes - 1 })
    } catch (e) {
      caught = e as Error & { code?: string; maxBytes?: number; actualBytes?: number }
    }
    expect(caught).not.toBeNull()
    expect(caught?.code).toBe('envelope-payload-too-large')
    expect(caught?.maxBytes).toBe(exactBytes - 1)
    expect(caught?.actualBytes).toBe(exactBytes)
  })

  it('高压缩多帧共享大 NBT 调色板保存时提升至根级并保持紧凑往返可读', () => {
    const bigNbt = {
      id: 'Chest',
      Items: Array.from({ length: 8 }, (_, slot) => ({
        Slot: slot,
        tag: { pages: Array.from({ length: 10 }, () => '一'.repeat(120)) },
      })),
    }
    const rootPalette = [
      { registryId: 'air', meta: 0 },
      { registryId: 'minecraft:chest', meta: 2, renderMode: 'BlockModel', nbt: bigNbt },
    ]
    const frameCount = 40
    const v2 = {
      format_version: '2.0',
      id: 'multi-frame-shared',
      meta: { name: 'multi', author: 'Alice', created_at_ms: 0, description: '', tags: [], origin: { x: 0, y: 0, z: 0 } },
      blockPalette: rootPalette,
      frames: Array.from({ length: frameCount }, (_, index) => ({
        index,
        structure: {
          geometryPhase: 'baked',
          cellGrid: [[[1]]],
        },
      })),
      annotations: [],
      labels: [],
    }

    const doc = RuntimeDocument.fromV2Plain(v2)
    expect(doc).not.toBeNull()
    expect(doc!.frameCount).toBe(frameCount)

    const serialized = doc!.serialize()
    expect(Array.isArray(serialized.blockPalette)).toBe(true)
    const frames = serialized.frames as Array<{ structure?: Record<string, unknown> }>
    expect(frames).toHaveLength(frameCount)
    // 帧内不重复携带 blockPalette，正文保持紧凑而非 N 倍膨胀
    for (const f of frames) {
      expect(f.structure?.blockPalette).toBeUndefined()
    }
    const serializedBytes = new TextEncoder().encode(JSON.stringify(serialized)).byteLength
    const singlePaletteBytes = new TextEncoder().encode(JSON.stringify(rootPalette)).byteLength
    expect(serializedBytes).toBeLessThan(singlePaletteBytes * 3)

    // Envelope 往返后再次解析，帧数与方块完整一致
    const envelope = buildEnvelopePackage(serialized)
    const decoded = decodeEnvelope(envelope)
    expect(decoded.ok).toBe(true)
    if (decoded.ok) {
      const reopened = RuntimeDocument.fromV2Plain(decoded.value.plain)
      expect(reopened).not.toBeNull()
      expect(reopened!.frameCount).toBe(frameCount)
      expect(reopened!.frame(frameCount - 1)?.grid?.at({ x: 0, y: 0, z: 0 })?.name).toBe('chest')
    }
  })
})
