import { ref, type Ref } from 'vue'

export type WikiModalKind =
  | 'picker'
  | 'save-confirm'
  | 'save-as'
  | 'save-preview'
  | 'save-error'
  | null

export interface WikiSavePreviewState {
  message?: string
  error?: string
  errorCode?: 'wiki-editconflict'
  isCurrent(): boolean
}

export interface WikiSaveConfirmState extends WikiSavePreviewState {
  defaultSummary: string
  planPartCount: number
  /** null 表示尚无可确认的计划（预检中或失败）。 */
  planMode: 'single' | 'multipart' | null
}

export const WIKI_PREVIEW_STALE = '文档或保存目标已变化，请关闭后重新预检。'

// 确认框拿到 API 错误码，独立预检拿到文档源的错误码。冲突操作不从文案推断。
export function setWikiPreviewError(state: WikiSavePreviewState, err: unknown): void {
  const code = (err as { code?: string })?.code
  const current = state.isCurrent()
  state.error = current ? (err instanceof Error ? err.message : String(err)) : WIKI_PREVIEW_STALE
  state.errorCode = current && (code === 'editconflict' || code === 'wiki-editconflict')
    ? 'wiki-editconflict' : undefined
}

export interface WikiUiState {
  modal: Ref<WikiModalKind>
  saveConfirm: Ref<WikiSaveConfirmState | null>
  savePreview: Ref<WikiSavePreviewState | null>
  conflictMessage: Ref<string | null>
  /** mw 登录可用（驱动菜单栏 Wiki 文件项刷新） */
  mwReady: Ref<boolean>
}

export function createWikiUiState(): WikiUiState {
  return {
    modal: ref<WikiModalKind>(null),
    saveConfirm: ref<WikiSaveConfirmState | null>(null),
    savePreview: ref<WikiSavePreviewState | null>(null),
    conflictMessage: ref<string | null>(null),
    mwReady: ref(false),
  }
}
