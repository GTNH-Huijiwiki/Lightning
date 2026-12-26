// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick } from 'vue'
import { CAPABILITY } from '@/composition/modules'
import { makeAvailabilityHost, PLAIN_FIXTURE } from '@/operators/__tests__/availabilityTestHost'
import { contextKey } from '@/runtime/context'
import * as browser from '@/util/browser'
import ExportWorkspace from '@/workbench/components/ExportWorkspace.vue'
import * as isoExport from '@/workbench/export/isoExportJob'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function mountExport() {
  const host = await makeAvailabilityHost('local-file', { fixture: PLAIN_FIXTURE })
  const { ctx } = host
  // 宿主默认带 Wiki 上传能力，SDE 与它互斥。
  Object.assign(ctx, { capabilities: ctx.capabilities.filter(c => c !== CAPABILITY.WIKI_UPLOAD) })
  ctx.getWorkspaceMode().value = 'sde'
  Object.assign(ctx.getConnection(), { connected: true, apiBase: '/sde', token: '' })
  vi.spyOn(isoExport, 'runIsoExport').mockRejectedValue(new Error('jsdom 无预览'))
  const download = vi.spyOn(browser, 'downloadJson').mockImplementation(() => {})
  const request = vi.fn(async () => new Response('{}'))
  vi.stubGlobal('fetch', request)
  const el = document.createElement('div')
  const app = createApp(ExportWorkspace).provide(contextKey, ctx)
  app.mount(el)
  const click = (key: string) => Array.from(el.querySelectorAll('button')).find(b => b.textContent === ctx.t(key))!.click()
  const feedback = () => el.querySelector('.ew-fb-bar')?.textContent
  return { ctx, click, feedback, download, request, dispose() { app.unmount(); host.dispose() } }
}

describe.each([
  { key: 'downloadEnvelope', limit: 128 * 1024 ** 2, error: '超过可读上限', success: '已下载 Envelope JSON' },
  { key: 'putToSde', limit: 32 * 1024 ** 2, error: '超过本机 SDE 工作区推送上限', success: '已同步到 SDE' },
])('导出面板 $key', ({ key, limit, error, success }) => {
  it('超限一字节时显示原始错误，不下载、不发 PUT', async ({ onTestFinished }) => {
    const panel = await mountExport()
    onTestFinished(panel.dispose)
    // 只模拟 UTF-8 编码结果的长度，避免分配超大文档。实际的上限判断与拒绝均由生产算子执行。
    const bytes = Object.defineProperty(new Uint8Array(), 'byteLength', { value: limit + 1 })
    vi.spyOn(TextEncoder.prototype, 'encode').mockReturnValueOnce(bytes)
    panel.click(key)
    await nextTick()
    expect(panel.feedback()).not.toBe(success)
    await vi.waitFor(() => expect(panel.feedback()).toContain(`（${limit + 1} 字节）${error}（${limit} 字节）`))
    expect(panel.feedback()).not.toContain(success)
    expect(panel.download).not.toHaveBeenCalled()
    expect(panel.request).not.toHaveBeenCalled()
  })

  it('小文件仅在算子完成后报成功，重试等待期间清除上次提示', async ({ onTestFinished }) => {
    const panel = await mountExport()
    onTestFinished(panel.dispose)
    const operators = panel.ctx.getOperators()
    const run = operators.exec
    const action = key === 'downloadEnvelope' ? panel.download : panel.request
    panel.click(key)
    await vi.waitFor(() => expect(panel.feedback()).toBe(success))
    expect(action).toHaveBeenCalledTimes(1)
    let resume!: () => void
    const pending = new Promise<void>(resolve => { resume = resolve })
    vi.spyOn(operators, 'exec').mockImplementationOnce(async (...args) => {
      await pending
      return run(...args)
    })
    panel.click(key)
    await nextTick()
    expect(panel.feedback()).toBeUndefined()
    expect(action).toHaveBeenCalledTimes(1)
    resume()
    await vi.waitFor(() => expect(panel.feedback()).toBe(success))
    expect(action).toHaveBeenCalledTimes(2)
    if (key === 'putToSde') {
      expect(panel.request).toHaveBeenCalledWith('/sde/api/v1/workspace/document', expect.objectContaining({ method: 'PUT' }))
    }
  })
})
