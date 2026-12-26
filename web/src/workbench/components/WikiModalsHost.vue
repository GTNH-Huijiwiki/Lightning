<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { Context } from '@/runtime/context'
import { WIKI_PREVIEW_STALE } from '@/runtime/wikiUi'
import { WIKI_DEFAULT_EDIT_SUMMARY } from '@/wiki/wikiEditSummary'
import WikiStructurePickerModal from './WikiStructurePickerModal.vue'

const props = defineProps<{ ctx: Context }>()

const wikiUi = props.ctx.wm.chrome.wikiUi!

const modal = computed(() => wikiUi.modal.value)
const saveConfirm = computed(() => wikiUi.saveConfirm.value)
const savePreview = computed(() => wikiUi.savePreview.value)
const summaryDraft = ref('')
const saveError = ref('')

/**
 * 弹窗作用域 id（**显式**）。
 *
 * ## 输入面的删除记录
 *
 * 删除前这里走的是 `@/wiki/wikiInputShield` 的两个全局副作用：
 *
 * ```ts
 * import { bindWikiModalEscape, setWikiModalOpen } from '@/wiki/wikiInputShield'
 * watch(modal, (m) => { setWikiModalOpen(m != null) }, { immediate: true })  // ← 模块级 let 布尔
 * onMounted(() => { unbindModalEscape = bindWikiModalEscape(closeModal) })   // ← window capture keydown
 * ```
 *
 * 三处问题：
 *  1. `setWikiModalOpen` 写的是**模块级变量** —— 同页多实例（工作台 + 嵌入预览）
 *     互相覆盖，后挂的弹窗决定先挂弹窗的按键归属；
 *  2. `bindWikiModalEscape` 是**第三条** window 级 capture keydown
 *     （另两条在 `chromeBinder`/`viewportBinder`），Escape 会被多处各消费一次；
 *  3. 它只处理 Escape，其余键靠`shouldSkipWorkbenchDocumentKeydown` 的
 *     "弹窗开着就全跳过"粗糙兜底 —— 于是弹窗里的文本框也收不到任何键。
 *
 * 取代它的是 `ModalScopeState`（`domain/input`）：
 *  - 作用域按 **id** 登记（不共享全局布尔）；
 *  - 层级优先级由纯路由判定（Escape → `modal.close`；弹窗**内部**的文本控件
 *    仍走 `text` 层，不被"模态优先"吃掉）；
 *  - 不再需要第三条监听。
 *
 * 本组件现在只**声明事实**：哪个作用域开着、是否阻断背景、哪些是它自己的文本控件。
 */
const SCOPE_ID = 'wiki-modal'

watch(saveConfirm, v => {
  if (v) summaryDraft.value = v.defaultSummary
})

watch(modal, m => {
  if (m === 'save-as') summaryDraft.value = WIKI_DEFAULT_EDIT_SUMMARY
})

function closeModal() {
  wikiUi.modal.value = null
  wikiUi.saveConfirm.value = null
  wikiUi.savePreview.value = null
}

function currentScopeId(): string | null {
  const m = modal.value
  if (m === null) return null
  return `${SCOPE_ID}:${m}`
}

/**
 * 当前可见弹窗的**根元素**（`ModalScopeDeclaration.root` 的落点）。
 *
 * 三个 `v-if` 兄弟共用同一个 ref 名（同一时刻只挂载一个）；picker 是组件，取其 `$el`。
 * 不登记它 ⇒ 弹窗内的 textarea / 搜索框拿不到 `pointerdown` 的默认行为（焦点），
 * 且 keydown 会被模态分支 `preventDefault` ⇒ 一个字也打不进去（同族缺陷）。
 */
const modalRootEl = ref<HTMLElement | null>(null)
const pickerRef = ref<{ $el?: Element } | null>(null)

/** 根元素（按当前弹窗取值；事件发生时求值，此时 DOM 已 patch）。 */
function modalRootOf(): Element | null {
  if (modal.value === 'picker') return pickerRef.value?.$el ?? null
  return modalRootEl.value
}

let unbindScope: (() => void) | null = null

