// @vitest-environment jsdom
import { Blob } from 'node:buffer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick } from 'vue'
import { fixtureRaw, makeAvailabilityHost, PLAIN_FIXTURE } from '@/operators/__tests__/availabilityTestHost'
import { buildEnvelopePackage } from '@/pure/envelope'
import { previewUploadPlan } from '@/wiki/mwApiAdapter'
import type { MwApiRequestResult } from '@/wiki/mwApiTypes'
import { wikiDataPageSource } from '@/workbench/document/sources/wikiDataPageSource'
import WikiModalsHost from '@/workbench/components/WikiModalsHost.vue'

// 只缩小单页上限，让同一个公开夹具在重新打包后需要分片。保留真实压缩、切片和发布流程。
vi.mock('@/util/wikiStructureData/constants', async importOriginal => ({
  ...await importOriginal<typeof import('@/util/wikiStructureData/constants')>(),
  PAGE_LIMIT_BYTES: 1024,
}))

const legacy = buildEnvelopePackage({ author: 'A', id: 'legacy', extension: '保留' })
const oldIndex = { documentFormat: 'Envelope/multipart', partCount: 2 }
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function mountSave(authorOnly = false) {
  vi.stubGlobal('Blob', Blob)
  const host = await makeAvailabilityHost('wiki-dirty', { fixture: PLAIN_FIXTURE })
  const { ctx, binding, registry, wikiUi } = host
  const plain = ctx.plainForSave().plain!
  const reencoded = previewUploadPlan(binding.value.locator, buildEnvelopePackage(plain))
  expect(reencoded.mode).toBe('multipart')
  if (authorOnly) {
    const saveBaseline = { ...plain, meta: { ...plain.meta as object, author: 'A' } }
    binding.value = { ...binding.value, saveBaseline }
  }
  const remote = { doc: legacy as unknown, revision: 1000, collision: false, hold: false, occupied: new Set<string>() }
  const requests: string[] = []
  const reads: (() => void)[] = []
  const writes: Record<string, unknown>[] = []
  class Api {
    get(params: { titles: string }) {
      requests.push(params.titles)
      const pages = Object.fromEntries(params.titles.split('|').map((name, i) => {
        const title = name.replaceAll('_', ' ')
        if (remote.occupied.has(name)) return [i, { title }]
        if (name !== binding.value.locator || remote.doc == null) return [i, { title, missing: true }]
        return [i, {
          title,
          revisions: [{ revid: remote.revision, slots: { main: { '*': JSON.stringify(remote.doc) } } }],
        }]
      }))
      return {
        done(cb: (data: MwApiRequestResult) => void) {
          const resolve = () => cb({ query: { pages } })
          if (remote.hold) reads.push(resolve)
          else resolve()
          return { fail() {} }
        },
      }
    }
    postWithToken(_: string, params: Record<string, unknown>) {
      writes.push(params)
      return {
        done(cb: (data: MwApiRequestResult) => void) {
          cb(remote.collision ? { error: { code: 'articleexists' } } : { edit: { result: 'Success', newrevid: 1001 } })
          return { fail() {} }
        },
      }
    }
  }
  vi.stubGlobal('mw', { Api, user: { getName: () => 'test' } })
  Object.assign(ctx.wm, { requireInputPort: () => ({ openModalScope: () => () => {} }) })
  const el = document.createElement('div')
  const app = createApp(WikiModalsHost, { ctx })
  app.mount(el)
  cleanup.push(() => { app.unmount(); host.dispose() })
  const open = () => registry.invoke(ctx, 'OPERATOR_WIKI_SAVE_CONFIRM')
  const confirm = () => el.querySelector<HTMLButtonElement>('.wiki-modal__primary')!
  const reload = () => Array.from(el.querySelectorAll('button')).find(button => button.textContent?.includes('重新载入'))
  return { ctx, el, open, confirm, reload, binding, wikiUi, remote, requests, reads, writes, reencoded }
}

