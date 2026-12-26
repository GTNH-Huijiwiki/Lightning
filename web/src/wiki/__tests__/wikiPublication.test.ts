import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  applyUploadPlan, checkUploadTarget, fetchPageJson, isEditConflictError, loadStructureData,
  previewUploadPlan, probeExistingPartCount, WikiApiError,
} from '@/wiki/mwApiAdapter'
import type { MwApi, MwApiRequestResult } from '@/wiki/mwApiTypes'
import { wikiDataPageSource } from '@/workbench/document/sources/wikiDataPageSource'
import { buildEnvelopePackage } from '@/pure/envelope'
import type { Context } from '@/runtime/context'
import { PAGE_LIMIT_BYTES, utf8ByteLength, type UploadPlan } from '@/util/wikiStructureData'

const title = 'Data:Structures/Layer_A.json'
const parts = ['Data:Structures/Layer_A_01.json', 'Data:Structures/Layer_A_02.json']
const single = previewUploadPlan('Layer_A', { id: 'new' })
const multi: UploadPlan = {
  base: 'Layer_A',
  mode: 'multipart',
  partCount: 2,
  pages: [title, ...parts].map(name => ({ title: name, text: '{}' })),
}

function resolved(data: MwApiRequestResult) {
  return {
    done(cb: (result: MwApiRequestResult) => void) {
      cb(data)
      return { fail() {} }
    },
  }
}

function wiki(existing: unknown, revid: number | null = 12, failAt = 0) {
  const writes: Record<string, unknown>[] = []
  const reads: Record<string, unknown>[] = []
  const occupied = new Set<string>()
  const api: MwApi = {
    get(params) {
      reads.push(params)
      if (params.rvprop == null) {
        const names = String(params.titles).split('|')
        const normalized = names.map(from => ({ from, to: from.replace(/^Data:/, '数据:').replaceAll('_', ' ') }))
        const pages = Object.fromEntries(normalized.map(({ from, to }, i) => [
          String(-i - 1),
          occupied.has(from) ? { title: to } : { title: to, missing: i === 0 ? '' : true },
        ]).reverse())
        return resolved({ query: { pages, normalized } })
      }
      const requestedTitle = String(params.titles)
      const page = existing === null ? { title: requestedTitle, missing: '' as const } : {
        title: requestedTitle,
        revisions: [{
          revid: revid ?? undefined,
          slots: { main: { '*': JSON.stringify(existing) } },
        }],
      }
      return resolved({ query: { pages: { 1: page } } })
    },
    postWithToken(_, params) {
      writes.push(params)
      if (writes.length === failAt) return resolved({ error: { code: 'editconflict' } })
      return resolved({ edit: { result: 'Success', newrevid: 20 + writes.length } })
    },
  }
  vi.stubGlobal('mw', { Api: class { get = api.get; postWithToken = api.postWithToken } })
  return { api, writes, reads, occupied }
}

afterEach(() => vi.unstubAllGlobals())