watch(
  modal,
  (m) => {
    unbindScope?.()
    unbindScope = null
    if (m === null) return
    unbindScope = props.ctx.wm.requireInputPort().openModalScope({
      scopeId: `${SCOPE_ID}:${m}`,
      blocksBackground: true,
      confirmOnEnter: false,
      // 弹窗**内部**是普通 DOM（见 modalRootOf 的说明）
      root: modalRootOf,
      // 弹窗**自己**的文本控件：它们在弹窗内仍接收输入（层级示例）
      textControlIds: ['wiki-edit-summary', 'wiki-save-as-name'],
      onEscape: closeModal,
    })
  },
  { immediate: true },
)

onMounted(() => {
  // 只读诊断：把当前作用域暴露给 e2e 探针（不参与业务）
  void currentScopeId()
})
onBeforeUnmount(() => {
  unbindScope?.()
  unbindScope = null
})

async function onPick(title: string) {
  closeModal()
  await props.ctx.getOperators().exec('OPERATOR_DOCUMENT_LOAD', {
    sourceId: 'wiki-data',
    title,
  })
}

async function reloadWiki() {
  const binding = props.ctx.getDocumentBinding().value
  try {
    // 丢弃未保存修改仍由正式的文档装载流程确认。
    await props.ctx.getOperators().exec('OPERATOR_WIKI_RELOAD')
  } catch (err) {
    if (props.ctx.getDocumentBinding().value !== binding || modal.value !== null) return
    saveError.value = '重新载入失败。' + (err instanceof Error ? err.message : String(err))
    wikiUi.modal.value = 'save-error'
  }
}

async function reloadAfterConflict() {
  const state = modal.value === 'save-confirm' ? saveConfirm.value
    : modal.value === 'save-preview' ? savePreview.value : null
  if (state?.errorCode !== 'wiki-editconflict') return
  if (!state.isCurrent()) {
    state.error = WIKI_PREVIEW_STALE
    state.errorCode = undefined
    return
  }
  closeModal()
  await reloadWiki()
}