describe('工作台 Wiki 保存确认', () => {
  it('只改旧单页作者时，等待原包预检后才允许确认，预检和发布均为单页', async () => {
    const { ctx, el, open, confirm, remote, reads, writes } = await mountSave(true)
    remote.hold = true
    expect(open()).toBe('FINISHED')
    await nextTick()
    expect(confirm().disabled).toBe(true)
    expect(el.textContent).not.toContain('将写入')
    remote.hold = false
    reads.shift()!()
    await vi.waitFor(() => expect(el.textContent).toContain('将写入 1 页'))
    const preview = await wikiDataPageSource.save(ctx, { dryRun: true })
    expect(preview.plan!.mode).toBe('single')
    expect(writes).toHaveLength(0)
    confirm().click()
    await vi.waitFor(() => expect(writes).toHaveLength(1))
    expect(writes[0]).toMatchObject({ text: preview.plan!.pages[0]!.text, baserevid: 1000, nocreate: 1 })
    expect(JSON.parse(String(writes[0]!.text)).payload).toBe(legacy.payload)
  })

  describe.each([true, false])('预检中发现修订冲突（仅旧单页作者修改=%s）', authorOnly => {
    it.each(['确认保存', '独立预检'])('%s可重载，拒绝放弃修改时保留原文档，同意后才读新修订', async mode => {
      const { ctx, el, open, confirm, reload, remote, binding, requests, writes, wikiUi } = await mountSave(authorOnly)
      const before = binding.value
      const discard = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true)
      vi.spyOn(ctx, 'getToolSettings').mockReturnValue({ ...ctx.getToolSettings(), confirmDirty: discard })
      remote.revision++
      remote.doc = fixtureRaw(PLAIN_FIXTURE)
      const showConflict = async () => {
        if (mode === '确认保存') open()
        else await expect(ctx.getOperators().exec('OPERATOR_WIKI_PREVIEW_SAVE')).rejects.toMatchObject({ code: 'wiki-editconflict' })
        await vi.waitFor(() => expect(reload()).toBeDefined())
        expect(el.querySelector('[role=alert]')?.textContent).toMatch(/页面已/)
        if (mode === '确认保存') expect(confirm().disabled).toBe(true)
      }
      await showConflict()
      expect(discard).not.toHaveBeenCalled()
      reload()!.click()
      await vi.waitFor(() => expect(discard).toHaveBeenCalledWith(expect.stringContaining('未保存')))
      expect(wikiUi.modal.value).toBeNull()
      expect(binding.value).toBe(before)
      expect(requests).toEqual([before.locator])
      await showConflict()
      reload()!.click()
      await vi.waitFor(() => expect(binding.value.remoteRevisionId).toBe(remote.revision))
      expect(binding.value.locator).toBe(before.locator)
      expect(discard).toHaveBeenCalledTimes(2)
      expect(requests).toEqual([before.locator, before.locator, before.locator])
      expect(writes).toHaveLength(0)
    })

    it('预检完成后才发生冲突，提交仍询问是否重新载入', async () => {
      const { open, confirm, remote, writes } = await mountSave(authorOnly)
      const prompt = vi.spyOn(window, 'confirm').mockReturnValue(false)
      open()
      await vi.waitFor(() => expect(confirm().disabled).toBe(false))
      remote.revision++
      confirm().click()
      await vi.waitFor(() => expect(prompt).toHaveBeenCalledWith(expect.stringContaining('重新载入')))
      expect(writes).toHaveLength(0)
    })
  })

  it.each(['确认保存', '独立预检'])('%s冲突提示已过时，点击不能重载其他文档或覆盖新编辑', async mode => {
    const { ctx, el, open, reload, binding, remote, requests, writes } = await mountSave(true)
    remote.revision++
    if (mode === '确认保存') open()
    else await expect(ctx.getOperators().exec('OPERATOR_WIKI_PREVIEW_SAVE')).rejects.toMatchObject({ code: 'wiki-editconflict' })
    await vi.waitFor(() => expect(reload()).toBeDefined())
    if (mode === '确认保存') binding.value = { ...binding.value, locator: 'Data:Structures/Other.json' }
    else {
      const previous = ctx.plainForSave()
      vi.spyOn(ctx, 'plainForSave').mockReturnValue({
        ...previous, plain: { ...previous.plain, annotations: [{ id: 'new' }] },
      })
    }
    const getter = vi.spyOn(ctx, 'getToolSettings')
    reload()!.click()
    await nextTick()
    expect(el.textContent).toContain('重新预检')
    expect(reload()).toBeUndefined()
    expect(getter).not.toHaveBeenCalled()
    expect(requests).toHaveLength(1)
    expect(writes).toHaveLength(0)
  })

  it.each(['切换绑定', '新编辑'])('同意重载后等待 Wiki 期间发生%s，旧响应不能接管场景', async change => {
    const { ctx, binding, remote, reads, writes } = await mountSave()
    remote.doc = fixtureRaw(PLAIN_FIXTURE)
    remote.revision++
    remote.hold = true
    const pending = ctx.getOperators().exec('OPERATOR_WIKI_RELOAD')
    await vi.waitFor(() => expect(reads).toHaveLength(1))
    if (change === '切换绑定') binding.value = { ...binding.value, locator: 'Data:Structures/Other.json' }
    else {
      const previous = ctx.plainForSave()
      vi.spyOn(ctx, 'plainForSave').mockReturnValue({
        ...previous, plain: { ...previous.plain, annotations: [{ id: 'new' }] },
      })
    }
    const current = binding.value
    const setDocument = vi.spyOn(ctx, 'setDocument')
    reads.shift()!()
    await pending
    expect(setDocument).not.toHaveBeenCalled()
    expect(binding.value).toBe(current)
    expect(writes).toHaveLength(0)
  })

  it('已有分片索引时，预检和确认前提示换名，绕过确认执行仍零写入', async () => {
    const { ctx, el, open, confirm, reload, remote, writes } = await mountSave()
    remote.doc = oldIndex
    open()
    await vi.waitFor(() => expect(el.textContent).toContain('另存为 Wiki 结构'))
    expect(confirm().disabled).toBe(true)
    expect(reload()).toBeUndefined()
    await expect(wikiDataPageSource.save(ctx, { dryRun: true })).rejects.toThrow('同名分片')
    await expect(wikiDataPageSource.save(ctx, {})).rejects.toThrow('同名分片')
    expect(writes).toHaveLength(0)
  })

  it('预检通过后仍复查修订号，旧计划不能覆盖变化后的页面', async () => {
    const { ctx, el, open, remote, writes, reencoded } = await mountSave()
    open()
    await vi.waitFor(() => expect(el.textContent).toContain(`${reencoded.partCount} 个分片`))
    remote.revision++
    await expect(wikiDataPageSource.save(ctx, {})).rejects.toMatchObject({ code: 'wiki-editconflict' })
    expect(writes).toHaveLength(0)
  })

  it('预检后有分片被占用，提交前再次查询，零编辑且提示具体页', async () => {
    const { el, open, confirm, remote, writes, reencoded } = await mountSave()
    open()
    await vi.waitFor(() => expect(confirm().disabled).toBe(false))
    const part = reencoded.pages.at(-1)!.title
    remote.occupied.add(part)
    confirm().click()
    await vi.waitFor(() => expect(el.textContent).toContain(part))
    expect(el.textContent).toContain('换一个未使用的名称')
    expect(writes).toHaveLength(0)
  })

  it('独立预检等待旧单页期间，绑定未变但正文变化时提示重新预检', async () => {
    const { ctx, el, remote, reads, writes, binding, wikiUi } = await mountSave(true)
    const before = binding.value
    remote.hold = true
    const pending = ctx.getOperators().exec('OPERATOR_WIKI_PREVIEW_SAVE')
    await vi.waitFor(() => expect(reads).toHaveLength(1))
    const previous = ctx.plainForSave()
    vi.spyOn(ctx, 'plainForSave').mockReturnValue({
      ...previous, plain: { ...previous.plain, annotations: [{ id: 'new' }] },
    })
    remote.hold = false
    reads.shift()!()
    await pending
    await nextTick()
    expect(binding.value).toBe(before)
    expect(wikiUi.modal.value).toBe('save-preview')
    expect(el.textContent).toContain('重新预检')
    expect(el.textContent).not.toContain('将写入 1 页')
    expect(writes).toHaveLength(0)
  })

  it('取消后旧响应不能覆盖再次打开的预检，确认时切换绑定也不得保存', async () => {
    const { el, open, confirm, remote, reads, writes, binding } = await mountSave()
    remote.doc = oldIndex
    remote.hold = true
    open()
    await vi.waitFor(() => expect(reads).toHaveLength(1))
    el.querySelector('button')!.click()
    await nextTick()
    remote.doc = legacy
    remote.hold = false
    open()
    await vi.waitFor(() => expect(confirm().disabled).toBe(false))
    reads.shift()!()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(confirm().disabled).toBe(false)
    binding.value = { ...binding.value, locator: 'Data:Structures/Other.json' }
    confirm().click()
    await nextTick()
    expect(el.textContent).toContain('重新预检')
    expect(writes).toHaveLength(0)
    expect(binding.value.pendingSaveSummary).toBeUndefined()
  })

  it('预检期间内容已改变，旧计划不能用于新内容', async () => {
    const { ctx, el, open, confirm, remote, reads, writes } = await mountSave(true)
    remote.hold = true
    open()
    const previous = ctx.plainForSave()
    vi.spyOn(ctx, 'plainForSave').mockReturnValue({
      ...previous, plain: { ...previous.plain, annotations: [{ id: 'new' }] },
    })
    reads.shift()!()
    await vi.waitFor(() => expect(el.textContent).toContain('重新预检'))
    expect(confirm().disabled).toBe(true)
    expect(writes).toHaveLength(0)
  })

  it('另存时创建分片遇到残片，弹窗给出同名重试冲突及换名方案，不发布索引', async () => {
    const { ctx, el, confirm, remote, writes, wikiUi, binding } = await mountSave()
    remote.doc = null
    remote.collision = true
    const before = binding.value
    ctx.getOperators().invoke('OPERATOR_WIKI_SAVE_AS')
    await nextTick()
    const input = el.querySelector('input')!
    input.value = 'Retry'
    input.dispatchEvent(new Event('input'))
    await nextTick()
    confirm().click()
    await vi.waitFor(() => expect(wikiUi.modal.value).toBe('save-error'))
    expect(el.textContent).toContain('Retry_01.json')
    expect(el.textContent).toContain('同名重试')
    expect(el.textContent).toContain('换一个未使用的名称')
    expect(writes).toHaveLength(1)
    expect(writes[0]).toMatchObject({ action: 'edit', createonly: 1 })
    expect(binding.value).toBe(before)
  })
})