describe('Wiki 索引发布顺序', () => {
  const existing = { documentFormat: 'Envelope/multipart', partCount: 2, base: 'Layer_A' }

  it('读取明确请求修订号，收回的是索引的修订号', async () => {
    const { api, reads, writes } = wiki(null)
    expect(await applyUploadPlan(api, multi)).toEqual({ lastRevisionId: 23 })
    expect(reads[0]).toMatchObject({ rvprop: 'ids|content' })
    expect(reads.map(p => p.titles)).toEqual([title, parts.join('|')])
    expect(reads[1]).not.toHaveProperty('rvprop')
    expect(writes.map(p => p.title)).toEqual([...parts, title])
    expect(writes.every(p => p.action === 'edit' && p.createonly === 1)).toBe(true)
  })

  it('独立预检和实际提交均拦截已占用的第二片，按规范化标题匹配乱序响应', async () => {
    const { api, reads, writes, occupied } = wiki(null)
    occupied.add(parts[1]!)
    const conflict = { code: 'articleexists', message: expect.stringMatching(/Layer_A_02\.json.*换/) }
    await expect(checkUploadTarget(api, multi)).rejects.toMatchObject(conflict)
    await expect(applyUploadPlan(api, multi)).rejects.toMatchObject(conflict)
    expect(reads.map(p => p.titles)).toEqual([title, parts.join('|'), title, parts.join('|')])
    expect(writes).toHaveLength(0)
  })

  it('批量查询漏页、重复、返回无关页、无效标题或失败时，不能推断分片可创建', async () => {
    const first = { title: parts[0], missing: '' as const }
    const second = { title: parts[1], missing: true }
    const bad: MwApiRequestResult[] = [
      { query: { pages: { 1: first } } },
      { query: { pages: { 1: first, 2: first } } },
      { query: { pages: { 1: first, 2: { ...second, title: 'Other' } } } },
      { query: { pages: { 1: first, 2: { ...second, invalid: '' } } } },
      { error: { code: 'bad-request' } },
    ]
    for (const response of bad) {
      const { api, writes } = wiki(null)
      const get = api.get
      api.get = params => params.titles === title ? get(params) : resolved(response)
      await expect(applyUploadPlan(api, multi)).rejects.toThrow()
      expect(writes).toHaveLength(0)
    }
  })

  it.each([{ pageid: 42 }, { revisions: [] }, { revisions: [{ revid: 42 }] }])(
    '缺页标志与 %j 矛盾时，索引或后续分片均在首次编辑前中止',
    async contradiction => {
      for (const target of [title, parts[1]!]) {
        const { api, writes } = wiki(null)
        const get = api.get
        api.get = params => {
          if (target === title) {
            return resolved({ query: { pages: { 1: { title, missing: '', ...contradiction } } } })
          }
          if (params.titles === title) return get(params)
          return resolved({ query: { pages: {
            '-1': { title: parts[0], missing: '', pageid: -1 },
            '-2': { title: target, missing: true, ...contradiction },
          } } })
        }
        await expect(checkUploadTarget(api, multi)).rejects.toThrow('矛盾')
        await expect(applyUploadPlan(api, multi)).rejects.toThrow('矛盾')
        expect(writes).toHaveLength(0)
      }
    },
  )

  it('索引或最后一片多出一个 UTF-8 字节时，实际提交也不能写入第一片', async () => {
    const { api, writes } = wiki(null)
    const fits = '界' + 'a'.repeat(PAGE_LIMIT_BYTES - 3)
    for (const index of [0, 2]) {
      const pages = multi.pages.map((page, i) => i === index ? { ...page, text: fits + 'a' } : page)
      await expect(applyUploadPlan(api, { ...multi, pages })).rejects.toThrow(pages[index]!.title)
    }
    expect(writes).toHaveLength(0)
    await applyUploadPlan(api, { ...multi, pages: multi.pages.map(page => ({ ...page, text: fits })) })
    expect(writes).toHaveLength(3)
  })

  it('历史索引显式给出子目录，按请求标题匹配乱序结果，允许省略归属字段', async () => {
    const { api, reads } = wiki({ ...existing, base: 'Pack/Layer_A' })
    const get = api.get
    const partTitles = parts.map(name => name.replace('Layer_A', 'Pack/Layer_A'))
    const partPage = (part: number, patch: object = {}) => ({
      title: partTitles[part - 1]!.replaceAll('_', ' '),
      revisions: [{ slots: { main: { '*': JSON.stringify({ part, payload: String(part), ...patch }) } } }],
    })
    let base = 'Pack/Layer A'
    api.get = params => {
      if (params.titles === title) return get(params)
      reads.push(params)
      return resolved({ query: { pages: {
        1: partPage(2, { base, partCount: 2, documentFormat: 'Envelope/part' }),
        2: partPage(1),
      } } })
    }
    const { raw } = await loadStructureData(api, 'Layer_A')
    expect(raw).toMatchObject({ payload: '12' })
    expect(reads[1]!.titles).toEqual(partTitles.join('|'))
    base = 'Layer_A'
    await expect(loadStructureData(api, 'Layer_A')).rejects.toThrow('与索引不符')
  })

  it('标题中的 EditConflict 不应改变明确的 articleexists 错误码', async () => {
    const { api } = wiki(null)
    api.postWithToken = () => resolved({ error: { code: 'articleexists' } })
    const plan = previewUploadPlan('EditConflict-Test_01', { id: 'new' })
    const error = await applyUploadPlan(api, plan).catch(err => err)
    expect(error).toMatchObject({ code: 'articleexists', message: expect.stringContaining('换一个未使用的名称') })
    expect(isEditConflictError(error)).toBe(false)
    expect(isEditConflictError(new WikiApiError('页面已变化', 'editconflict'))).toBe(true)
    expect(isEditConflictError(new WikiApiError('API editconflict'))).toBe(true)
    expect(isEditConflictError(new WikiApiError('API editconflict'), false)).toBe(false)
  })

  it('新分片写入失败时未触碰原索引或删除旧页', async () => {
    const { api, writes } = wiki({ id: 'old' }, 12, 2)
    await expect(applyUploadPlan(api, multi, { baserevid: 12 })).rejects.toThrow('editconflict')
    expect(writes.map(p => p.title)).toEqual(parts)
    expect(writes.every(p => p.action === 'edit' && p.createonly === 1)).toBe(true)
  })

  it('上传中断后同名重试遇到 createonly 冲突，提示残片标题和换名，不覆盖或删除', async () => {
    const { api, writes } = wiki(null, null, 2)
    await expect(applyUploadPlan(api, multi)).rejects.toThrow('editconflict')
    api.postWithToken = (_, params) => {
      writes.push(params)
      return { done: () => ({ fail: reject => reject('articleexists') }) }
    }
    await expect(applyUploadPlan(api, multi)).rejects.toMatchObject({
      code: 'articleexists',
      message: expect.stringMatching(/Layer_A_01\.json.*上次上传.*同名重试.*换/),
    })
    expect(writes.map(p => p.title)).toEqual([...parts, parts[0]])
    expect(writes.every(p => p.action === 'edit' && p.createonly === 1)).toBe(true)
  })

  it('多片转单片写索引时发生冲突也不删旧片', async () => {
    const { api, writes } = wiki(existing, 12, 1)
    await expect(applyUploadPlan(api, single, { baserevid: 12 })).rejects.toThrow('editconflict')
    expect(writes).toHaveLength(1)
    expect(writes[0]).toMatchObject({ action: 'edit', title, baserevid: 12, nocreate: 1 })
  })

  it('分片重名与无效索引都不得写入', async () => {
    const a = wiki(existing)
    await expect(applyUploadPlan(a.api, multi, { baserevid: 12 })).rejects.toThrow('另存')
    expect(a.writes).toHaveLength(0)
    for (const count of [0, -2, 1.5, 33, '3']) {
      const b = wiki({ ...existing, partCount: count })
      await expect(applyUploadPlan(b.api, single, { baserevid: 12 })).rejects.toThrow('索引无效')
      expect(b.writes).toHaveLength(0)
    }
  })

  it('禁止单独上传分片文件、上传无效分片索引、或覆盖已有结构的分片页', async () => {
    expect(() =>
      previewUploadPlan('Layer_A', {
        documentFormat: 'Envelope/part',
        part: 1,
        partCount: 2,
        base: 'Layer_A',
        payload: 'e30=',
      }),
    ).toThrow('完整场景文件')

    for (const badCount of [undefined, null, 0, -1, 1.5, '2', 33]) {
      expect(() =>
        previewUploadPlan('Layer_A', {
          documentFormat: 'Envelope/multipart',
          partCount: badCount,
          base: 'Layer_A',
        }),
      ).toThrow('完整场景文件')
    }

    const partTarget = wiki({
      documentFormat: 'Envelope/part',
      part: 1,
      partCount: 2,
      base: 'Other',
      payload: 'e30=',
    })
    await expect(applyUploadPlan(partTarget.api, single, { baserevid: 12 })).rejects.toThrow('分片')
    expect(partTarget.writes).toHaveLength(0)
  })

  it('旧基准、缺少当前修订及无基准另存到已存在页均不得写入', async () => {
    for (const revision of [null, 11, 12]) {
      const { api, writes } = wiki({ id: 'old' }, revision)
      const options = revision === 12 ? {} : { baserevid: 12 }
      await expect(applyUploadPlan(api, single, options)).rejects.toThrow()
      expect(writes).toHaveLength(0)
    }
  })

  it('格式 1 中仅 missing 空串可表示缺页。空响应、无效标题与非法 JSON 不得视为新页', async () => {
    expect(await fetchPageJson(wiki(null).api, title)).toEqual({ doc: null, revisionId: null })
    for (const page of [
      { title, invalid: '' as const },
      {},
      { title: 'Other', missing: '' as const },
      { title, revisions: [{ slots: { main: { '*': 'bad' } } }] },
    ]) {
      const { api, writes } = wiki(null)
      api.get = () => resolved({ query: { pages: { 1: page } } })
      await expect(applyUploadPlan(api, single)).rejects.toThrow()
      expect(writes).toHaveLength(0)
    }
  })

  it('格式 1 的 missing 空串在探测旧分片与合并加载中均被识别为缺页', async () => {
    const probeApi: MwApi = {
      get(params) {
        const titles = String(params.titles ?? '').split('|')
        const pages: Record<string, { title: string; missing?: '' }> = {}
        titles.forEach((t, i) => {
          pages[String(-1 - i)] = { title: t, missing: '' }
        })
        return resolved({ query: { pages } })
      },
      postWithToken() {
        throw new Error('unexpected write')
      },
    }
    expect(await probeExistingPartCount(probeApi, 'Layer_A')).toBe(0)

    let call = 0
    const loadApi: MwApi = {
      get() {
        call += 1
        if (call === 1) {
          return resolved({
            query: {
              pages: {
                1: {
                  title,
                  revisions: [{ revid: 12, slots: { main: { '*': JSON.stringify(existing) } } }],
                },
              },
            },
          })
        }
        return resolved({
          query: {
            pages: {
              '-1': { title: parts[0]!, missing: '' },
              2: {
                title: parts[1]!,
                revisions: [{ revid: 13, slots: { main: { '*': JSON.stringify({ part: 2, payload: 'e30=' }) } } }],
              },
            },
          },
        })
      },
      postWithToken() {
        throw new Error('unexpected write')
      },
    }
    await expect(loadStructureData(loadApi, 'Layer_A')).rejects.toThrow('分片数量不匹配')
  })
})