async function confirmSave() {
  const state = saveConfirm.value
  if (!state?.planMode || state.error || modal.value !== 'save-confirm') return
  if (!state.isCurrent()) {
    state.error = WIKI_PREVIEW_STALE
    return
  }
  const ref = props.ctx.getDocumentBinding()
  ref.value = { ...ref.value, pendingSaveSummary: summaryDraft.value }
  const binding = ref.value
  closeModal()
  try {
    await props.ctx.getOperators().exec('OPERATOR_DOCUMENT_SAVE', {
      summary: summaryDraft.value,
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    props.ctx.log.error('Wiki 保存', message)
    if (ref.value !== binding || modal.value !== null) return
    if ((err as { code?: string })?.code === 'wiki-editconflict') {
      if (window.confirm(`${message}\n\n是否重新载入最新版本？`)) {
        await reloadWiki()
      }
      return
    }
    saveError.value = message
    wikiUi.modal.value = 'save-error'
  }
}

async function runSaveAs() {
  const name = saveAsName.value.trim()
  if (!name) return
  const binding = props.ctx.getDocumentBinding().value
  closeModal()
  try {
    await props.ctx.getOperators().exec('OPERATOR_WIKI_SAVE_AS', {
      baseName: name,
      summary: summaryDraft.value || WIKI_DEFAULT_EDIT_SUMMARY,
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    props.ctx.log.error('Wiki 另存为', message)
    if (props.ctx.getDocumentBinding().value !== binding || modal.value !== null) return
    saveError.value = message
    wikiUi.modal.value = 'save-error'
  }
}

const saveAsName = ref('')
</script>

<template>
  <WikiStructurePickerModal
    ref="pickerRef"
    :ctx="ctx"
    :open="modal === 'picker'"
    @close="closeModal"
    @selected="onPick"
  />

  <div
    v-if="modal === 'save-confirm' && saveConfirm"
    ref="modalRootEl"
    class="wiki-modal-backdrop"
    @mousedown.self="closeModal"
    @keydown.stop
    @keydown.esc="closeModal"
  >
    <div class="wiki-modal" role="dialog">
      <h3 class="wiki-modal__title">保存到 Wiki</h3>
      <p v-if="saveConfirm.error" role="alert">{{ saveConfirm.error }}</p>
      <p v-else-if="!saveConfirm.planMode" role="status">正在预检保存内容…</p>
      <p v-else-if="saveConfirm.planMode === 'single'" class="wiki-modal__hint">将写入 1 页</p>
      <p v-else class="wiki-modal__hint">
        将写入索引和 {{ saveConfirm.planPartCount }} 个分片。若已有同名分片，请换名另存。
      </p>
      <label class="wiki-modal__label">编辑摘要</label>
      <textarea v-model="summaryDraft" class="wiki-modal__textarea" rows="3" maxlength="500" />
      <div class="wiki-modal__actions">
        <button type="button" @click="closeModal">取消</button>
        <button
          v-if="saveConfirm.errorCode === 'wiki-editconflict'"
          type="button"
          @click="reloadAfterConflict"
        >重新载入最新版本</button>
        <button
          type="button"
          class="wiki-modal__primary"
          :disabled="!saveConfirm.planMode || !!saveConfirm.error"
          @click="confirmSave"
        >确认保存</button>
      </div>
    </div>
  </div>

  <div
    v-if="modal === 'save-preview' || modal === 'save-error'"
    ref="modalRootEl"
    class="wiki-modal-backdrop"
    @mousedown.self="closeModal"
    @keydown.stop
    @keydown.esc="closeModal"
  >
    <div class="wiki-modal" role="dialog">
      <h3 class="wiki-modal__title">{{ modal === 'save-error' ? 'Wiki 保存失败' : '分片预检' }}</h3>
      <p v-if="modal === 'save-error'" role="alert">{{ saveError }}</p>
      <p v-else-if="savePreview?.error" role="alert">{{ savePreview.error }}</p>
      <p v-else>{{ savePreview?.message }}</p>
      <div class="wiki-modal__actions">
        <button type="button" @click="closeModal">关闭</button>
        <button
          v-if="modal === 'save-preview' && savePreview?.errorCode === 'wiki-editconflict'"
          type="button"
          @click="reloadAfterConflict"
        >重新载入最新版本</button>
      </div>
    </div>
  </div>

  <div
    v-if="modal === 'save-as'"
    ref="modalRootEl"
    class="wiki-modal-backdrop"
    @mousedown.self="closeModal"
    @keydown.stop
    @keydown.esc="closeModal"
  >
    <div class="wiki-modal" role="dialog">
      <h3 class="wiki-modal__title">另存为新结构</h3>
      <p class="wiki-modal__hint">请使用新名称。已存在的结构或上次上传留下的同名分片都不会被覆盖。</p>
      <input v-model="saveAsName" class="wiki-modal__input" placeholder="结构名称" />
      <textarea v-model="summaryDraft" class="wiki-modal__textarea" rows="2" placeholder="编辑摘要（可选）" />
      <div class="wiki-modal__actions">
        <button type="button" @click="closeModal">取消</button>
        <button type="button" class="wiki-modal__primary" :disabled="!saveAsName.trim()" @click="runSaveAs">
          保存
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.wiki-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 50000;
  background: rgba(0, 0, 0, 0.55);
  display: flex;
  align-items: center;
  justify-content: center;
}
.wiki-modal {
  width: min(400px, 92vw);
  overflow-wrap: anywhere;
  background: var(--wb-panel-bg, #1e1e1e);
  color: var(--wb-text, #eee);
  border-radius: 8px;
  padding: 16px;
}
.wiki-modal__title { margin: 0 0 8px; font-size: 15px; }
.wiki-modal__hint { font-size: 12px; color: var(--wb-text-muted); margin: 0 0 10px; }
.wiki-modal__label { display: block; font-size: 11px; margin-bottom: 4px; }
.wiki-modal__input,
.wiki-modal__textarea {
  width: 100%;
  box-sizing: border-box;
  padding: 8px;
  margin-bottom: 10px;
}
.wiki-modal__actions { display: flex; gap: 8px; justify-content: flex-end; }
.wiki-modal__primary { font-weight: 600; }
</style>
