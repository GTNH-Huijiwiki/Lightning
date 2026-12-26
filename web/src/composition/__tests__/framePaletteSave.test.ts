import { describe, expect, it } from 'vitest'
import { plainRootOf } from '@/adapters/plainRoot'
import { adoptLoadedDocument } from '@/composition/documentLoad'
import { projectKernelSaveView } from '@/composition/saveProjection'
import { createParserRegistry } from '@/context/parserRegistry'
import { V2PlainParser, WorldParser, createEnvelopeParser } from '@/context/parsers/builtinParsers'
import { buildEnvelopePackage } from '@/pure/envelope'
import { KERNEL_CONTEXT_ID, KERNEL_DOCUMENT_ID, KernelSession } from '@/runtime/kernelSession'
import fixture from '../../../e2e/fixtures/parts-ae2-multibox.v2.json'

async function save(raw: unknown) {
  const parsers = createParserRegistry()
  parsers.register(V2PlainParser)
  parsers.register(createEnvelopeParser(parsers))
  parsers.register(WorldParser)
  const { document } = await parsers.detectAndParse(raw)
  if (!document) throw new Error('场景解析失败')
  const kernel = new KernelSession({ documentId: KERNEL_DOCUMENT_ID, contextId: KERNEL_CONTEXT_ID, capabilities: [] })
  try {
    const log = { info() {}, warn() {} }
    expect(adoptLoadedDocument({ kernel, log }, document, plainRootOf(raw), 'palette')).toBe(true)
    const result = projectKernelSaveView(kernel)
    if (!result.ok) throw new Error(result.detail)
    return JSON.parse(JSON.stringify(result.plain))
  } finally {
    kernel.dispose()
  }
}

describe('多帧调色板保存兼容性', () => {
  const { blockPalette, partLists } = fixture.frames[0]!.structure
  const [air, host, stone] = blockPalette
  const first = { ...host, nbt: { id: 1 } }
  const second = { ...host, nbt: { id: 2 } }
  const palette = [air, second, stone, first]

  for (const shape of ['局部 V2', '共享 V2', '共享 World']) {
    it(`${shape} 经内核、Plain 和 Envelope 重开，逐格保留几何、NBT、部件与帧时长`, async () => {
      const local = shape === '局部 V2'
      const raw = {
        ...(shape === '共享 World' ? {} : { format_version: '2.0' }),
        id: fixture.id, materialPalette: fixture.materialPalette, textureBlobs: fixture.textureBlobs,
        meta: { ...fixture.meta, extension: 123 }, extension: { keep: true },
        annotations: [], labels: [],
        // 局部 V2 也可能有根级首帧副本，不能仅按根表是否存在选择共享编码。
        blockPalette: palette, cellGrid: [[[3, 2]]],
        frames: [0, 1].map(index => ({
          index, label: `帧 ${index}`, durationMs: 100 + index,
          structure: {
            geometryPhase: 'baked', ...(local ? { blockPalette: palette } : {}),
            cellGrid: [[index === 0 ? [3, 2] : [2, 1]]],
            cellPartsGrid: [[index === 0 ? [0, -1] : [-1, 0]]], partLists,
          },
        })),
      }
      const plain = await save(raw)
      expect(plain.meta).toEqual(raw.meta)
      expect(plain.extension).toEqual(raw.extension)
      expect(V2PlainParser.detect(plain)).toBe(local)
      expect(WorldParser.detect(plain)).toBe(!local)
      expect(plain.blockPalette).toHaveLength(local ? 3 : 4)
      expect(plain.cellGrid).toEqual(plain.frames[0].structure.cellGrid)
      for (const { index, label, durationMs, structure } of raw.frames) {
        const saved = plain.frames[index]
        expect(saved).toMatchObject({ index, label, durationMs })
        expect(saved.structure.cellPartsGrid).toEqual(structure.cellPartsGrid)
        expect(saved.structure.partLists).toEqual(partLists)
        if (local) expect(saved.structure.blockPalette).toHaveLength(3)
        else expect(saved.structure).not.toHaveProperty('blockPalette')
        const entries = local ? saved.structure.blockPalette : plain.blockPalette
        const row = saved.structure.cellGrid[0][0]
        const cable = entries[row[index]]
        expect(cable.nbt).toEqual({ id: index + 1 })
        expect(cable.geometry.quads).toHaveLength(host!.geometry.quads.length)
        expect(entries[row[1 - index]].registryId).toBe(stone!.registryId)
      }
      expect(await save(plain)).toEqual(plain)
      expect(await save(buildEnvelopePackage(plain))).toEqual({ ...plain, documentFormat: 'Plain' })
    })
  }
})
