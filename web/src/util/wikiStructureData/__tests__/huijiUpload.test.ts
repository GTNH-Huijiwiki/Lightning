// @vitest-environment jsdom
import { atob, Blob } from 'node:buffer'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DecompressionStream } from 'node:stream/web'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { plainRootOf } from '@/adapters/plainRoot'
import { createParserRegistry } from '@/context/parserRegistry'
import {
  createEnvelopeParser, StructureDataParser, V2PlainParser, WorldParser,
} from '@/context/parsers/builtinParsers'
import { MAX_ENVELOPE_DECOMPRESSED_BYTES } from '@/domain/envelopeLimits'
import { buildEnvelopePackage } from '@/pure/envelope'
import { validatePackedSceneDocument } from '@/render/data/bundleResolve'
import { makeAdoptedKernelReadHost } from '@/runtime/__tests__/kernelReadTestHost'
import tierOnly from '@/context/__tests__/fixtures/multiblock-tier-only.json'
import overlap from '@/context/__tests__/fixtures/multiblock-lsc-overlap.json'
import oldExport from '../../../../data/scenes/export.json'
import multiblock from '../../../../data/scenes/builtin-multiblock-ebf.json'
import animated from '../../../../data/scenes/builtin-animated-texture.json'

const dir = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../../scripts/huiji')
const read = (name: string) => readFileSync(resolve(dir, name + '.js'), 'utf8').replace(/\r\n/g, '\n')
const shared = read('structureDataMultipart')
const uploader = read('StructureRenderUpload')
const target = 'Data:Structures/Demo.json'
const partTitles = ['Data:Structures/Demo_01.json', 'Data:Structures/Demo_02.json']
const availableParts = {
  normalized: [{ from: partTitles[1], to: '数据:Structures/Demo 02.json' }],
  pages: {
    '-2': { title: '数据:Structures/Demo 02.json', missing: true },
    '-1': { title: 'Data:Structures/Demo 01.json', missing: '' },
  },
}

