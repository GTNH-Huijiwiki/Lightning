import { describe, expect, it } from 'vitest'
import { RuntimeDocument } from '@/context/runtimeDocument'
import { WorldParser } from '@/context/parsers/builtinParsers'
import { MultiblockParser } from '@/context/parsers/multiblockParser'
import { readEnvelopeLayers } from '@/render/data/compactSceneDocument'
import tierOnly from './fixtures/multiblock-tier-only.json'

describe('V2 调色板兼容', () => {
  const air = { registryId: 'air', meta: 0 }
  const origin = { x: 0, y: 0, z: 0 }

  it('共享表逐帧只缓存实际引用的非空气槽，同名不同 NBT 的槽位保持独立', async () => {
    const count = 240
    const width = 32
    const blockPalette = [air, ...Array.from({ length: count * width }, (_, slot) => ({
      registryId: 'test:machine', meta: 1, nbt: { slot },
    }))]
    const frames = Array.from({ length: count }, (_, index) => {
      const slots = Array.from({ length: width }, (_, x) => index * width + x + 1)
      return { index, structure: { cellGrid: [[[...slots, slots[0], 0]]] } }
    })
    const world = { id: 'sparse', blockPalette, frames }
    for (const doc of [RuntimeDocument.fromV2Plain({ ...world, format_version: '2.0' }), await WorldParser.parse(world)]) {
      const grids = doc!.frames.map(f => f.grid!)
      expect(grids.reduce((n, grid) => n + grid.getPaletteCache().size, 0)).toBe(count * width)
      for (const [index, grid] of grids.entries()) {
        const read = (x: number) => {
          const slot = grid.at({ x, y: 0, z: 0 })!.paletteIndex!
          return grid.getPaletteCache().get(`#${slot}`)?.nbt?.slot
        }
        expect(Array.from({ length: width }, (_, x) => read(x)))
          .toEqual(Array.from({ length: width }, (_, x) => index * width + x))
        expect(read(width)).toBe(index * width)
        expect(grid.at({ x: width + 1, y: 0, z: 0 })).toBeNull()
      }
    }
  })

  it('原有 World 的展示字段以根为准，不能用同名编辑器元数据覆盖', async () => {
    const world = {
      id: 'world', label: '标题', author: '作者', description: '说明',
      meta: { name: 'old', author: 'old', description: 'old' },
      blockPalette: [air], frames: [{ structure: { cellGrid: [[[0]]] } }],
    }
    const doc = await WorldParser.parse(world)
    expect(doc?.meta).toMatchObject({ name: world.label, author: world.author, description: world.description })
  })

  it('共享根表重排后，根网格和首帧仍指向同一个方块', () => {
    const stone = { registryId: 'minecraft:stone', meta: 0 }
    const diamond = { registryId: 'minecraft:diamond_block', meta: 0 }
    const raw = {
      format_version: '2.0',
      blockPalette: [air, diamond, stone],
      cellGrid: [[[2]]],
      frames: [2, 1].map((idx, index) => ({ index, structure: { cellGrid: [[[idx]]] } })),
    }
    const saved = RuntimeDocument.fromV2Plain(raw)!.serialize()
    const frames = saved.frames as Array<{ structure: { cellGrid: number[][][] } }>
    expect(saved.blockPalette).toEqual([air, stone, diamond])
    expect(saved.cellGrid).toEqual(frames[0]!.structure.cellGrid)
    expect(saved.cellGrid).toEqual([[[1]]])
    expect(frames[1]!.structure.cellGrid).toEqual([[[2]]])
    expect(RuntimeDocument.fromV2Plain(saved)!.serialize()).toEqual(saved)
    expect(raw.cellGrid).toEqual([[[2]]])
  })

  it('旧单帧局部表优先，根级兼容网格和调色板一起更新', () => {
    const stone = { registryId: 'minecraft:stone', meta: 0 }
    const saved = RuntimeDocument.fromV2Plain({
      format_version: '2.0',
      blockPalette: [air, { registryId: 'minecraft:diamond_block', meta: 0 }],
      cellGrid: [[[1]]],
      frames: [{ structure: { cellGrid: [[[0, 1]]], blockPalette: [air, stone] } }],
    })!.serialize()
    expect(saved.cellGrid).toEqual([[[0, 1]]])
    expect(saved.blockPalette).toEqual([air, stone])
  })

  it('同一文档中，旧帧优先取局部表，新帧可共用根表', () => {
    const structure = { geometryPhase: 'baked', cellGrid: [[[1]]] }
    const doc = RuntimeDocument.fromV2Plain({
      format_version: '2.0',
      id: 'mixed',
      blockPalette: [air, { registryId: 'minecraft:diamond_block', meta: 1 }],
      frames: [
        { index: 0, structure: { ...structure, blockPalette: [air, { registryId: 'minecraft:stone', meta: 3 }] } },
        { index: 1, structure },
      ],
    })!
    const blocks = (d: RuntimeDocument) => d.frames.map(f => f.grid?.at(origin)?.meta)
    expect(blocks(doc)).toEqual([3, 1])
    expect(blocks(RuntimeDocument.fromV2Plain(doc.serialize())!)).toEqual([3, 1])
  })

  it('多方块根表用于通道装配，兼容性回退不会把取证网格变成普通帧', async () => {
    const { inner, plain } = await readEnvelopeLayers(tierOnly)
    const frames = (plain.frames as Record<string, unknown>[]).map((f, i) => i === 0
      ? { ...f, structure: { geometryPhase: 'baked', cellGrid: [[[1]]] } }
      : f)
    const doc = RuntimeDocument.fromV2Plain(
      { ...plain, format_version: '2.0', frames },
      { multiblockSource: { ...inner, frames } },
    )!
    expect(doc.isMultiblock).toBe(true)
    expect(doc.frames[0]?.grid).toBeNull()
    expect(doc.frames[0]?.multiblock).toBeTruthy()
    const saved = doc.serialize()
    expect(saved).not.toHaveProperty('cellGrid')
    expect(saved.blockPalette).toEqual(inner.blockPalette)
    expect((saved.frames as Record<string, unknown>[])[0]?.structure).toEqual(frames[0]?.structure)
  })

  it('多方块帧即使自带局部表也只保留参考结构，未用表项、下标和扩展字段均不变', async () => {
    const { plain } = await readEnvelopeLayers(tierOnly)
    const structure = {
      geometryPhase: 'baked',
      cellGrid: [[[2]]],
      blockPalette: [air, { registryId: 'minecraft:diamond_block', meta: 0 }, { registryId: 'minecraft:stone', meta: 0 }],
      extraKey: 'unchanged',
    }
    const frames = (plain.frames as Record<string, unknown>[]).map((f, i) => i === 0 ? { ...f, structure } : f)
    const original = structuredClone(frames)
    const doc = (await MultiblockParser.parse({ ...plain, frames }))!
    expect(doc.isMultiblock).toBe(true)
    expect(doc.frames.every(f => f.multiblock && f.grid === null)).toBe(true)
    const saved = doc.serialize()
    expect(saved).not.toHaveProperty('cellGrid')
    expect(saved.blockPalette).toEqual(plain.blockPalette)
    expect(saved.frames).toEqual(original)
  })
})
