// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import { PAGE_LIMIT_BYTES, planUpload, utf8ByteLength } from '@/util/wikiStructureData'

const dir = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../../scripts/huiji')
const read = (name: string) => readFileSync(resolve(dir, name + '.js'), 'utf8').replace(/\r\n/g, '\n')
const entry = read('StructureRenderEntry')
const multipart = read('structureDataMultipart')

it('共享库与工作台按最终 UTF-8 字节数检查含非 ASCII 字符的索引，允许刚好达到单页上限', () => {
  const host = {} as { WSRStructureData: { planUpload: typeof planUpload } }
  runInNewContext(multipart, { window: host, TextEncoder })
  const payloadEncoding = 'base64(json)'
  const index = { documentFormat: 'Envelope/multipart', partCount: 1, payloadEncoding, meta: { label: '' }, base: 'Demo' }
  const room = PAGE_LIMIT_BYTES - utf8ByteLength(JSON.stringify(index))
  const label = '界'.repeat(Math.floor(room / 3)) + 'x'.repeat(room % 3)
  const payload = btoa(JSON.stringify({ data: 'x'.repeat(300) }))
  const envelope = { documentFormat: 'Envelope', payloadEncoding, payload, meta: { label } }
  for (const plan of [host.WSRStructureData.planUpload, planUpload]) {
    const result = plan('Demo', envelope)
    expect(result.mode).toBe('multipart')
    expect(utf8ByteLength(result.pages[0]!.text)).toBe(PAGE_LIMIT_BYTES)
    expect(() => plan('Demo', { ...envelope, meta: { label: label + 'x' } }))
      .toThrow(/Demo\.json.*超过 Wiki 页面大小上限/)
  }
})

// 执行完整的 ES5 入口，仅替换站点网络和绘制。每个测试使用独立的事件宿主。
function readIndex(
  partCount: unknown,
  library: 'current' | 'older' | 'cached' | 'none',
  base = 'Demo',
  partPatch: Record<string, unknown> = {},
) {
  const mount = vi.fn()
  const host = Object.assign(new EventTarget(), { LightningEmbed: { mount } })
  const requests: string[] = []
  const $ = Object.assign((ready: () => void) => ready(), {
    getScript: (_url: string, loaded: () => void) => loaded(),
    getJSON(title: string) {
      const part = requests.length
      requests.push(title)
      const doc = part
        ? { part, payload: title.includes('Pack/') ? 'intended' : String(part) + '/', ...partPatch }
        : { documentFormat: 'Envelope/multipart', partCount, base }
      return {
        done(fn: (data: unknown) => void) {
          fn(doc)
          return this
        },
        fail() {},
      }
    },
  })
  const env = { window: host, document, $, mw: { util: { getUrl: (title: string) => title } } }
  if (library === 'current') runInNewContext(multipart, env)
  if (library === 'older') Object.assign(host, { WSRStructureData: { MAX_PART_COUNT: 6 } })
  if (library === 'cached') Object.assign(host, { WSRStructureData: {
    MAX_READ_PART_COUNT: 32,
    partTitlesFromIndex: () => ['Data:Structures/Demo_01.json'],
    mergeMultipartIndex: () => ({ payload: 'other' }),
  } })
  document.body.innerHTML = '<div class="web-structure-renderer" data-wsr-structure="Demo" data-wsr-mobile-fit="0"></div>'
  runInNewContext(entry, env)
  host.dispatchEvent(new Event('externalLibsLoaded'))
  return { requests, mount, message: document.body.textContent }
}

describe.each(['current', 'older', 'none'] as const)('灰机入口（%s）', library => {
  it.each([1, 6, 7, 32])('读取 %i 片并按序挂载', count => {
    const { requests, mount } = readIndex(count, library)
    const ids = Array.from({ length: count }, (_, i) => i + 1)
    expect(requests).toEqual([
      'Data:Structures/Demo.json',
      ...ids.map(i => 'Data:Structures/Demo_' + String(i).padStart(2, '0') + '.json'),
    ])
    expect(mount).toHaveBeenCalledOnce()
    expect(mount.mock.calls[0]![1].data.document.payload).toBe(ids.map(i => i + '/').join(''))
  })

  it.each([{ base: 'Other' }, { base: 'Demo' }, { partCount: 2 }, { part: 2 }, { documentFormat: 'Envelope' }])(
    '拒绝与索引或请求页不符的分片 %j',
    patch => {
      const { mount, message } = readIndex(1, library, 'Pack/Demo', patch)
      expect(mount).not.toHaveBeenCalled()
      expect(message).toMatch(/分片/)
    },
  )

  it.each([0, '7', 1.5, 33])('拒绝非法片数 %s，不请求分片且显示原因', count => {
    const { requests, mount, message } = readIndex(count, library)
    expect(requests).toHaveLength(1)
    expect(mount).not.toHaveBeenCalled()
    expect(message).toMatch(/分片/)
  })
})

it.each(['current', 'older', 'cached', 'none'] as const)('历史索引保留目录，不挂载同名根页内容（%s）', library => {
  const { requests, mount } = readIndex(1, library, 'Pack/Demo', {
    documentFormat: 'Envelope/part', base: 'Pack/Demo', partCount: 1,
  })
  expect(requests).toEqual(['Data:Structures/Demo.json', 'Data:Structures/Pack/Demo_01.json'])
  expect(mount.mock.calls[0]![1].data.document.payload).toBe('intended')
})
