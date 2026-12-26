import type { OperatorType } from '@/operators/operatorType'
import { getDocumentSourceRegistry } from '@/workbench/document/registry'
import {
  beginDocumentSave,
  clearEditingState,
  completeDocumentSave,
  confirmDiscardDirtyIfNeeded,
  documentLoadPipeline,
} from '@/workbench/document/pipeline'
import type { DocumentSourceId } from '@/workbench/document/types'
import { hasWikiRemoteChanges, wikiRemoteDirtyOf } from '@/wiki/wikiRemoteDirty'
import { setWikiPreviewError, WIKI_PREVIEW_STALE } from '@/runtime/wikiUi'
import { wikiDataPageSource } from '@/workbench/document/sources/wikiDataPageSource'
import { isEditConflictError } from '@/wiki/mwApiAdapter'
export const DocumentLoadOperator: OperatorType = {
  id: 'OPERATOR_DOCUMENT_LOAD',
  label: '加载文档',
  description: '从 Document Source 加载',

  poll() {
    return true
  },

  async exec(ctx, props) {
    const sourceId = props.sourceId as DocumentSourceId
    const registry = getDocumentSourceRegistry()
    const source = registry.get(sourceId)
    if (!source?.poll(ctx)) {
      throw new Error(`数据源不可用: ${sourceId}`)
    }
    const binding = ctx.getDocumentBinding().value
    if (!(await confirmDiscardDirtyIfNeeded(ctx))) return
    if (props.reload && ctx.getDocumentBinding().value !== binding) return
    // 用户只确认丢弃当时的修改，不能让慢响应覆盖等待期间的新文档或编辑。
    const plain = props.reload ? ctx.plainForSave().plain : null
    const isCurrent = props.reload ? () => ctx.getDocumentBinding().value === binding &&
      !hasWikiRemoteChanges(plain, ctx.plainForSave().plain) : undefined
    clearEditingState(ctx)
    const loadResult = await source.load(ctx, props)
    await documentLoadPipeline(
      ctx,
      ctx.getDocumentBinding(),
      sourceId,
      loadResult,
      isCurrent,
    )
  },
}

export const DocumentSaveOperator: OperatorType = {
  id: 'OPERATOR_DOCUMENT_SAVE',
  label: '保存文档',
  description: '保存到当前 Document 绑定',

  poll(ctx) {
    const b = ctx.getDocumentBinding().value
    if (b.sourceId !== 'wiki-data') return false
    // 没有当前文档就没有可写产物；缺失 current 不得被当成"远端干净"而放行。
    if (!ctx.hasLoadedDocument()) return false
    // **Wiki 远端是否陈旧**的唯一判据：完整产物 vs 远端基线（全量 canonical 比较）。
    // 摘要草稿只回答"写什么摘要"，不能回答"远端是否落后"（cellGrid 等字段不在其中）。
    return wikiRemoteDirtyOf(ctx)
  },

  async exec(ctx, props) {
    const binding = ctx.getDocumentBinding().value
    if (binding.sourceId !== 'wiki-data') {
      throw new Error('当前未绑定 Wiki 结构数据')
    }
    const source = wikiDataPageSource
    if (props.dryRun) {
      const ui = ctx.wm.chrome.wikiUi
      const plain = ctx.plainForSave().plain
      // 只接收本轮预检的结果。后发预检、已关闭的弹窗和换页都不能被旧请求接管。
      const isCurrent = () => ctx.getDocumentBinding().value === binding &&
        !hasWikiRemoteChanges(plain, ctx.plainForSave().plain)
      if (ui && ui.modal.value === null) ui.savePreview.value = { isCurrent }
      const state = ui?.modal.value === null ? ui.savePreview.value : null
      const showPreview = (msg: string, error?: unknown) => {
        if (!ui || !state || ui.savePreview.value !== state) return
        if (ui.modal.value !== null || ctx.getDocumentBinding().value !== binding) {
          ui.savePreview.value = null
          return
        }
        if (error != null) setWikiPreviewError(state, error)
        else state.message = isCurrent() ? msg : WIKI_PREVIEW_STALE
        ui.modal.value = 'save-preview'
      }
      try {
        const result = await source.save(ctx, { dryRun: true })
        const plan = result.plan!
        showPreview(plan.mode === 'single'
          ? '将写入 1 页（单文件）'
          : `将写入 ${plan.pages.length} 页（索引 + ${plan.partCount} 分片）。若已有同名分片，请换名另存。`)
      } catch (err) {
        showPreview('', err)
        throw err
      }
      return
    }
    const summary = String(props.summary ?? binding.pendingSaveSummary ?? '')
      // ── 保存**发起时**捕获起点快照（内核保存基线在途 + 外部绑定投影），完成时只交结局 ──
    const ticket = beginDocumentSave(ctx)
    if (ticket === null) {
      // 串行化：已有在途保存（或内核不可保存）⇒ 如实拒绝，不并发、不排队
      ctx.log.warn('Wiki 保存', '已有保存在途或当前无保存权威，本次未提交')
      return
    }
    try {
      const result = await source.save(ctx, { summary })
      completeDocumentSave(ctx, ticket, { kind: 'committed', revisionId: result.revisionId }, 'wiki')
      ctx.log.info('Wiki 保存', binding.locator, { revisionId: result.revisionId })
    } catch (err) {
        // 失败**不推进**基线（domain/document#completeSave 只认 committed）
      completeDocumentSave(ctx, ticket, {
        kind: 'failed',
        code: (err as { code?: string }).code ?? 'wiki-save-failed',
      }, 'wiki')
      if (isEditConflictError(err)) {
        const ui = ctx.wm.chrome.wikiUi
        const msg = err instanceof Error ? err.message : String(err)
        if (ui) ui.conflictMessage.value = msg
        const e = new Error(msg) as Error & { code: string }
        e.code = 'wiki-editconflict'
        throw e
      }
      throw err
    }
  },
}

export const WikiReloadOperator: OperatorType = {
  id: 'OPERATOR_WIKI_RELOAD',
  label: '重新载入 Wiki 数据',
  poll(ctx) {
    return ctx.getDocumentBinding().value.sourceId === 'wiki-data'
  },
  async exec(ctx) {
    const locator = ctx.getDocumentBinding().value.locator
    if (!locator) return
    await ctx.getOperators().exec('OPERATOR_DOCUMENT_LOAD', {
      sourceId: 'wiki-data',
      title: locator,
      reload: true,
    })
  },
}

export const WikiPreviewSaveOperator: OperatorType = {
  id: 'OPERATOR_WIKI_PREVIEW_SAVE',
  label: '保存预检',
  poll(ctx) {
    return DocumentSaveOperator.poll!(ctx)
  },
  async exec(ctx) {
    await ctx.getOperators().exec('OPERATOR_DOCUMENT_SAVE', { dryRun: true })
  },
}
