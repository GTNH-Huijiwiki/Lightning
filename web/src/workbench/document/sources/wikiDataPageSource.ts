import { buildEnvelopePackage } from '@/pure/envelope'
import {
  applyUploadPlan,
  checkUploadTarget,
  createWikiApi,
  fetchPageJson,
  WikiApiError,
  isEditConflictError,
  isWikiApiAvailable,
  loadStructureData,
  previewUploadPlan,
} from '@/wiki/mwApiAdapter'
import { WIKI_DEFAULT_EDIT_SUMMARY } from '@/wiki/wikiEditSummary'
import { displayNameFromLocator } from '@/wiki/wikiUrls'
import { indexTitle, normalizeBase } from '@/util/wikiStructureData'
import type { DocumentBinding, DocumentLoadResult, DocumentSaveProps, DocumentSaveResult, DocumentSource } from '../types'
import { hasWikiRemoteChanges } from '@/wiki/wikiRemoteDirty'
import { decodeEnvelopePayload, isEnvelopeDocument } from '@/render/data/compactSceneDocument'

/** 旧单页只修改作者时，保留原压缩正文、包版本和未编辑字段。其他编辑仍由内核投影保存。 */
async function legacyAuthorUpdate(binding: DocumentBinding, plain: Readonly<Record<string, unknown>>) {
  const before = binding.saveBaseline
  if (binding.sourceId !== 'wiki-data' || !before || binding.remoteRevisionId == null) return null
  const oldMeta = before.meta as Record<string, unknown> | undefined
  const newMeta = plain.meta as Record<string, unknown> | undefined
  if (typeof oldMeta?.author !== 'string' || typeof newMeta?.author !== 'string'
    || newMeta.author === oldMeta.author) return null
  const originalAuthor = { ...plain, meta: { ...newMeta, author: oldMeta.author } }
  if (hasWikiRemoteChanges(before, originalAuthor)) return null

  const { doc, revisionId } = await fetchPageJson(createWikiApi(), binding.locator)
  if (revisionId !== binding.remoteRevisionId) {
    throw new WikiApiError('页面已变化，请重新加载', 'editconflict')
  }
  if (!isEnvelopeDocument(doc) || doc.meta?.author !== oldMeta.author) return null
  const inner = await decodeEnvelopePayload(doc)
  if ('format_version' in inner || 'meta' in inner || 'author' in inner) return null
  return { ...doc, meta: { ...doc.meta, author: newMeta.author } }
}

/** 确认弹窗、独立预检、实际保存都从同一份文档快照按相同规则选择正文。 */
export async function planWikiSave(
  binding: DocumentBinding,
  plain: Readonly<Record<string, unknown>>,
  props: DocumentSaveProps,
) {
  const saveAs = props.saveAsBase != null
  const base = saveAs ? normalizeBase(String(props.saveAsBase)) : displayNameFromLocator(binding.locator)
  const baserevid = saveAs ? null : binding.remoteRevisionId
  if (!saveAs && baserevid == null) {
    throw new WikiApiError('缺少原页面修订号，请重新加载或另存为新名称')
  }
  const preserved = saveAs ? null : await legacyAuthorUpdate(binding, plain)
  const plan = previewUploadPlan(base, preserved ?? buildEnvelopePackage(plain))
  // 创建分片时，预检需确认目标索引与分片占用情况。普通单页编辑仍可在本地预检。
  if (props.dryRun && plan.mode === 'multipart') {
    await checkUploadTarget(createWikiApi(), plan, baserevid)
  }
  return { plan, baserevid }
}

export const wikiDataPageSource: DocumentSource = {
  id: 'wiki-data',
  label: 'Wiki Data',

  poll(_ctx) {
    return isWikiApiAvailable()
  },

  async load(_ctx, props): Promise<DocumentLoadResult> {
    const title = String(props.title ?? props.locator ?? '')
    const api = createWikiApi()
    const loaded = await loadStructureData(api, title)
    return {
      raw: loaded.raw,
      locator: loaded.locator,
      revisionId: loaded.revisionId,
      displayName: loaded.base,
    }
  },

  async save(ctx, props): Promise<DocumentSaveResult> {
    const binding = ctx.getDocumentBinding().value
    const plain = ctx.plainForSave().plain
    if (!plain) throw new Error('无场景可保存')
    try {
      const { plan, baserevid } = await planWikiSave(binding, plain, props)
      if (props.dryRun) return { plan }
      const api = createWikiApi()
      const { lastRevisionId } = await applyUploadPlan(api, plan, {
        summary: props.summary ?? binding.pendingSaveSummary ?? WIKI_DEFAULT_EDIT_SUMMARY,
        baserevid,
        onProgress: msg => {
          ctx.log.setStatus(msg)
        },
      })
      return { revisionId: lastRevisionId, plan }
    } catch (err) {
      if (isEditConflictError(err, !props.dryRun)) {
        throw Object.assign(new Error('页面已被他人修改，请重新载入后再保存。'), {
          code: 'wiki-editconflict',
        })
      }
      throw err
    }
  },
}

export function wikiLocatorForBase(base: string): string {
  return indexTitle(normalizeBase(base))
}

export function wikiBaseFromBinding(locator: string): string {
  return displayNameFromLocator(locator)
}