// jsdom 没有 Blob.stream，给读取器和灰机脚本提供相同的浏览器流 API。
beforeEach(() => {
  vi.stubGlobal('Blob', Blob)
  vi.stubGlobal('DecompressionStream', DecompressionStream)
  vi.stubGlobal('atob', atob)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

// 选实际烘焙过的方块，否则仅凭注册名能解析帧，却无法从内核取得渲染定义。
const { blockPalette, materialPalette, textureBlobs } = plainRootOf(oldExport)!
const resources = { materialPalette, textureBlobs }
const cellGrid = [[[1, 0]]]
const plain = { ...resources, geometryPhase: 'baked', cellGrid, blockPalette }
const world = { ...resources, id: 'World', blockPalette, frames: [{ structure: { geometryPhase: 'baked', cellGrid } }] }
const v2 = { ...resources, format_version: '2.0', blockPalette, frames: [{ structure: { cellGrid } }, { structure: plain }] }
const declaration = JSON.parse(Buffer.from(tierOnly.payload, 'base64').toString())
const bareMulti = { ...declaration, documentShape: 'multiblock' }
const multiWithWarning = structuredClone(bareMulti)
multiWithWarning.multiblock.backbone.sizeSteps[0].w += 1
delete multiWithWarning.frames[0].runstate
multiWithWarning.frames.pop()

const coupled = { ...JSON.parse(Buffer.from(overlap.payload, 'base64').toString()), documentShape: 'multiblock' }
const usingRole = structuredClone(bareMulti)
const rule = usingRole.multiblock.rules[0]
delete rule.index
rule.indexRole = 'core'
for (const frame of usingRole.frames) frame.rules = [{ id: rule.id, order: 0 }]

function envelope(body: unknown, gzip = true, meta: object = {}) {
  const bytes = Buffer.from(JSON.stringify(body))
  return {
    documentFormat: 'Envelope', meta, payloadEncoding: gzip ? 'gzip+base64' : 'base64(json)',
    payload: (gzip ? gzipSync(bytes) : bytes).toString('base64'),
  }
}

type Edit = { title: string; text: string; createonly?: number }
function response(data: object) {
  return {
    done(fn: (result: object) => void) { fn(data); return this },
    fail() { return this },
  }
}

function uploadHost(older = false, parts: object = availableParts) {
  const posts: Edit[] = []
  const api = {
    get: vi.fn(({ titles }: { titles: string }) => titles === partTitles.join('|') ? response({ query: parts }) : response({
      query: { pages: { 1: { title: target, revisions: [{ revid: 76, slots: { main: { '*': JSON.stringify(oldExport) } } }] } } },
    })),
    postWithToken: vi.fn((_token: string, edit: Edit) => {
      posts.push(edit)
      return response({ edit: { result: 'Success', newrevid: 77 } })
    }),
  }
  const host = {} as {
    WSRStructureData: {
      MAX_PART_COUNT: number
      MAX_READ_PART_COUNT: number
      planUpload(base: string, doc: object): { mode: string }
      mergeMultipartIndex(index: object, parts: object[]): object
    }
    StructureRenderUpload: {
      runUpload(options: object, done: () => void, fail: (err: Error) => void): void
      mountUploadPanel(root: HTMLElement): void
    }
  } & Record<string, unknown>
  Object.assign(host, { atob, Blob, TextDecoder, DecompressionStream })
  const env = { window: host, document, FileReader, TextEncoder, $: () => {}, mw: { Api: function () { return api } } }
  runInNewContext(shared, env)
  const sd = host.WSRStructureData
  if (older) {
    // 旧版只分片，不检查正文。若把校验只加在新版 planUpload，坏文件会真的进入写请求。
    sd.planUpload = (base, doc) => ({ mode: 'single', base, pages: [{ title: target, text: JSON.stringify(doc) }] })
  }
  runInNewContext(uploader, env)
  const panel = host.StructureRenderUpload
  function upload(doc: unknown) {
    const file = new File([JSON.stringify(doc)], 'Demo.json')
    return new Promise<void>((done, fail) => panel.runUpload({ file, api, overwrite: true }, done, fail))
  }
  return { host, sd, panel, api, posts, upload }
}

function productionParsers() {
  const registry = createParserRegistry()
  registry.register(V2PlainParser)
  registry.register(createEnvelopeParser(registry))
  registry.register(WorldParser)
  registry.register(StructureDataParser)
  return registry
}

async function openInWorkbench(doc: object) {
  const source = plainRootOf(doc)
  expect(source).toBeDefined()
  validatePackedSceneDocument(source)
  const parsed = await productionParsers().detectAndParse(doc)
  expect(parsed.error).toBeUndefined()
  // 得到多方块帧声明不代表工作台能按初始选择装配它。必须经实际内核采纳、投影。
  const host = makeAdoptedKernelReadHost(parsed.document!, source)
  try {
    expect(host.session?.hasAdoptedContent()).toBe(true)
    const face = host.ctx.kernelRenderSourceFace()!
    expect(face.frameCount).toBeGreaterThan(0)
    const grids = Array.from({ length: face.frameCount }, (_, i) => {
      const definition = face.definitionAt(i)!.definition
      return definition.cellGrid.flat(2).map(n => definition.blockPalette[n]!.registryId)
    })
    const { plain } = host.ctx.plainForSave()
    expect(plain).not.toBeNull()
    return { grids, plain }
  } finally {
    host.dispose()
  }
}

async function expectReadable(doc: object) {
  const before = await openInWorkbench(doc)
  const after = await openInWorkbench(buildEnvelopePackage(before.plain))
  expect(after.grids).toEqual(before.grids)
}

const gzipBytes = Buffer.from(oldExport.payload, 'base64')
const corrupt = Buffer.from(gzipBytes)
corrupt[corrupt.length - 8] ^= 1
const mb = coupled.multiblock
const changeDeclaration = (fields: object) => ({ ...coupled, multiblock: { ...mb, ...fields } })
const changeRule = (fields: object) => changeDeclaration({ rules: [{ ...mb.rules[0], ...fields }, ...mb.rules.slice(1)] })
const changePair = (fields: object) => changeDeclaration({ couplings: [{ ...mb.couplings[0], ...fields }] })
const changeFrame = (fields: object) => ({ ...coupled, frames: [{ ...coupled.frames[0], ...fields }, ...coupled.frames.slice(1)] })
const missingRole = structuredClone(usingRole)
missingRole.multiblock.rules[0].indexRole = 'MISSING'
const wrongStep = structuredClone(usingRole)
delete wrongStep.multiblock.backbone.sizeSteps.at(-1).roles.core
const dormantRole = structuredClone(missingRole)
dormantRole.multiblock.rules[0].guard = { clauses: [{ channel: 'structTier', min: 4 }] }
const initialFrameMissing = { ...bareMulti, frames: bareMulti.frames.slice(1) }
const fallbackVariant = structuredClone(bareMulti)
fallbackVariant.multiblock.variants.shift()
fallbackVariant.frames.shift()
fallbackVariant.frames.pop()
const couplingOutOfRange = changePair({ a: 'height', b: 'glass', requires: 'eq' })
const assemblyFailures: [string, object][] = [
  ['规则需要的骨架角色不存在', missingRole],
  ['初始变体没有对应的帧', initialFrameMissing],
  ['耦合使玻璃档位超出索引表', couplingOutOfRange],
  ['生效的 fill 规则缺选区', changeRule({ sel: undefined })],
]
const diamondAtZero = [{ registryId: 'minecraft:diamond_block', meta: 0 }]

// 让生产解析器也读同一份坏输入，避免参考脚本自行定义一套更窄的「可读」范围。
const parseFailures: [string, object][] = [
  ['单结构说明网格非数组', { ...plain, cellTooltipGrid: {} }],
  ['单结构被元数据判别为多方块', { ...plain, meta: { documentShape: 'multiblock' } }],
  ['信封合并后说明网格错误', envelope(plain, true, { cellTooltipGrid: [{}] })],
  ['World 说明行非数组', { ...world, cellTooltipGrid: [[{}]] }],
  ['多方块纹理表非数组', envelope({ ...declaration, textureBlobs: {} }, false, tierOnly.meta)],
  ['多方块材质表非数组', { ...bareMulti, materialPalette: {} }],
  ['多方块说明池为 null', { ...bareMulti, tooltipPalette: null }],
  ['未知耦合模式', changeDeclaration({ couplingMode: 'bad' })],
  ['耦合通道不存在', changePair({ b: 'absent' })],
  ['耦合比较符不存在', changePair({ requires: 'gte' })],
  ['帧规则顺序非数值', changeFrame({ rules: [{ id: mb.rules[0].id, order: '0' }] })],
  ['帧缺骨架阶', changeFrame({ stepIndex: undefined })],
  ['帧时长非数值', changeFrame({ durationMs: '5' })],
  ['规则选区非对象', changeRule({ sel: 'x' })],
  ['规则选区坐标非整数', changeRule({ sel: { x: [0.5] } })],
  ['规则别名非数值', changeRule({ indexAliases: { 1: '2' } })],
  ['规则索引表过短', changeRule({ channel: 'glass', indexTable: [0, 1] })],
  ['守卫条件阈值非数值', changeRule({ guard: { clauses: [{ channel: 'glass', min: '2' }] } })],
  ['通道域为 null', changeDeclaration({ channels: [{ ...mb.channels[0], domain: null }, ...mb.channels.slice(1)] })],
  ['变体值为 null', changeDeclaration({ variants: [{ ...mb.variants[0], values: null }, ...mb.variants.slice(1)] })],
  ['备注非数组', changeDeclaration({ notes: 'oops' })],
  ['图例文字非字符串', changeDeclaration({ opsLegend: { test: 1 } })],
  ['错误的运行态覆盖', changeDeclaration({ viewerSemantics: { runstateCoverage: [] } })],
  ['档位抽样非数值', changeDeclaration({ tierSample: ['1'] })],
]

it.each(parseFailures)('%s 确实被生产解析器拒绝', async (_label, doc) => {
  expect((await productionParsers().detectAndParse(doc)).document).toBeNull()
})

it.each(assemblyFailures)('%s 可以解析出声明，但生产工作台无法装配', async (_label, doc) => {
  const parsed = await productionParsers().detectAndParse(doc)
  expect(parsed.error).toBeUndefined()
  const host = makeAdoptedKernelReadHost(parsed.document!, plainRootOf(doc))
  try {
    expect(host.session?.hasAdoptedContent()).toBe(false)
  } finally {
    host.dispose()
  }
})

const invalid: [string, unknown][] = [
  ...parseFailures,
  ...assemblyFailures,
  ['被引用规则的骨架角色不存在', envelope(missingRole)],
  ['仅最后一阶缺少所需骨架角色', wrongStep],
  ['骨架角色下标越界', changeDeclaration({ backbone: { ...mb.backbone, sizeSteps: [
    { ...mb.backbone.sizeSteps[0], roles: { casing: -1 } }, ...mb.backbone.sizeSteps.slice(1),
  ] } })],
  ['单结构零号非空气', { ...plain, cellGrid: [[[0]]], blockPalette: diamondAtZero }],
  ['根表零号非空气', { ...world, blockPalette: [...diamondAtZero, ...diamondAtZero] }],
  ['局部表零号非空气', { ...v2, frames: [{ structure: { cellGrid: [[[0]]], blockPalette: diamondAtZero } }] }],
  ['多方块零号非空气', { ...bareMulti, blockPalette: [...diamondAtZero, ...bareMulti.blockPalette.slice(1)] }],
  ['帧内说明索引越界', { ...v2, frames: [{ structure: { cellGrid, cellTooltipGrid: [[[0, -1]]] } }] }],
  ['材质缺纹理槽', { ...plain, textureBlobs: { 1: 'A' } }],
  ['帧纹理表非槽位对象', { ...v2, textureBlobs: { stone: 'A' } }],
  ['空对象', {}], ['空数组', []], ['空帧', { frames: [] }], ['空帧对象', { frames: [{}] }],
  ['旧结构缺相位', { cellGrid, blockPalette }],
  ['scan 中间态', { ...plain, geometryPhase: 'scan' }],
  ['空网格', { ...plain, cellGrid: [] }], ['空调色板', { ...plain, blockPalette: [] }],
  ['空行', { ...plain, cellGrid: [[[]]] }], ['不等宽', { ...plain, cellGrid: [[[1], [0, 1]]] }],
  ['不等高', { ...plain, cellGrid: [[[0]], [[0], [1]]] }],
  ['调色板缺注册名', { ...plain, blockPalette: [{}, {}] }],
  ['调色板下标越界', { ...plain, cellGrid: [[[2]]] }], ['非整数下标', { ...plain, cellGrid: [[[0.5]]] }],
  ['World 第二帧为空', { ...world, frames: [...world.frames, {}] }],
  ['V2 坏的根兼容网格', { ...v2, cellGrid: [[[]]] }],
  ['V2 错误的注解表', { ...v2, annotations: {} }],
  ['V2 缺调色板', { format_version: '2.0', frames: [{ structure: { cellGrid } }] }],
  ['多方块缺声明', { ...world, documentShape: 'multiblock' }],
  ['多方块未知变体', { ...bareMulti, frames: [{ ...bareMulti.frames[0], variant: 'missing' }] }],
  ['多方块未知规则', { ...bareMulti, frames: [{ ...bareMulti.frames[0], rules: ['missing'] }] }],
  ['索引', { ...plain, documentFormat: 'Envelope/multipart' }], ['分片', { ...plain, documentFormat: 'Envelope/part' }],
  ['缺正文', { documentFormat: 'Envelope' }], ['空正文', { ...oldExport, payload: ' ' }],
  ['错误编码', { ...oldExport, payloadEncoding: 'unknown' }], ['无效 meta', { ...oldExport, meta: [] }],
  ['Base64 破损', { ...oldExport, payload: '!!!!' }], ['Base64 无正文', { ...oldExport, payload: 'AAAA' }],
  ['gzip 截断', { ...oldExport, payload: oldExport.payload.slice(0, 60) }],
  ['gzip 仅缺尾字节', { ...oldExport, payload: gzipBytes.subarray(0, -1).toString('base64') }],
  ['gzip 校验和损坏', { ...oldExport, payload: corrupt.toString('base64') }],
  ['解包后不是对象', envelope([])], ['解包后空场景', envelope({ frames: [] })],
  ['解包后坏网格', envelope({ ...plain, cellGrid: [[[-1]]] }, false)],
  ['meta 覆盖后相位不合法', envelope(plain, true, { geometryPhase: 'scan' })],
  ['错误的多方块信封', envelope(plain, false, { documentShape: 'multiblock' })],
]

describe.each([false, true])('参考上传器（旧分片库=%s）', older => {
  it('最终索引的 UTF-8 字节超限时不查询、不建片', async () => {
    const { sd, upload, api } = uploadHost(older)
    if (older) {
      sd.planUpload = (base, doc) => ({
        mode: 'multipart', base, partCount: 1,
        pages: [
          { title: target, text: JSON.stringify({ documentFormat: 'Envelope/multipart', partCount: 1, meta: (doc as typeof oldExport).meta }) },
          { title: partTitles[0], text: '{}' },
        ],
      })
    }
    const doc = { ...oldExport, meta: { ...oldExport.meta, label: '界'.repeat(650_000) } }
    await expect(upload(doc)).rejects.toThrow(/超过 Wiki 页面大小上限/)
    expect(api.get).not.toHaveBeenCalled()
    expect(api.postWithToken).not.toHaveBeenCalled()
  })

  it.each(invalid)('%s 在修订查询前拒绝，零写入', async (_label, doc) => {
    const { api, upload } = uploadHost(older)
    await expect(upload(doc)).rejects.toThrow()
    expect(api.get).not.toHaveBeenCalled()
    expect(api.postWithToken).not.toHaveBeenCalled()
  })

  it.each([
    ['旧单结构', plain], ['World 根表', world], ['V2 根表与局部表混用', v2],
    ['旧 World 仅有说明池', { ...world, tooltipPalette: ['旧说明'] }],
    ['命名空间空气与逐格说明', {
      ...plain, blockPalette: [{ registryId: 'minecraft:air' }, ...(blockPalette as object[]).slice(1)],
      tooltipPalette: ['说明'], cellTooltipGrid: [[[0, -1]]],
    }],
    ['多方块裸文档', bareMulti], ['多方块 gzip', multiblock], ['多方块 base64(json)', tierOnly],
    ['按当前骨架查角色', usingRole], ['多通道耦合与守卫', overlap],
    ['守卫未通过时不会查找骨架角色', dormantRole],
    ['未声明初始组合时回落到最近档', fallbackVariant],
    ['尺寸警告、缺省帧运行态及非初始变体缺帧', multiWithWarning],
    ['旧导出的相位在 meta', oldExport], ['工作台 V2', animated],
    ['World 的 id 在 meta', envelope({ ...world, id: undefined }, true, { id: 'World' })],
    ['标为 gzip 的历史 Base64 JSON', { ...envelope(plain, false), payloadEncoding: 'gzip+base64' }],
    ['形态标记在正文', envelope(bareMulti)],
  ] as const)('%s 保留原文，覆盖后可读回', async (_label, doc) => {
    const { posts, upload } = uploadHost(older)
    await upload(doc)
    expect(posts).toHaveLength(1)
    expect(posts[0]).toMatchObject({ action: 'edit', title: target, baserevid: 76, nocreate: 1 })
    const saved = JSON.parse(posts[0]!.text)
    expect(saved).toEqual(doc)
    await expectReadable(saved)
  })
})

it('索引页同时声称缺页和已有页面时不能按缺页创建', async () => {
  const { api, upload } = uploadHost()
  api.get.mockReturnValueOnce(response({ query: { pages: { 1: { title: target, missing: true, pageid: 7 } } } }))
  await expect(upload(plain)).rejects.toThrow(/无法读取/)
  expect(api.postWithToken).not.toHaveBeenCalled()
})

it('默认勾选覆盖时，从面板选择坏文件也不会发出写请求', async () => {
  const { panel, api } = uploadHost()
  const root = document.createElement('div')
  panel.mountUploadPanel(root)
  expect(root.querySelector<HTMLInputElement>('.wsr-upload__overwrite')!.checked).toBe(true)
  const input = root.querySelector<HTMLInputElement>('.wsr-upload__file')!
  const file = new File([JSON.stringify({ ...oldExport, payload: 'AAAA' })], 'Demo.json')
  Object.defineProperty(input, 'files', { value: [file] })
  input.dispatchEvent(new Event('change'))
  root.querySelector('button')!.click()
  await vi.waitFor(() => expect(root.querySelector('.wsr-upload__status')!.textContent).toMatch(/失败/))
  expect(api.postWithToken).not.toHaveBeenCalled()
})

it('流式累计解压字节数，超限后取消读取', async () => {
  const { host, upload, posts } = uploadHost()
  // 第二块只提供长度，验证读取器在尝试解码该块之前就已中止，无需构造 128 MiB 数据。
  const reader = {
    read: vi.fn()
      .mockResolvedValueOnce({ value: new Uint8Array([123]) })
      .mockResolvedValueOnce({ value: { byteLength: MAX_ENVELOPE_DECOMPRESSED_BYTES } }),
    cancel: vi.fn(),
    releaseLock: vi.fn(),
  }
  host.Blob = class {
    stream() { return { pipeThrough: () => ({ getReader: () => reader }) } }
  }
  await expect(upload(oldExport)).rejects.toThrow(/128 MiB/)
  expect(reader.cancel).toHaveBeenCalledOnce()
  expect(posts).toHaveLength(0)
})

const pad = 'a'.repeat(1_500_000)
const multipartDoc = envelope({ ...plain, pad }, false)

it.each([
  ['第二片存在性矛盾', [{ title: partTitles[0], missing: true }, { title: partTitles[1], missing: true, pageid: 7 }], /确认全部分片/],
  ['第二片已占用', { '-1': { title: partTitles[0], missing: '' }, 1: { title: partTitles[1], pageid: 1 } }, /Demo_02\.json.*换/],
  ['未返回第二片', { '-1': { title: partTitles[0], missing: '' } }, /确认全部分片/],
  ['重复返回第一片', [{ title: partTitles[0], missing: true }, { title: partTitles[0], missing: true }], /确认全部分片/],
  ['无效标题', [{ title: partTitles[0], missing: true }, { title: partTitles[1], invalid: '', missing: '' }], /确认全部分片/],
] as const)('%s 时不能先创建第一片', async (_label, pages, message) => {
  const { api, upload } = uploadHost(false, { pages })
  await expect(upload(multipartDoc)).rejects.toThrow(message)
  expect(api.get).toHaveBeenCalledTimes(2)
  expect(api.get).toHaveBeenLastCalledWith({ action: 'query', titles: partTitles.join('|'), format: 'json' })
  expect(api.postWithToken).not.toHaveBeenCalled()
})

it('大信封先验正文和全部规范化标题，再按顺序发布并读回', async () => {
  const { sd, api, posts, upload } = uploadHost()
  expect(sd.MAX_PART_COUNT).toBe(6)
  expect(sd.MAX_READ_PART_COUNT).toBe(32)
  await expect(upload(envelope({ pad, frames: [] }, false))).rejects.toThrow()
  expect(posts).toHaveLength(0)
  expect(api.get).not.toHaveBeenCalled()
  await upload(multipartDoc)
  expect(api.get).toHaveBeenCalledTimes(2)
  expect(api.get).toHaveBeenLastCalledWith({ action: 'query', titles: partTitles.join('|'), format: 'json' })
  expect(posts.map(p => p.title)).toEqual([...partTitles, target])
  expect(posts.slice(0, 2).every(p => p.createonly === 1)).toBe(true)
  expect(posts[2]).toMatchObject({ baserevid: 76, nocreate: 1 })
  const [first, second, index] = posts.map(p => JSON.parse(p.text))
  const merged = sd.mergeMultipartIndex(index, [second, first])
  expect(merged).toEqual(multipartDoc)
  await expectReadable(merged)
})