describe('旧单页作者修改', () => {
  const doc = buildEnvelopePackage({ id: 'legacy', author: 'A', gtnhVersion: '284', extension: '保留' })
  const baseline = { format_version: '2.0', meta: { author: 'A' }, frames: [{ index: 0 }] }
  function mockContext(remoteRevisionId: number | null, extra = {}) {
    const binding = { sourceId: 'wiki-data', locator: title, remoteRevisionId, saveBaseline: baseline }
    return {
      getDocumentBinding: () => ({ value: binding }),
      plainForSave: () => ({ plain: { ...baseline, ...extra, meta: { author: 'B' } } }),
      log: { setStatus() {} },
    } as unknown as Context
  }

  it('另存和预检检查最终索引 UTF-8 大小，元数据过大时不留下第一片', async () => {
    const { reads, writes } = wiki(null)
    const label = '界'.repeat(Math.floor(PAGE_LIMIT_BYTES / 3))
    const ctx = mockContext(12, { label })
    const env = buildEnvelopePackage(ctx.plainForSave().plain)
    expect(JSON.stringify(env).length).toBeLessThan(PAGE_LIMIT_BYTES)
    expect(utf8ByteLength(JSON.stringify(env))).toBeGreaterThan(PAGE_LIMIT_BYTES)
    for (const dryRun of [true, false]) {
      await expect(wikiDataPageSource.save(ctx, { saveAsBase: 'Large', dryRun }))
        .rejects.toThrow(/Large\.json.*超过 Wiki 页面大小上限/)
    }
    expect(reads).toHaveLength(0)
    expect(writes).toHaveLength(0)
  })

  it('仅作者变化保持 payload 和全部额外字段，预览不写入', async () => {
    const { writes } = wiki(doc)
    const expected = { ...doc, meta: { ...doc.meta, author: 'B' } }
    const preview = await wikiDataPageSource.save(mockContext(12), { dryRun: true })
    expect(JSON.parse(preview.plan!.pages[0]!.text)).toEqual(expected)
    expect(writes).toHaveLength(0)
    const saved = await wikiDataPageSource.save(mockContext(12), {})
    expect(saved.revisionId).toBe(21)
    expect(JSON.parse(writes[0]!.text as string)).toEqual(expected)
  })

  it('作者和其他内容一起修改时不沿用旧正文', async () => {
    const { writes } = wiki(doc)
    await wikiDataPageSource.save(mockContext(12, { annotations: [{ id: 'keep' }] }), {})
    expect(JSON.parse(writes[0]!.text as string).payload).not.toBe(doc.payload)
  })

  it('无保存基准拒绝覆盖，预检冲突也通过统一错误码反馈', async () => {
    const { writes } = wiki(doc)
    await expect(wikiDataPageSource.save(mockContext(null), {})).rejects.toThrow('修订号')
    await expect(wikiDataPageSource.save(mockContext(11), {})).rejects.toMatchObject({ code: 'wiki-editconflict' })
    expect(writes).toHaveLength(0)
  })
})
