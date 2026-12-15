import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  Eye,
  EyeOff,
  FolderOpen,
  GripVertical,
  HardDrive,
  Keyboard,
  Layers,
  Loader2,
  Lock,
  Plus,
  Puzzle,
  RefreshCw,
  RotateCcw,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Trash2,
  Wifi,
  X,
  XCircle
} from 'lucide-react'
import {
  DEFAULT_FOLLOWUP_RETENTION_COUNT,
  DEFAULT_FOLLOWUP_SUGGESTIONS_ENABLED,
  MAX_FOLLOWUP_RETENTION_COUNT,
  MIN_FOLLOWUP_RETENTION_COUNT,
  SETTINGS_TAB_OPTIONS,
  normalizeFollowUpRetentionCount,
  type BabelDocCheckResult,
  type BabelDocPluginConfig,
  type DiscoveryTranslateConfig,
  type ModelProfile,
  type PythonEnvStatus,
  type SaveModelProfileInput,
  type ScholarInboxFeedbackSummary,
  type ScholarInboxPluginConfig,
  type ScholarInboxStatus,
  type SettingsTabId,
  type StorageCleanupCategoryId,
  type StorageScanReport
} from '@shared/types'
import {
  DEFAULT_SHORTCUTS,
  SHORTCUT_DEFINITIONS,
  eventToShortcutCombo,
  findShortcutConflict,
  formatShortcutDisplay,
  isEditableEventTarget,
  matchesShortcut,
  type ShortcutAction
} from '@shared/shortcuts'
import { useAppStore } from '../../store/useAppStore'
import { ConfirmModal } from '../common/ConfirmModal'
import {
  NEW_MODEL_DRAFT_KEY,
  collectDirtyDraftsToSave,
  isModelDraftDirty,
  profileToModelForm,
  resolveFormForSelection,
  upsertModelDraft
} from '@shared/model-drafts'
import {
  applyReorderMove,
  computeReorderDisplacements,
  computeTargetIndex,
  type ReorderSlotMetric
} from '@shared/reorder-layout'

interface ModelDragSession {
  profileId: string
  fromIndex: number
  targetIndex: number
  slots: ReorderSlotMetric[]
  gapPx: number
  overlayLeft: number
  overlayWidth: number
  originViewportTop: number
  initialScrollTop: number
  deltaY: number
  lifted: boolean
  settling: boolean
  settleDeltaY: number
}

function formatStorageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

const PROVIDER_PRESETS: Array<{
  label: string
  name: string
  baseUrl: string
  modelId: string
  supportsVision: boolean
}> = [
  {
    label: 'OpenAI (GPT-4o)',
    name: 'OpenAI GPT-4o',
    baseUrl: 'https://api.openai.com/v1',
    modelId: 'gpt-4o',
    supportsVision: true
  },
  {
    label: 'DeepSeek',
    name: 'DeepSeek Chat',
    baseUrl: 'https://api.deepseek.com/v1',
    modelId: 'deepseek-chat',
    supportsVision: false
  },
  {
    label: 'Gemini (OpenAI兼容)',
    name: 'Gemini 2.5 Flash',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    modelId: 'gemini-2.5-flash',
    supportsVision: true
  },
  {
    label: 'OpenRouter',
    name: 'OpenRouter Claude/GPT',
    baseUrl: 'https://openrouter.ai/api/v1',
    modelId: 'anthropic/claude-sonnet-4',
    supportsVision: true
  },
  {
    label: 'Ollama 本地',
    name: 'Ollama Local',
    baseUrl: 'http://localhost:11434/v1',
    modelId: 'qwen2.5:14b',
    supportsVision: false
  }
]

const PERSONA_PRESETS = [
  {
    label: 'DL / PyTorch 熟手',
    text: '我熟悉 PyTorch、Transformer、注意力机制、反向传播与常见优化器。请跳过基础概念科普，直接讲本文的增量创新点、数学推导跳步、张量维度对齐与复现工程细节。'
  },
  {
    label: '算法与数学推导导向',
    text: '请重点保持数学严谨性：明确每个符号的域与维度，补全公式省略的中间推导步骤，并用小规模具体数值例子验证直观含义。'
  },
  {
    label: '跨方向速通',
    text: '这篇论文属于我相对不熟悉的子领域，请在严谨拆解的同时用简洁直观的类比补齐必要的前置概念。'
  }
]

const EMPTY_FORM: SaveModelProfileInput = {
  name: '',
  baseUrl: 'https://api.openai.com/v1',
  apiKey: '',
  modelId: '',
  supportsVision: true,
  isDefaultText: true,
  isDefaultVision: true
}

const XIONGER_REFUSE_INITIAL_TOASTS = [
  '大胆！熊二大人岂是你说关就能关的',
  '开关已自动弹回：熊二大人千古！',
  '莫要放肆，速速向熊二大人请教论文',
  '此开关仅作装饰，唯熊二大人马首是瞻'
] as const

const XIONGER_REFUSE_ESCALATED_TOASTS = [
  '别点了别点了，熊二大人已焊死在源码里了',
  '再点一下，熊二大人要给你加三篇顶会精读了',
  '放弃抵抗吧，熊二大人千古！'
] as const

export const ModelSettingsModal: React.FC = () => {
  const {
    settingsOpen,
    setSettingsOpen,
    modelProfiles,
    appSettings,
    extensions,
    papers,
    activePaperId,
    projects,
    saveModelProfile,
    deleteModelProfile,
    reorderModelProfiles,
    saveAppSettings,
    updatePaperPersona,
    updateShortcut,
    resetShortcuts,
    refreshExtensions,
    toggleExtension,
    setScholarInboxSession,
    showToast
  } = useAppStore()

  const activePaper = activePaperId ? (papers.find((p) => p.id === activePaperId) ?? null) : null
  const paperProject =
    activePaper?.projectId ? (projects.find((p) => p.id === activePaper.projectId) ?? null) : null

  const personaScope: 'paper' | 'global' = activePaper ? 'paper' : 'global'

  const [activeTab, setActiveTab] = useState<SettingsTabId>('models')
  const [recordingAction, setRecordingAction] = useState<ShortcutAction | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [form, setForm] = useState<SaveModelProfileInput>(EMPTY_FORM)
  const [modelDrafts, setModelDrafts] = useState<Record<string, SaveModelProfileInput>>({})
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null)
  const [fetchingModels, setFetchingModels] = useState(false)
  const [remoteModels, setRemoteModels] = useState<string[]>([])
  const [remoteModelsOpen, setRemoteModelsOpen] = useState(false)
  const [remoteModelFilter, setRemoteModelFilter] = useState('')
  const [pressingModelId, setPressingModelId] = useState<string | null>(null)
  const [dragSession, setDragSession] = useState<ModelDragSession | null>(null)
  const [pendingDeleteProfile, setPendingDeleteProfile] = useState<ModelProfile | null>(null)
  const modelListRef = useRef<HTMLDivElement | null>(null)
  const modelCardRefs = useRef<Map<string, HTMLDivElement>>(new Map())
  const suppressClickRef = useRef(false)
  const dragCleanupRef = useRef<(() => void) | null>(null)
  const settleTimerRef = useRef<number | null>(null)

  const dragDisplacements = useMemo(() => {
    if (!dragSession) return null
    return computeReorderDisplacements(
      dragSession.slots,
      dragSession.fromIndex,
      dragSession.targetIndex,
      dragSession.gapPx
    )
  }, [dragSession])

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.()
      if (settleTimerRef.current !== null) {
        window.clearTimeout(settleTimerRef.current)
        settleTimerRef.current = null
      }
    }
  }, [])

  // Persona tab state
  const [personaDraft, setPersonaDraft] = useState('')
  const [showUpperLayers, setShowUpperLayers] = useState(false)
  const [savingPersona, setSavingPersona] = useState(false)

  // General tab state (strictly global)
  const [defaultTabDraft, setDefaultTabDraft] = useState<SettingsTabId>('models')
  const [pythonPathDraft, setPythonPathDraft] = useState('')
  const [openAlexApiKeyDraft, setOpenAlexApiKeyDraft] = useState('')
  const [showOpenAlexKey, setShowOpenAlexKey] = useState(false)
  const [savingGeneral, setSavingGeneral] = useState(false)
  const [checkingPy, setCheckingPy] = useState(false)
  const [pyStatus, setPyStatus] = useState<PythonEnvStatus | null>(null)
  const [refreshingExts, setRefreshingExts] = useState(false)
  const [hideXiongerBounce, setHideXiongerBounce] = useState(false)
  const hideXiongerTimerRef = useRef<number | null>(null)
  const hideXiongerAttemptsRef = useRef(0)

  useEffect(() => {
    if (!settingsOpen) {
      if (hideXiongerTimerRef.current !== null) {
        window.clearTimeout(hideXiongerTimerRef.current)
        hideXiongerTimerRef.current = null
      }
      setHideXiongerBounce(false)
    }
    return () => {
      if (hideXiongerTimerRef.current !== null) {
        window.clearTimeout(hideXiongerTimerRef.current)
        hideXiongerTimerRef.current = null
      }
    }
  }, [settingsOpen])

  const handleAttemptHideXionger = () => {
    if (hideXiongerTimerRef.current !== null) {
      window.clearTimeout(hideXiongerTimerRef.current)
    }
    setHideXiongerBounce(true)
    const attempt = ++hideXiongerAttemptsRef.current
    const message =
      attempt <= XIONGER_REFUSE_INITIAL_TOASTS.length
        ? XIONGER_REFUSE_INITIAL_TOASTS[attempt - 1]
        : XIONGER_REFUSE_ESCALATED_TOASTS[
            (attempt - XIONGER_REFUSE_INITIAL_TOASTS.length - 1) %
              XIONGER_REFUSE_ESCALATED_TOASTS.length
          ]
    hideXiongerTimerRef.current = window.setTimeout(() => {
      setHideXiongerBounce(false)
      hideXiongerTimerRef.current = null
      showToast(message, 'info')
    }, 220)
  }

  // Plugin config states: BabelDOC & Discovery Translate
  const [babeldocConfig, setBabeldocConfig] = useState<BabelDocPluginConfig>({
    executablePath: '',
    baseUrl: '',
    apiKey: '',
    model: '',
    qps: 4,
    langIn: 'en',
    langOut: 'zh-CN',
    customSystemPrompt: '',
    disableRichText: false,
    autoExtractGlossary: true
  })
  const [babeldocCheck, setBabeldocCheck] = useState<BabelDocCheckResult | null>(null)
  const [checkingBabeldoc, setCheckingBabeldoc] = useState(false)
  const [savingBabeldoc, setSavingBabeldoc] = useState(false)
  const [readingBabeldocLocal, setReadingBabeldocLocal] = useState(false)
  const [showBabeldocKey, setShowBabeldocKey] = useState(false)

  const [discoveryTranslateConfig, setDiscoveryTranslateConfig] =
    useState<DiscoveryTranslateConfig>({
      autoTranslate: false,
      modelProfileId: null
    })
  const [savingDiscoveryTranslate, setSavingDiscoveryTranslate] = useState(false)

  // Plugin config states: Scholar Inbox
  const [scholarInboxConfig, setScholarInboxConfig] = useState<ScholarInboxPluginConfig>({
    autoBookmarkOnImport: true,
    alignedRankingMode: 'freshness-boost'
  })
  const [scholarInboxStatus, setScholarInboxStatus] = useState<ScholarInboxStatus | null>(null)
  const [scholarInboxFeedback, setScholarInboxFeedback] =
    useState<ScholarInboxFeedbackSummary | null>(null)
  const [savingScholarInbox, setSavingScholarInbox] = useState(false)
  const [checkingScholarInbox, setCheckingScholarInbox] = useState(false)
  const [loggingInScholarWindow, setLoggingInScholarWindow] = useState(false)
  const [showScholarMagicInput, setShowScholarMagicInput] = useState(false)
  const [scholarMagicLink, setScholarMagicLink] = useState('')
  const [bindingScholarMagic, setBindingScholarMagic] = useState(false)
  const [showScholarDismissedList, setShowScholarDismissedList] = useState(false)

  // General tab bottom section: manual storage & cache cleanup state
  const [storageReport, setStorageReport] = useState<StorageScanReport | null>(null)
  const [scanningStorage, setScanningStorage] = useState(false)
  const [cleaningStorage, setCleaningStorage] = useState(false)
  const [selectedCleanupIds, setSelectedCleanupIds] = useState<Set<StorageCleanupCategoryId>>(
    () => new Set()
  )
  const [expandedCleanupIds, setExpandedCleanupIds] = useState<Set<StorageCleanupCategoryId>>(
    () => new Set()
  )
  const [cleanupConfirmOpen, setCleanupConfirmOpen] = useState(false)
  const [cleanupConfirmShowDetails, setCleanupConfirmShowDetails] = useState(false)

  useEffect(() => {
    if (!settingsOpen) {
      // Discard any unsaved in-modal model drafts and active drag state when exiting Settings
      dragCleanupRef.current?.()
      if (settleTimerRef.current !== null) {
        window.clearTimeout(settleTimerRef.current)
        settleTimerRef.current = null
      }
      setPressingModelId(null)
      setDragSession(null)
      setModelDrafts({})
      return
    }
    setModelDrafts({})
    setTestResult(null)
    setRemoteModels([])
    setRemoteModelsOpen(false)
    setRemoteModelFilter('')
    setPyStatus(null)
    setStorageReport(null)
    setSelectedCleanupIds(new Set())
    setExpandedCleanupIds(new Set())
    setCleanupConfirmOpen(false)
    setCleanupConfirmShowDetails(false)
    setShowUpperLayers(false)
    setRecordingAction(null)

    const preferredTab = appSettings.defaultSettingsTab || 'models'
    setActiveTab(preferredTab)
    setDefaultTabDraft(preferredTab)
    setPythonPathDraft(appSettings.pythonPath)
    setOpenAlexApiKeyDraft(appSettings.openAlexApiKey ?? '')
    setShowOpenAlexKey(false)
    setBabeldocCheck(null)
    setShowBabeldocKey(false)
    void refreshExtensions()
    void window.api.babeldoc?.getConfig?.().then((cfg) => {
      if (cfg) setBabeldocConfig(cfg)
    })
    void window.api.discoveryTranslate?.getConfig?.().then((cfg) => {
      if (cfg) setDiscoveryTranslateConfig(cfg)
    })
    void window.api.scholarInbox?.getConfig?.().then((cfg) => {
      if (cfg) setScholarInboxConfig(cfg)
    })
    void window.api.scholarInbox?.getStatus?.(false).then((st) => {
      if (st) setScholarInboxStatus(st)
    })
    void window.api.scholarInbox?.getFeedback?.().then((fb) => {
      if (fb) setScholarInboxFeedback(fb)
    })
    setShowScholarMagicInput(false)
    setScholarMagicLink('')
    setShowScholarDismissedList(false)

    if (activePaper) {
      setPersonaDraft(activePaper.readerPersona ?? '')
    } else {
      setPersonaDraft(appSettings.readerPersona ?? '')
    }

    // Always reload fresh form state from persisted modelProfiles on open
    if (modelProfiles.length > 0) {
      const target =
        (selectedId ? modelProfiles.find((p) => p.id === selectedId) : null) ?? modelProfiles[0]
      setSelectedId(target.id)
      setForm(profileToModelForm(target))
    } else {
      setSelectedId(null)
      setForm({ ...EMPTY_FORM, ...PROVIDER_PRESETS[0] })
    }
  }, [settingsOpen, activePaperId])

  // Capture new key combination while recording a shortcut
  useEffect(() => {
    if (!settingsOpen || !recordingAction) return
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault()
      e.stopPropagation()

      if (e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
        setRecordingAction(null)
        return
      }

      const combo = eventToShortcutCombo(e)
      if (!combo) return

      const conflict = findShortcutConflict(appSettings.shortcuts, recordingAction, combo)
      if (conflict) {
        showToast(
          `快捷键「${formatShortcutDisplay(combo)}」已被「${conflict.label}」占用`,
          'error'
        )
        setRecordingAction(null)
        return
      }

      const target = recordingAction
      setRecordingAction(null)
      void updateShortcut(target, combo)
    }

    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [settingsOpen, recordingAction, appSettings.shortcuts, updateShortcut, showToast])

  useEffect(() => {
    if (!cleanupConfirmOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !cleaningStorage) {
        e.preventDefault()
        e.stopPropagation()
        setCleanupConfirmOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [cleanupConfirmOpen, cleaningStorage])

  // Close settings modal on Escape or openSettings shortcut when not recording / confirming cleanup
  useEffect(() => {
    if (!settingsOpen || recordingAction || cleanupConfirmOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
        e.preventDefault()
        setSettingsOpen(false)
        return
      }
      const hasModifier = e.ctrlKey || e.metaKey || e.altKey
      if (
        (!isEditableEventTarget(e.target) || hasModifier) &&
        matchesShortcut(e, appSettings.shortcuts.openSettings)
      ) {
        e.preventDefault()
        setSettingsOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    settingsOpen,
    recordingAction,
    cleanupConfirmOpen,
    appSettings.shortcuts.openSettings,
    setSettingsOpen
  ])

  if (!settingsOpen) return null

  const currentDraftKey = selectedId ?? NEW_MODEL_DRAFT_KEY

  const buildDefaultNewForm = (): SaveModelProfileInput => ({
    ...EMPTY_FORM,
    isDefaultText: modelProfiles.length === 0,
    isDefaultVision: !modelProfiles.some((p) => p.isDefaultVision)
  })

  const updateCurrentForm = (
    updater:
      | SaveModelProfileInput
      | ((prev: SaveModelProfileInput) => SaveModelProfileInput)
  ) => {
    setForm((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater
      setModelDrafts((prevDrafts) =>
        upsertModelDraft(prevDrafts, currentDraftKey, next, modelProfiles)
      )
      return next
    })
  }

  const closeSettingsModal = () => {
    setModelDrafts({})
    setSettingsOpen(false)
  }

  const dirtyDraftCount = Object.entries(modelDrafts).filter(([key, draft]) => {
    if (key === NEW_MODEL_DRAFT_KEY) {
      return isModelDraftDirty(draft, null)
    }
    const saved = modelProfiles.find((p) => p.id === key)
    return Boolean(saved && isModelDraftDirty(draft, saved))
  }).length

  const handleSelectProfile = (p: ModelProfile) => {
    if (suppressClickRef.current) return
    setSelectedId(p.id)
    setForm(resolveFormForSelection(modelDrafts, p.id, modelProfiles, buildDefaultNewForm()))
    setTestResult(null)
    setRemoteModels([])
    setRemoteModelsOpen(false)
    setRemoteModelFilter('')
  }

  const handleModelCardPointerDown = (
    e: React.PointerEvent<HTMLDivElement>,
    profileId: string
  ) => {
    if (e.button !== 0 || modelProfiles.length < 2) return
    if ((e.target as HTMLElement | null)?.closest('button')) return
    if (dragSession?.settling) return

    dragCleanupRef.current?.()
    if (settleTimerRef.current !== null) {
      window.clearTimeout(settleTimerRef.current)
      settleTimerRef.current = null
    }

    const startX = e.clientX
    const startY = e.clientY
    const initialOrder = modelProfiles.map((m) => m.id)
    const fromIndex = initialOrder.indexOf(profileId)
    if (fromIndex === -1) return

    let isDragging = false
    let latestClientY = startY
    let autoScrollRaf: number | null = null
    let liftRaf: number | null = null
    let activeSession: ModelDragSession | null = null

    setPressingModelId(profileId)

    const stopListeners = () => {
      window.clearTimeout(timerId)
      if (autoScrollRaf !== null) {
        window.cancelAnimationFrame(autoScrollRaf)
        autoScrollRaf = null
      }
      if (liftRaf !== null) {
        window.cancelAnimationFrame(liftRaf)
        liftRaf = null
      }
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerCancel)
      window.removeEventListener('keydown', onKeyDown, true)
      dragCleanupRef.current = null
      setPressingModelId(null)
    }

    const updateDragPosition = (clientY: number) => {
      if (!activeSession) return
      const listEl = modelListRef.current
      const listRect = listEl?.getBoundingClientRect()
      const draggedSlot = activeSession.slots[activeSession.fromIndex]
      let rawDeltaY = clientY - startY

      if (listRect && draggedSlot) {
        const minDeltaY = listRect.top - 10 - activeSession.originViewportTop
        const maxDeltaY =
          listRect.bottom - draggedSlot.height + 10 - activeSession.originViewportTop
        rawDeltaY = Math.max(minDeltaY, Math.min(maxDeltaY, rawDeltaY))
      }

      const currentScrollTop = listEl?.scrollTop ?? activeSession.initialScrollTop
      const draggedContentTop =
        draggedSlot.top + rawDeltaY + (currentScrollTop - activeSession.initialScrollTop)
      const draggedCenterY = draggedContentTop + draggedSlot.height / 2
      const nextTargetIndex = computeTargetIndex(
        activeSession.slots,
        activeSession.fromIndex,
        draggedCenterY
      )

      activeSession = {
        ...activeSession,
        deltaY: rawDeltaY,
        targetIndex: nextTargetIndex
      }
      setDragSession(activeSession)
    }

    const runAutoScroll = () => {
      if (!isDragging || !activeSession) return
      const listEl = modelListRef.current
      if (listEl) {
        const rect = listEl.getBoundingClientRect()
        const edgeZone = 34
        let step = 0
        if (latestClientY < rect.top + edgeZone && listEl.scrollTop > 0) {
          const ratio = Math.max(0, (rect.top + edgeZone - latestClientY) / edgeZone)
          step = -Math.ceil(3 + ratio * 7)
        } else if (
          latestClientY > rect.bottom - edgeZone &&
          listEl.scrollTop < listEl.scrollHeight - listEl.clientHeight
        ) {
          const ratio = Math.max(0, (latestClientY - (rect.bottom - edgeZone)) / edgeZone)
          step = Math.ceil(3 + ratio * 7)
        }
        if (step !== 0) {
          listEl.scrollTop += step
          updateDragPosition(latestClientY)
        }
      }
      autoScrollRaf = window.requestAnimationFrame(runAutoScroll)
    }

    const finish = (commit: boolean, immediate = false) => {
      stopListeners()

      if (!isDragging || !activeSession) {
        setDragSession(null)
        return
      }

      const finalTargetIndex = commit ? activeSession.targetIndex : activeSession.fromIndex
      const finalOrder = applyReorderMove(initialOrder, activeSession.fromIndex, finalTargetIndex)
      const orderChanged = commit && finalTargetIndex !== activeSession.fromIndex

      if (immediate) {
        setDragSession(null)
        suppressClickRef.current = false
        if (orderChanged) {
          void reorderModelProfiles(finalOrder)
        }
        return
      }

      const listEl = modelListRef.current
      const listRect = listEl?.getBoundingClientRect()
      const currentScrollTop = listEl?.scrollTop ?? activeSession.initialScrollTop
      const { targetTop } = computeReorderDisplacements(
        activeSession.slots,
        activeSession.fromIndex,
        finalTargetIndex,
        activeSession.gapPx
      )
      const settleViewportTop = listRect
        ? listRect.top + targetTop - currentScrollTop
        : activeSession.originViewportTop
      const settleDeltaY = settleViewportTop - activeSession.originViewportTop

      const settlingSession: ModelDragSession = {
        ...activeSession,
        targetIndex: finalTargetIndex,
        lifted: false,
        settling: true,
        settleDeltaY
      }
      activeSession = settlingSession
      setDragSession(settlingSession)

      const reducedMotion =
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches
      const settleDurationMs = reducedMotion ? 0 : 175

      settleTimerRef.current = window.setTimeout(() => {
        settleTimerRef.current = null
        if (orderChanged) {
          void reorderModelProfiles(finalOrder)
        }
        setDragSession(null)
        window.setTimeout(() => {
          suppressClickRef.current = false
        }, 0)
      }, settleDurationMs)
    }

    const onPointerMove = (ev: PointerEvent) => {
      latestClientY = ev.clientY
      if (!isDragging) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) > 10) {
          finish(false, true)
        }
        return
      }
      ev.preventDefault()
      updateDragPosition(ev.clientY)
    }

    const onPointerUp = () => finish(true)
    const onPointerCancel = () => finish(false)
    const onKeyDown = (ev: KeyboardEvent) => {
      if (isDragging && ev.key === 'Escape') {
        ev.preventDefault()
        ev.stopPropagation()
        finish(false)
      }
    }

    const timerId = window.setTimeout(() => {
      const listEl = modelListRef.current
      const draggedEl = modelCardRefs.current.get(profileId)
      if (!listEl || !draggedEl) {
        finish(false, true)
        return
      }

      const listRect = listEl.getBoundingClientRect()
      const initialScrollTop = listEl.scrollTop
      const slots: ReorderSlotMetric[] = []
      for (const id of initialOrder) {
        const el = modelCardRefs.current.get(id)
        if (!el) continue
        const r = el.getBoundingClientRect()
        slots.push({
          id,
          top: r.top - listRect.top + initialScrollTop,
          height: r.height
        })
      }
      if (slots.length !== initialOrder.length) {
        finish(false, true)
        return
      }

      const gapPx =
        slots.length >= 2 ? Math.max(0, slots[1].top - (slots[0].top + slots[0].height)) : 4
      const draggedRect = draggedEl.getBoundingClientRect()

      isDragging = true
      suppressClickRef.current = true
      setPressingModelId(null)

      activeSession = {
        profileId,
        fromIndex,
        targetIndex: fromIndex,
        slots,
        gapPx,
        overlayLeft: draggedRect.left,
        overlayWidth: draggedRect.width,
        originViewportTop: draggedRect.top,
        initialScrollTop,
        deltaY: 0,
        lifted: false,
        settling: false,
        settleDeltaY: 0
      }
      setDragSession(activeSession)

      liftRaf = window.requestAnimationFrame(() => {
        liftRaf = null
        if (!activeSession || activeSession.settling) return
        activeSession = { ...activeSession, lifted: true }
        setDragSession(activeSession)
      })
      autoScrollRaf = window.requestAnimationFrame(runAutoScroll)
    }, 180)

    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', onPointerUp)
    window.addEventListener('pointercancel', onPointerCancel)
    window.addEventListener('keydown', onKeyDown, true)
    dragCleanupRef.current = () => finish(false, true)
  }

  const handleNewProfile = () => {
    setSelectedId(null)
    setForm(resolveFormForSelection(modelDrafts, null, modelProfiles, buildDefaultNewForm()))
    setTestResult(null)
    setRemoteModels([])
    setRemoteModelsOpen(false)
    setRemoteModelFilter('')
  }

  const handleApplyPreset = (preset: (typeof PROVIDER_PRESETS)[number]) => {
    updateCurrentForm((prev) => ({
      ...prev,
      name: preset.name,
      baseUrl: preset.baseUrl,
      modelId: preset.modelId,
      supportsVision: preset.supportsVision,
      isDefaultVision: preset.supportsVision ? prev.isDefaultVision : false
    }))
    setTestResult(null)
  }

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!form.name.trim() || !form.baseUrl.trim() || !form.modelId.trim()) return
    const itemsToSave = collectDirtyDraftsToSave(
      modelDrafts,
      currentDraftKey,
      form,
      modelProfiles
    )
    if (itemsToSave.length === 0) return

    setSaving(true)
    try {
      const batchSilent = itemsToSave.length > 1
      let lastSavedForActive: ModelProfile | null = null
      const savedKeys = new Set<string>()
      for (const item of itemsToSave) {
        const saved = await saveModelProfile(item.payload, batchSilent)
        savedKeys.add(item.key)
        if (item.key === currentDraftKey) {
          lastSavedForActive = saved
        }
      }
      if (batchSilent) {
        showToast(`已保存 ${itemsToSave.length} 个模型配置`, 'success')
      }
      setModelDrafts((prev) => {
        const next = { ...prev }
        for (const k of savedKeys) delete next[k]
        return next
      })
      if (lastSavedForActive) {
        setSelectedId(lastSavedForActive.id)
        setForm(profileToModelForm(lastSavedForActive))
      }
    } finally {
      setSaving(false)
    }
  }

  const handleFetchRemoteModels = async () => {
    if (!form.baseUrl.trim()) return
    setFetchingModels(true)
    setTestResult(null)
    try {
      const res = await window.api.models.fetchRemote({
        baseUrl: form.baseUrl,
        apiKey: form.apiKey
      })
      if (res.ok && res.models.length > 0) {
        setRemoteModels(res.models)
        setRemoteModelFilter('')
        setRemoteModelsOpen(true)
      } else {
        setRemoteModels([])
        setRemoteModelsOpen(false)
        setTestResult({ ok: res.ok, message: res.message })
      }
    } finally {
      setFetchingModels(false)
    }
  }

  const handleTestModel = async () => {
    if (!form.baseUrl.trim() || !form.modelId.trim()) return
    setTesting(true)
    setTestResult(null)
    try {
      const res = await window.api.models.test({
        baseUrl: form.baseUrl,
        apiKey: form.apiKey,
        modelId: form.modelId
      })
      if (res.ok && res.visionOnly) {
        updateCurrentForm((prev) => ({
          ...prev,
          supportsVision: true
        }))
      }
      setTestResult({ ok: res.ok, message: res.message })
    } finally {
      setTesting(false)
    }
  }

  const handleSavePersona = async (e: React.FormEvent) => {
    e.preventDefault()
    setSavingPersona(true)
    try {
      if (personaScope === 'paper' && activePaper) {
        await updatePaperPersona(activePaper.id, personaDraft)
      } else {
        await saveAppSettings({ readerPersona: personaDraft })
      }
    } finally {
      setSavingPersona(false)
    }
  }

  const handleSaveGeneral = async (e: React.FormEvent) => {
    e.preventDefault()
    setSavingGeneral(true)
    try {
      await saveAppSettings({
        defaultSettingsTab: defaultTabDraft,
        pythonPath: pythonPathDraft,
        openAlexApiKey: openAlexApiKeyDraft
      })
    } finally {
      setSavingGeneral(false)
    }
  }

  const handleRefreshExtensions = async () => {
    setRefreshingExts(true)
    try {
      await refreshExtensions()
    } finally {
      setRefreshingExts(false)
    }
  }

  const handleSwitchTab = (tab: SettingsTabId) => {
    setRecordingAction(null)
    setActiveTab(tab)
    if (tab === 'plugins') {
      void refreshExtensions()
    }
  }

  const handleCheckPython = async () => {
    setCheckingPy(true)
    setPyStatus(null)
    try {
      const res = await window.api.python.check(pythonPathDraft)
      setPyStatus(res)
    } finally {
      setCheckingPy(false)
    }
  }

  const handleCheckBabeldoc = async () => {
    setCheckingBabeldoc(true)
    setBabeldocCheck(null)
    try {
      const res = await window.api.babeldoc.checkRuntime(babeldocConfig.executablePath)
      setBabeldocCheck(res)
    } catch (err) {
      setBabeldocCheck({
        available: false,
        error: err instanceof Error ? err.message : '检测失败'
      })
    } finally {
      setCheckingBabeldoc(false)
    }
  }

  const handleReadBabeldocLocalDefaults = async () => {
    setReadingBabeldocLocal(true)
    try {
      const local = await window.api.babeldoc.readLocalDefaults()
      if (!local) {
        showToast('未检测到本机 BabelDOC 配置文件', 'info')
        return
      }
      setBabeldocConfig((prev) => ({
        ...prev,
        ...local,
        baseUrl: local.baseUrl || prev.baseUrl,
        model: local.model || prev.model,
        apiKey: local.apiKey || prev.apiKey
      }))
      showToast('已读取本机 BabelDOC 配置，请点击「保存配置」生效', 'success')
    } catch (err) {
      showToast(err instanceof Error ? err.message : '读取本机配置失败', 'error')
    } finally {
      setReadingBabeldocLocal(false)
    }
  }

  const handleSaveBabeldocConfig = async () => {
    setSavingBabeldoc(true)
    try {
      const saved = await window.api.babeldoc.saveConfig({
        ...babeldocConfig,
        qps: Math.max(1, Math.min(20, Number(babeldocConfig.qps) || 4))
      })
      setBabeldocConfig(saved)
      showToast('BabelDOC 插件配置已保存', 'success')
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存 BabelDOC 配置失败', 'error')
    } finally {
      setSavingBabeldoc(false)
    }
  }

  const handleUpdateDiscoveryTranslateConfig = async (
    patch: Partial<DiscoveryTranslateConfig>
  ) => {
    setSavingDiscoveryTranslate(true)
    try {
      const next = await window.api.discoveryTranslate.saveConfig(patch)
      setDiscoveryTranslateConfig(next)
      showToast('探索翻译插件配置已更新', 'success')
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存插件配置失败', 'error')
    } finally {
      setSavingDiscoveryTranslate(false)
    }
  }

  const handleUpdateScholarInboxConfig = async (patch: Partial<ScholarInboxPluginConfig>) => {
    setSavingScholarInbox(true)
    try {
      const next = await window.api.scholarInbox.saveConfig(patch)
      setScholarInboxConfig(next)
      if (patch.alignedRankingMode) {
        setScholarInboxSession({
          alignedLoaded: false,
          alignedTimeWindow: patch.alignedRankingMode === 'semantic-equal' ? 'all' : '1y'
        })
      }
      showToast('Scholar Inbox 配置已更新', 'success')
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存 Scholar Inbox 配置失败', 'error')
    } finally {
      setSavingScholarInbox(false)
    }
  }

  const handleCheckScholarInboxStatus = async () => {
    setCheckingScholarInbox(true)
    try {
      const st = await window.api.scholarInbox.getStatus(true)
      setScholarInboxStatus(st)
      setScholarInboxSession({ status: st })
      showToast(
        st.connected
          ? `Scholar Inbox 会话有效（${st.accountLabel || '已连接'}）`
          : st.lastError || '尚未连接 Scholar Inbox',
        st.connected ? 'success' : 'info'
      )
    } catch (err) {
      showToast(err instanceof Error ? err.message : '检测会话失败', 'error')
    } finally {
      setCheckingScholarInbox(false)
    }
  }

  const handleOpenScholarLoginWindow = async () => {
    setLoggingInScholarWindow(true)
    try {
      const res = await window.api.scholarInbox.openLoginWindow()
      if (res.ok) {
        setScholarInboxStatus(res.status)
        setScholarInboxSession({
          status: res.status,
          digestLoaded: false,
          alignedLoaded: false,
          trendingLoaded: false,
          collectionsLoaded: false
        })
        showToast(res.message || 'Scholar Inbox 连接成功', 'success')
      } else if (!res.canceled) {
        showToast(res.message || '登录未完成', 'error')
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '打开登录窗口失败', 'error')
    } finally {
      setLoggingInScholarWindow(false)
    }
  }

  const handleBindScholarMagicLink = async () => {
    if (!scholarMagicLink.trim() || bindingScholarMagic) return
    setBindingScholarMagic(true)
    try {
      const res = await window.api.scholarInbox.loginWithMagicLink(scholarMagicLink.trim())
      setScholarInboxStatus(res.status)
      setScholarMagicLink('')
      setShowScholarMagicInput(false)
      setScholarInboxSession({
        status: res.status,
        digestLoaded: false,
        alignedLoaded: false,
        trendingLoaded: false,
        collectionsLoaded: false
      })
      showToast(res.message || 'Scholar Inbox 绑定成功', 'success')
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Magic Link 登录失败', 'error')
    } finally {
      setBindingScholarMagic(false)
    }
  }

  const handleLogoutScholarInbox = async () => {
    const st = await window.api.scholarInbox.logout()
    setScholarInboxStatus(st)
    setScholarInboxSession({
      status: st,
      digestLoaded: false,
      digestItems: [],
      alignedLoaded: false,
      alignedItems: [],
      trendingLoaded: false,
      trendingItems: [],
      collectionsLoaded: false,
      collections: [],
      collectionItems: [],
      searchItems: []
    })
    showToast('已退出 Scholar Inbox 登录', 'info')
  }

  const handleRestoreScholarDismissed = async (key: string) => {
    const fb = await window.api.scholarInbox.restoreDismissed(key)
    setScholarInboxFeedback(fb)
    setScholarInboxSession({
      digestLoaded: false,
      alignedLoaded: false,
      trendingLoaded: false
    })
    showToast('已恢复该篇论文并撤销其负反馈词', 'success')
  }

  const handleClearScholarFeedback = async () => {
    const fb = await window.api.scholarInbox.clearFeedback(null)
    setScholarInboxFeedback(fb)
    setShowScholarDismissedList(false)
    setScholarInboxSession({
      digestLoaded: false,
      alignedLoaded: false,
      trendingLoaded: false
    })
    showToast('已清空全部本地负反馈与屏蔽记录', 'success')
  }

  const handleScanStorage = async (silent = false) => {
    setScanningStorage(true)
    try {
      const report = await window.api.storage.scan()
      setStorageReport(report)
      const defaults = new Set<StorageCleanupCategoryId>()
      for (const cat of report.categories) {
        if (cat.defaultSelected && !cat.lockedReason && (cat.totalBytes > 0 || cat.itemCount > 0)) {
          defaults.add(cat.id)
        }
      }
      setSelectedCleanupIds(defaults)
      if (!silent && report.totalReclaimableBytes === 0) {
        showToast('扫描完成，当前暂无需要清理的缓存或冗余文件', 'info')
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '扫描缓存与冗余文件失败', 'error')
    } finally {
      setScanningStorage(false)
    }
  }

  const handleToggleCleanupCategory = (id: StorageCleanupCategoryId) => {
    setSelectedCleanupIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const handleToggleExpandCleanup = (id: StorageCleanupCategoryId) => {
    setExpandedCleanupIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const selectedCleanupCategories = storageReport
    ? storageReport.categories.filter(
        (cat) =>
          selectedCleanupIds.has(cat.id) &&
          !cat.lockedReason &&
          (cat.totalBytes > 0 || cat.itemCount > 0)
      )
    : []

  const selectedCleanupBytes = selectedCleanupCategories.reduce(
    (sum, cat) => sum + cat.totalBytes,
    0
  )

  const handleConfirmExecuteCleanup = async () => {
    if (selectedCleanupCategories.length === 0) return
    setCleaningStorage(true)
    try {
      const result = await window.api.storage.cleanup({
        categoryIds: selectedCleanupCategories.map((c) => c.id)
      })
      setCleanupConfirmOpen(false)
      setCleanupConfirmShowDetails(false)

      const parts: string[] = [`已安全释放 ${formatStorageBytes(result.freedBytes)}`]
      if (result.trashedCount > 0) {
        parts.push(`${result.trashedCount} 项已移入系统回收站`)
      }
      if (result.skippedLocked.length > 0) {
        parts.push(`已跳过锁定项 ${result.skippedLocked.length} 类`)
      }
      if (result.errors.length > 0) {
        showToast(`${parts.join('，')}（${result.errors.length} 项被占用已保留）`, 'info')
      } else {
        showToast(parts.join('，'), 'success')
      }

      await handleScanStorage(true)
    } catch (err) {
      showToast(err instanceof Error ? err.message : '执行存储清理失败', 'error')
    } finally {
      setCleaningStorage(false)
    }
  }

  const scopeBadgeLabel = personaScope === 'paper' ? '当前文献' : '全局'

  const activePaneTitle =
    SETTINGS_TAB_OPTIONS.find((opt) => opt.id === activeTab)?.label ?? '设置'

  const sidebarItems: Array<{
    id: SettingsTabId
    label: string
    tileBg: string
    icon: React.ReactNode
  }> = [
    {
      id: 'general',
      label: '通用',
      tileBg: '#8E8E93',
      icon: <Settings2 className="h-3.5 w-3.5" />
    },
    {
      id: 'models',
      label: 'AI 模型配置',
      tileBg: '#007AFF',
      icon: <Cpu className="h-3.5 w-3.5" />
    },
    {
      id: 'persona',
      label: '偏好提示词',
      tileBg: '#AF52DE',
      icon: <SlidersHorizontal className="h-3.5 w-3.5" />
    },
    {
      id: 'shortcuts',
      label: '快捷键',
      tileBg: '#FF9500',
      icon: <Keyboard className="h-3.5 w-3.5" />
    },
    {
      id: 'plugins',
      label: '插件',
      tileBg: '#34C759',
      icon: <Puzzle className="h-3.5 w-3.5" />
    }
  ]

  return (
    <div
      onClick={closeSettingsModal}
      className="apple-backdrop fixed inset-0 z-50 flex items-center justify-center p-4 pt-12"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`设置 · ${activePaneTitle}`}
        onClick={(e) => e.stopPropagation()}
        className="apple-sheet flex h-[640px] max-h-[calc(100vh-5rem)] w-full max-w-[940px] overflow-hidden rounded-[22px] text-apple-primary"
      >
        {/* Left: Authentic macOS System Settings Sidebar (Opaque in Modal Sheet to Prevent Bleed-Through) */}
        <aside className="flex w-[208px] shrink-0 flex-col border-r border-apple-separator bg-apple-sidebar-opaque p-3">
          <div className="px-2.5 pb-3 pt-1.5 text-[13px] font-semibold tracking-[-0.01em] text-apple-label-secondary">
            {activePaper ? '设置' : '全局设置'}
          </div>
          <nav className="space-y-1">
            {sidebarItems.map((item) => {
              const isActive = activeTab === item.id
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => handleSwitchTab(item.id)}
                  className={`flex h-9 w-full items-center gap-2.5 rounded-xl px-2.5 text-[13px] transition ${
                    isActive
                      ? 'bg-[#007AFF] font-medium text-white shadow-sm'
                      : 'text-apple-primary hover:bg-apple-hover'
                  }`}
                >
                  <span
                    style={{ backgroundColor: item.tileBg }}
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[7px] text-white shadow-sm"
                  >
                    {item.icon}
                  </span>
                  <span className="truncate">{item.label}</span>
                </button>
              )
            })}
          </nav>
          <div
            title="虔诚膜拜诡计之神熊二大人，熊二大人千古！"
            className="mt-auto truncate border-t border-apple-separator px-2.5 pt-2.5 text-[11px] text-apple-label-tertiary"
          >
            诡计之神熊二大人教你读论文
          </div>
        </aside>

        {/* Right: macOS Inset Grouped Settings Canvas */}
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-apple-window">
          {/* Pane Header */}
          <div className="flex h-14 shrink-0 items-center justify-between px-6">
            <h2 className="text-[17px] font-semibold tracking-[-0.02em] text-apple-primary">
              {activePaneTitle}
            </h2>
            <button
              type="button"
              onClick={closeSettingsModal}
              aria-label="关闭设置"
              className="apple-btn-ghost flex h-7 w-7 items-center justify-center rounded-full"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {/* Pane: AI Model Profiles */}
          {activeTab === 'models' && (
            <div className="flex min-h-0 flex-1 gap-4 overflow-hidden px-6 pb-5">
              {/* Saved Model List Card */}
              <div className="apple-grouped-card flex w-56 shrink-0 flex-col overflow-hidden p-2.5">
                <button
                  type="button"
                  onClick={handleNewProfile}
                  className="apple-btn-secondary mb-2.5 flex h-8 items-center justify-center gap-1.5 rounded-full px-3 text-[12px] font-medium"
                >
                  <Plus className="h-3.5 w-3.5 text-apple-label-secondary" />
                  新建模型配置
                </button>

                <div
                  ref={modelListRef}
                  className={`relative flex-1 space-y-1 overflow-y-auto ${
                    dragSession ? 'select-none cursor-grabbing' : ''
                  }`}
                >
                  {modelProfiles.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-apple-separator-strong p-3 text-center text-[12px] text-apple-label-tertiary">
                      暂无已保存模型
                    </div>
                  ) : (
                    modelProfiles.map((p) => {
                      const isDraggedSlot = dragSession?.profileId === p.id
                      const isPressing = pressingModelId === p.id && !dragSession
                      const isSelected = selectedId === p.id
                      const draft = modelDrafts[p.id]
                      const isDirty = Boolean(draft && isModelDraftDirty(draft, p))
                      const display = draft ?? p
                      const offsetY = dragSession
                        ? isDraggedSlot
                          ? (dragDisplacements?.placeholderOffset ?? 0)
                          : (dragDisplacements?.siblingOffsets[p.id] ?? 0)
                        : 0
                      return (
                      <div
                        key={p.id}
                        ref={(el) => {
                          if (el) modelCardRefs.current.set(p.id, el)
                          else modelCardRefs.current.delete(p.id)
                        }}
                        onPointerDown={(e) => handleModelCardPointerDown(e, p.id)}
                        onClick={() => handleSelectProfile(p)}
                        title={
                          isDirty
                            ? '有未保存修改（退出设置将丢弃）'
                            : modelProfiles.length > 1
                              ? '长按拖动可调整排序'
                              : undefined
                        }
                        style={
                          dragSession
                            ? {
                                transform: `translate3d(0, ${offsetY}px, 0)`,
                                willChange: 'transform'
                              }
                            : undefined
                        }
                        className={`group rounded-xl p-2.5 motion-reduce:transition-none ${
                          dragSession
                            ? 'transition-transform duration-[220ms] ease-[cubic-bezier(0.22,1,0.36,1)]'
                            : 'transition-[background-color,transform,box-shadow] duration-150 ease-out'
                        } ${
                          isDraggedSlot
                            ? 'pointer-events-none border border-dashed border-apple-accent/35 bg-apple-fill-tertiary/55'
                            : isSelected
                              ? `apple-source-row-active cursor-pointer ${isPressing ? 'scale-[0.985]' : ''}`
                              : `apple-source-row cursor-pointer ${isPressing ? 'scale-[0.985]' : ''}`
                        }`}
                      >
                        <div className={isDraggedSlot ? 'invisible' : ''}>
                          <div className="flex items-start justify-between gap-1">
                            <div className="flex min-w-0 items-center gap-1.5">
                              {isDirty && (
                                <span
                                  className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#FF9500]"
                                  title="未保存修改"
                                />
                              )}
                              <div className="truncate text-[13px] font-medium text-apple-primary">
                                {display.name || p.name}
                              </div>
                            </div>
                            <div className="flex shrink-0 items-center gap-0.5">
                              {modelProfiles.length > 1 && !dragSession && (
                                <span
                                  aria-hidden="true"
                                  className="flex h-5 w-4 items-center justify-center text-apple-label-tertiary/75 opacity-0 transition-opacity duration-150 group-hover:opacity-100"
                                >
                                  <GripVertical className="h-3 w-3" />
                                </span>
                              )}
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  setPendingDeleteProfile(p)
                                }}
                                aria-label={`删除模型配置 ${p.name}`}
                                className="flex h-5 w-5 items-center justify-center rounded-full text-apple-label-tertiary opacity-0 transition hover:bg-apple-danger-soft hover:text-apple-danger group-hover:opacity-100"
                                title="删除配置"
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            </div>
                          </div>
                          <div className="mt-0.5 truncate font-mono text-[11px] font-normal text-apple-label-tertiary">
                            {display.modelId || p.modelId}
                          </div>
                          <div className="mt-1.5 flex flex-wrap gap-1 font-normal">
                            {display.isDefaultText && (
                              <span className="rounded-full bg-apple-fill-secondary px-2 py-0.5 text-[10px] font-medium text-apple-primary">
                                默认文本
                              </span>
                            )}
                            {display.isDefaultVision && (
                              <span className="rounded-full bg-apple-success-soft px-2 py-0.5 text-[10px] font-medium text-apple-success">
                                默认视觉
                              </span>
                            )}
                            {display.supportsVision && !display.isDefaultVision && (
                              <span className="rounded-full bg-apple-fill-tertiary px-2 py-0.5 text-[10px] text-apple-label-secondary">
                                视觉
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                    )})
                  )}
                </div>

                {/* Floating Lifted Model Card (60fps Cursor Tracking + Spring Lift & Drop Settle) */}
                {dragSession && (() => {
                  const draggedProfile = modelProfiles.find((m) => m.id === dragSession.profileId)
                  if (!draggedProfile) return null
                  const draft = modelDrafts[draggedProfile.id]
                  const isDirty = Boolean(draft && isModelDraftDirty(draft, draggedProfile))
                  const display = draft ?? draggedProfile
                  const translateY = dragSession.settling
                    ? dragSession.settleDeltaY
                    : dragSession.deltaY
                  return (
                    <div
                      aria-hidden="true"
                      style={{
                        left: `${dragSession.overlayLeft}px`,
                        top: `${dragSession.originViewportTop}px`,
                        width: `${dragSession.overlayWidth}px`,
                        transform: `translate3d(0, ${translateY}px, 0)`,
                        willChange: 'transform'
                      }}
                      className={`pointer-events-none fixed z-[70] motion-reduce:transition-none ${
                        dragSession.settling
                          ? 'transition-transform duration-[175ms] ease-[cubic-bezier(0.22,1,0.36,1)]'
                          : ''
                      }`}
                    >
                      <div
                        style={{
                          transform: dragSession.lifted ? 'scale(1.028)' : 'scale(1)',
                          boxShadow: dragSession.lifted
                            ? '0 16px 34px -8px rgba(0, 0, 0, 0.22), 0 4px 12px -2px rgba(0, 0, 0, 0.10), 0 0 0 1.5px var(--accent)'
                            : '0 2px 8px rgba(0, 0, 0, 0.08), 0 0 0 1px var(--separator-strong)'
                        }}
                        className="rounded-xl bg-apple-elevated p-2.5 transition-[transform,box-shadow] duration-[160ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none"
                      >
                        <div className="flex items-start justify-between gap-1">
                          <div className="flex min-w-0 items-center gap-1.5">
                            {isDirty && (
                              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#FF9500]" />
                            )}
                            <div className="truncate text-[13px] font-medium text-apple-primary">
                              {display.name || draggedProfile.name}
                            </div>
                          </div>
                          <span className="flex h-5 w-4 shrink-0 items-center justify-center text-apple-accent-text">
                            <GripVertical className="h-3 w-3" />
                          </span>
                        </div>
                        <div className="mt-0.5 truncate font-mono text-[11px] font-normal text-apple-label-tertiary">
                          {display.modelId || draggedProfile.modelId}
                        </div>
                        <div className="mt-1.5 flex flex-wrap gap-1 font-normal">
                          {display.isDefaultText && (
                            <span className="rounded-full bg-apple-fill-secondary px-2 py-0.5 text-[10px] font-medium text-apple-primary">
                              默认文本
                            </span>
                          )}
                          {display.isDefaultVision && (
                            <span className="rounded-full bg-apple-success-soft px-2 py-0.5 text-[10px] font-medium text-apple-success">
                              默认视觉
                            </span>
                          )}
                          {display.supportsVision && !display.isDefaultVision && (
                            <span className="rounded-full bg-apple-fill-tertiary px-2 py-0.5 text-[10px] text-apple-label-secondary">
                              视觉
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  )
                })()}
              </div>

              {/* Model Detail Grouped Form */}
              <form onSubmit={handleSaveProfile} className="flex min-w-0 flex-1 flex-col overflow-hidden">
                <div className="flex-1 space-y-4 overflow-y-auto pr-0.5">
                  <div className="apple-grouped-card p-4">
                    <div className="mb-2 text-[11px] font-semibold text-apple-label-tertiary">
                      快捷填充模板
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {PROVIDER_PRESETS.map((preset) => (
                        <button
                          key={preset.label}
                          type="button"
                          onClick={() => handleApplyPreset(preset)}
                          className="apple-btn-secondary h-7 rounded-full px-3 text-[12px] font-medium text-apple-label-secondary hover:text-apple-primary"
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="apple-grouped-card space-y-3.5 p-4">
                    <div className="grid grid-cols-2 gap-3.5">
                      <div>
                        <label className="mb-1.5 block text-[12px] font-medium text-apple-primary">
                          配置名称
                        </label>
                        <input
                          required
                          value={form.name}
                          onChange={(e) => updateCurrentForm((prev) => ({ ...prev, name: e.target.value }))}
                          placeholder="例如：DeepSeek 精读 / GPT-4o 视觉"
                          className="apple-input h-9 w-full rounded-xl px-3 text-[13px]"
                        />
                      </div>
                      <div className="relative">
                        <div className="mb-1.5 flex items-center justify-between gap-2">
                          <label className="block text-[12px] font-medium text-apple-primary">
                            Model ID
                          </label>
                          <button
                            type="button"
                            onClick={() => void handleFetchRemoteModels()}
                            disabled={fetchingModels || !form.baseUrl.trim()}
                            className="flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium text-apple-accent-text transition hover:bg-apple-hover disabled:opacity-40"
                            title="请求 GET {Base URL}/models 获取该接口可用模型列表"
                          >
                            {fetchingModels ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <RefreshCw className="h-3 w-3" />
                            )}
                            拉取列表
                          </button>
                        </div>
                        <input
                          required
                          value={form.modelId}
                          onChange={(e) => updateCurrentForm((prev) => ({ ...prev, modelId: e.target.value }))}
                          placeholder="gpt-4o / deepseek-chat / gemini-2.5-flash"
                          className="apple-input h-9 w-full rounded-xl px-3 font-mono text-[13px]"
                        />
                        {remoteModelsOpen && remoteModels.length > 0 && (
                          <div className="absolute left-0 right-0 top-full z-30 mt-1.5 flex max-h-56 flex-col overflow-hidden rounded-2xl border border-apple-separator-strong bg-apple-elevated shadow-apple-lg">
                            <div className="flex items-center gap-1.5 border-b border-apple-separator px-3 py-1.5">
                              <input
                                type="text"
                                value={remoteModelFilter}
                                onChange={(e) => setRemoteModelFilter(e.target.value)}
                                placeholder={`筛选 ${remoteModels.length} 个模型...`}
                                className="flex-1 bg-transparent text-[12px] text-apple-primary placeholder:text-apple-label-tertiary focus:outline-none"
                              />
                              <button
                                type="button"
                                onClick={() => setRemoteModelsOpen(false)}
                                aria-label="关闭模型列表"
                                className="apple-btn-ghost flex h-6 w-6 items-center justify-center rounded-full"
                              >
                                <X className="h-3.5 w-3.5" />
                              </button>
                            </div>
                            <div className="flex-1 overflow-y-auto p-1">
                              {remoteModels
                                .filter((id) =>
                                  !remoteModelFilter.trim()
                                    ? true
                                    : id.toLowerCase().includes(remoteModelFilter.trim().toLowerCase())
                                )
                                .map((id) => (
                                  <button
                                    key={id}
                                    type="button"
                                    onClick={() => {
                                      updateCurrentForm((prev) => ({
                                        ...prev,
                                        modelId: id,
                                        name: prev.name.trim() ? prev.name : id
                                      }))
                                      setRemoteModelsOpen(false)
                                      setTestResult(null)
                                    }}
                                    className={`flex w-full items-center justify-between rounded-xl px-2.5 py-1.5 text-left font-mono text-[12px] ${
                                      form.modelId === id
                                        ? 'apple-source-row-active'
                                        : 'apple-source-row'
                                    }`}
                                  >
                                    <span className="truncate">{id}</span>
                                  </button>
                                ))}
                            </div>
                          </div>
                        )}
                      </div>
                    </div>

                    <div>
                      <label className="mb-1.5 block text-[12px] font-medium text-apple-primary">
                        API Base URL
                      </label>
                      <input
                        required
                        value={form.baseUrl}
                        onChange={(e) => updateCurrentForm((prev) => ({ ...prev, baseUrl: e.target.value }))}
                        placeholder="https://api.openai.com/v1"
                        className="apple-input h-9 w-full rounded-xl px-3 font-mono text-[13px]"
                      />
                    </div>

                    <div>
                      <label className="mb-1.5 block text-[12px] font-medium text-apple-primary">
                        API Key
                      </label>
                      <input
                        type="password"
                        value={form.apiKey}
                        onChange={(e) => updateCurrentForm((prev) => ({ ...prev, apiKey: e.target.value }))}
                        placeholder="sk-..."
                        className="apple-input h-9 w-full rounded-xl px-3 font-mono text-[13px]"
                      />
                    </div>

                    <div className="space-y-2.5 border-t border-apple-separator pt-3">
                      <label className="flex cursor-pointer items-center gap-2.5 text-[13px] font-medium text-apple-primary">
                        <input
                          type="checkbox"
                          checked={form.supportsVision}
                          onChange={(e) =>
                            updateCurrentForm((prev) => ({
                              ...prev,
                              supportsVision: e.target.checked,
                              isDefaultVision: e.target.checked ? prev.isDefaultVision : false
                            }))
                          }
                          className="h-4 w-4 rounded accent-[var(--accent)]"
                        />
                        <Eye className="h-4 w-4 text-apple-label-secondary" />
                        <span>支持视觉 / 图片输入</span>
                      </label>

                      <div className="flex flex-wrap gap-5 pt-0.5">
                        <label className="flex cursor-pointer items-center gap-2 text-[12px] text-apple-label-secondary">
                          <input
                            type="checkbox"
                            checked={form.isDefaultText}
                            onChange={(e) =>
                              updateCurrentForm((prev) => ({
                                ...prev,
                                isDefaultText: e.target.checked
                              }))
                            }
                            className="h-4 w-4 rounded accent-[var(--accent)]"
                          />
                          设为默认文本模型
                        </label>
                        <label
                          className={`flex items-center gap-2 text-[12px] ${
                            form.supportsVision
                              ? 'cursor-pointer text-apple-label-secondary'
                              : 'text-apple-label-tertiary opacity-55'
                          }`}
                        >
                          <input
                            type="checkbox"
                            disabled={!form.supportsVision}
                            checked={form.isDefaultVision && form.supportsVision}
                            onChange={(e) =>
                              updateCurrentForm((prev) => ({
                                ...prev,
                                isDefaultVision: e.target.checked
                              }))
                            }
                            className="h-4 w-4 rounded accent-[var(--accent)]"
                          />
                          设为默认视觉模型
                        </label>
                      </div>
                    </div>

                    {testResult && (
                      <div
                        className={`flex items-start gap-2 rounded-xl border px-3.5 py-2.5 text-[12px] ${
                          testResult.ok
                            ? 'border-apple-success/30 bg-apple-success-soft text-apple-primary'
                            : 'border-apple-danger/30 bg-apple-danger-soft text-apple-primary'
                        }`}
                      >
                        {testResult.ok ? (
                          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-apple-success" />
                        ) : (
                          <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-apple-danger" />
                        )}
                        <span className="break-all leading-relaxed">{testResult.message}</span>
                      </div>
                    )}
                  </div>
                </div>

                <div className="mt-4 flex shrink-0 items-center justify-between pt-1">
                  <button
                    type="button"
                    onClick={handleTestModel}
                    disabled={testing || !form.baseUrl.trim() || !form.modelId.trim()}
                    className="apple-btn-secondary flex h-8 items-center gap-1.5 rounded-full px-3.5 text-[12px] font-medium disabled:opacity-45"
                  >
                    {testing ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-apple-label-secondary" />
                    ) : (
                      <Wifi className="h-3.5 w-3.5 text-apple-label-secondary" />
                    )}
                    测试连接
                  </button>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={closeSettingsModal}
                      className="apple-btn-secondary h-8 rounded-full px-4 text-[12px] font-medium"
                    >
                      关闭
                    </button>
                    <button
                      type="submit"
                      disabled={saving}
                      className="apple-btn-primary flex h-8 items-center gap-1.5 rounded-full px-5 text-[12px] font-medium disabled:opacity-45"
                    >
                      {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                      {selectedId
                        ? dirtyDraftCount > 1
                          ? `保存修改 (${dirtyDraftCount})`
                          : '保存修改'
                        : dirtyDraftCount > 1
                          ? `添加并保存 (${dirtyDraftCount})`
                          : '添加并保存'}
                    </button>
                  </div>
                </div>
              </form>
            </div>
          )}

          {/* Pane: 偏好提示词 (Single-Layer Scoped + Icon-Only Read-Only Upper Layer Viewer) */}
          {activeTab === 'persona' && (
            <form onSubmit={handleSavePersona} className="flex min-h-0 flex-1 flex-col overflow-hidden px-6 pb-5">
              <div className="apple-grouped-card flex min-h-0 flex-1 flex-col p-4">
                <div className="mb-3 flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <label className="text-[13px] font-semibold text-apple-primary">当前生效范围</label>
                    <span className="rounded-full bg-apple-fill-tertiary px-2.5 py-0.5 text-[11px] font-medium text-apple-label-secondary">
                      {scopeBadgeLabel}
                    </span>
                  </div>

                  <div className="flex items-center gap-1.5">
                    {personaScope !== 'global' && (
                      <button
                        type="button"
                        onClick={() => setShowUpperLayers((v) => !v)}
                        aria-label="查看上层偏好"
                        className={`flex h-7 w-7 items-center justify-center rounded-full transition ${
                          showUpperLayers
                            ? 'bg-apple-fill-tertiary text-apple-primary'
                            : 'apple-btn-ghost'
                        }`}
                      >
                        <Layers className="h-3.5 w-3.5" />
                      </button>
                    )}
                    {personaDraft && (
                      <button
                        type="button"
                        onClick={() => setPersonaDraft('')}
                        className="apple-btn-ghost h-7 rounded-full px-2.5 text-[12px] text-apple-label-tertiary hover:text-apple-danger"
                      >
                        清空
                      </button>
                    )}
                  </div>
                </div>

                {/* Inline Read-Only Upper Layer Card */}
                {showUpperLayers && personaScope !== 'global' && (
                  <div className="mb-3 space-y-2 rounded-xl border border-apple-separator bg-apple-window/65 p-3 text-[12px] text-apple-label-secondary">
                    {personaScope === 'paper' && paperProject && (
                      <div>
                        <div className="mb-0.5 text-[11px] font-semibold text-apple-label-tertiary">
                          项目 · {paperProject.name}
                        </div>
                        <div className="whitespace-pre-wrap leading-relaxed text-apple-primary">
                          {paperProject.readerPersona.trim() || '（空）'}
                        </div>
                      </div>
                    )}
                    <div>
                      <div className="mb-0.5 text-[11px] font-semibold text-apple-label-tertiary">全局</div>
                      <div className="whitespace-pre-wrap leading-relaxed text-apple-primary">
                        {appSettings.readerPersona.trim() || '（空）'}
                      </div>
                    </div>
                  </div>
                )}

                <div className="mb-3 flex flex-wrap gap-1.5">
                  {PERSONA_PRESETS.map((preset) => (
                    <button
                      key={preset.label}
                      type="button"
                      onClick={() => setPersonaDraft(preset.text)}
                      className="apple-btn-secondary h-7 rounded-full px-3 text-[12px] font-medium text-apple-label-secondary hover:text-apple-primary"
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>

                <textarea
                  rows={9}
                  value={personaDraft}
                  onChange={(e) => setPersonaDraft(e.target.value)}
                  className="apple-input flex-1 resize-none rounded-xl px-3.5 py-2.5 text-[13px] leading-relaxed"
                />
              </div>

              <div className="mt-4 flex shrink-0 items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setSettingsOpen(false)}
                  className="apple-btn-secondary h-8 rounded-full px-4 text-[12px] font-medium"
                >
                  关闭
                </button>
                <button
                  type="submit"
                  disabled={savingPersona}
                  className="apple-btn-primary flex h-8 items-center gap-1.5 rounded-full px-5 text-[12px] font-medium disabled:opacity-45"
                >
                  {savingPersona && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  保存
                </button>
              </div>
            </form>
          )}

          {/* Pane: 通用 (Strictly Global, Inset Grouped Cards) */}
          {activeTab === 'general' && (
            <form onSubmit={handleSaveGeneral} className="flex min-h-0 flex-1 flex-col overflow-hidden px-6 pb-5">
              <div className="flex-1 space-y-5 overflow-y-auto pr-0.5">
                {/* Section: 通用 */}
                <section>
                  <h3 className="mb-2 px-1 text-[12px] font-semibold text-apple-label-secondary">
                    通用
                  </h3>

                  <div className="apple-grouped-card divide-y divide-apple-separator px-4">
                    <div className="flex items-center justify-between gap-4 py-3">
                      <label
                        htmlFor="default-settings-tab-select"
                        className="text-[13px] font-medium text-apple-primary"
                      >
                        设置默认打开标签页
                      </label>
                      <select
                        id="default-settings-tab-select"
                        value={defaultTabDraft}
                        onChange={(e) => {
                          const nextTab = e.target.value as SettingsTabId
                          setDefaultTabDraft(nextTab)
                          void saveAppSettings({ defaultSettingsTab: nextTab }, true)
                        }}
                        className="apple-input h-8 w-44 rounded-xl px-2.5 text-[13px]"
                      >
                        {SETTINGS_TAB_OPTIONS.map((opt) => (
                          <option key={opt.id} value={opt.id}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="flex items-center justify-between gap-4 py-3">
                      <span className="text-[13px] font-medium text-apple-primary">
                        图像首次识别后，追问改用默认文本模型
                      </span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={Boolean(appSettings.visionHandoffToText)}
                        aria-label="图像首次识别后，追问改用默认文本模型"
                        onClick={() =>
                          void saveAppSettings(
                            { visionHandoffToText: !appSettings.visionHandoffToText },
                            true
                          )
                        }
                        className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border-0 p-0.5 transition-colors duration-200 ${
                          appSettings.visionHandoffToText ? 'bg-apple-switch' : 'bg-apple-switch-off'
                        }`}
                      >
                        <span
                          className={`pointer-events-none inline-block h-5 w-5 rounded-full border-0 bg-white shadow-sm transition-transform duration-200 ${
                            appSettings.visionHandoffToText ? 'translate-x-5' : 'translate-x-0'
                          }`}
                        />
                      </button>
                    </div>

                    <div className="py-3">
                      <div className="flex items-center justify-between gap-4">
                        <div className="min-w-0">
                          <div className="text-[13px] font-medium text-apple-primary">
                            自动生成推荐继续追问
                          </div>
                          <div className="mt-0.5 text-[11.5px] text-apple-label-tertiary">
                            每轮拆解与追问后自动生成紧扣选区的推荐追问；关闭后立即隐藏并停止后台生成（保留历史与轮数设置）
                          </div>
                        </div>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={Boolean(
                            appSettings.followUpSuggestionsEnabled ??
                              DEFAULT_FOLLOWUP_SUGGESTIONS_ENABLED
                          )}
                          aria-label="自动生成推荐继续追问"
                          onClick={() =>
                            void saveAppSettings(
                              {
                                followUpSuggestionsEnabled: !(
                                  appSettings.followUpSuggestionsEnabled ??
                                  DEFAULT_FOLLOWUP_SUGGESTIONS_ENABLED
                                )
                              },
                              true
                            )
                          }
                          className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border-0 p-0.5 transition-colors duration-200 ${
                            (appSettings.followUpSuggestionsEnabled ??
                              DEFAULT_FOLLOWUP_SUGGESTIONS_ENABLED)
                              ? 'bg-apple-switch'
                              : 'bg-apple-switch-off'
                          }`}
                        >
                          <span
                            className={`pointer-events-none inline-block h-5 w-5 rounded-full border-0 bg-white shadow-sm transition-transform duration-200 ${
                              (appSettings.followUpSuggestionsEnabled ??
                                DEFAULT_FOLLOWUP_SUGGESTIONS_ENABLED)
                                ? 'translate-x-5'
                                : 'translate-x-0'
                            }`}
                          />
                        </button>
                      </div>

                      {(appSettings.followUpSuggestionsEnabled ??
                        DEFAULT_FOLLOWUP_SUGGESTIONS_ENABLED) && (
                        <div className="mt-3 flex items-center justify-between gap-4 border-t border-apple-separator/70 pt-3">
                          <div className="min-w-0">
                            <div className="text-[12.5px] font-medium text-apple-label-secondary">
                              推荐继续追问保留轮数
                            </div>
                            <div className="mt-0.5 text-[11.5px] text-apple-label-tertiary">
                              每个对话仅保留最近 N 条 AI 回复的推荐追问（默认 {DEFAULT_FOLLOWUP_RETENTION_COUNT} 条，范围 {MIN_FOLLOWUP_RETENTION_COUNT}–{MAX_FOLLOWUP_RETENTION_COUNT} 条）
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <button
                              type="button"
                              aria-label="减少推荐追问保留轮数"
                              disabled={
                                normalizeFollowUpRetentionCount(
                                  appSettings.followUpRetentionCount
                                ) <= MIN_FOLLOWUP_RETENTION_COUNT
                              }
                              onClick={() => {
                                const cur = normalizeFollowUpRetentionCount(
                                  appSettings.followUpRetentionCount
                                )
                                void saveAppSettings(
                                  {
                                    followUpRetentionCount: Math.max(
                                      MIN_FOLLOWUP_RETENTION_COUNT,
                                      cur - 1
                                    )
                                  },
                                  true
                                )
                              }}
                              className="apple-btn-secondary flex h-7 w-7 items-center justify-center rounded-lg text-[14px] font-semibold disabled:opacity-40"
                            >
                              −
                            </button>
                            <span className="w-12 text-center font-mono text-[12.5px] font-semibold tabular-nums text-apple-primary">
                              {`${normalizeFollowUpRetentionCount(appSettings.followUpRetentionCount)} 条`}
                            </span>
                            <button
                              type="button"
                              aria-label="增加推荐追问保留轮数"
                              disabled={
                                normalizeFollowUpRetentionCount(
                                  appSettings.followUpRetentionCount
                                ) >= MAX_FOLLOWUP_RETENTION_COUNT
                              }
                              onClick={() => {
                                const cur = normalizeFollowUpRetentionCount(
                                  appSettings.followUpRetentionCount
                                )
                                void saveAppSettings(
                                  {
                                    followUpRetentionCount: Math.min(
                                      MAX_FOLLOWUP_RETENTION_COUNT,
                                      cur + 1
                                    )
                                  },
                                  true
                                )
                              }}
                              className="apple-btn-secondary flex h-7 w-7 items-center justify-center rounded-lg text-[14px] font-semibold disabled:opacity-40"
                            >
                              +
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                </section>

                {/* Section: 环境配置 */}
                <section>
                  <h3 className="mb-2 px-1 text-[12px] font-semibold text-apple-label-secondary">
                    环境配置
                  </h3>

                  <div className="apple-grouped-card space-y-2.5 p-4">
                    <label className="block text-[12px] font-medium text-apple-label-secondary">
                      Python (PyTorch) 路径
                    </label>

                    <div className="flex gap-2">
                      <input
                        value={pythonPathDraft}
                        onChange={(e) => setPythonPathDraft(e.target.value)}
                        placeholder="例如 C:\Users\你的用户名\anaconda3\envs\pytorch\python.exe"
                        className="apple-input h-9 flex-1 rounded-xl px-3 font-mono text-[12px]"
                      />
                      <button
                        type="button"
                        onClick={handleCheckPython}
                        disabled={checkingPy}
                        className="apple-btn-secondary flex h-9 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-[12px] font-medium disabled:opacity-45"
                      >
                        {checkingPy ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin text-apple-label-secondary" />
                        ) : (
                          <Terminal className="h-3.5 w-3.5 text-apple-success" />
                        )}
                        检测环境
                      </button>
                    </div>

                    {pyStatus && (
                      <div
                        className={`rounded-xl border px-3.5 py-2.5 text-[12px] ${
                          pyStatus.available
                            ? 'border-apple-success/30 bg-apple-success-soft text-apple-primary'
                            : 'border-apple-danger/30 bg-apple-danger-soft text-apple-primary'
                        }`}
                      >
                        {pyStatus.available ? (
                          <div className="flex flex-wrap items-center gap-2">
                            <CheckCircle2 className="h-4 w-4 text-apple-success" />
                            <span className="font-semibold">Python {pyStatus.version}</span>
                            {pyStatus.packages &&
                              Object.entries(pyStatus.packages).map(([pkg, ok]) => (
                                <span
                                  key={pkg}
                                  className={`rounded-full px-2 py-0.5 font-mono text-[11px] ${
                                    ok
                                      ? 'bg-apple-content text-apple-success'
                                      : 'bg-apple-fill-tertiary text-apple-label-tertiary'
                                  }`}
                                >
                                  {pkg} {ok ? '✓' : '×'}
                                </span>
                              ))}
                          </div>
                        ) : (
                          <div className="flex items-start gap-2">
                            <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-apple-danger" />
                            <span>{pyStatus.error}</span>
                          </div>
                        )}
                      </div>
                    )}

                    <div className="flex items-center justify-between gap-3 border-t border-apple-separator pt-3">
                      <div className="min-w-0">
                        <div className="text-[12.5px] font-medium text-apple-primary">
                          OpenAlex API Key（可选）
                        </div>
                        <p className="mt-0.5 text-[11.5px] leading-relaxed text-apple-label-secondary">
                          留空默认匿名检索；若共享网络触发 OpenAlex 429 额度耗尽，可在{' '}
                          <button
                            type="button"
                            onClick={() =>
                              void window.api.papers.openExternal('https://openalex.org/settings/api')
                            }
                            className="text-apple-accent-text hover:underline"
                          >
                            openalex.org
                          </button>{' '}
                          免费领取个人 Key 填入此处（本地 DPAPI 加密存储）。
                        </p>
                      </div>
                      <div className="relative flex w-56 shrink-0 items-center">
                        <input
                          type={showOpenAlexKey ? 'text' : 'password'}
                          value={openAlexApiKeyDraft}
                          onChange={(e) => setOpenAlexApiKeyDraft(e.target.value)}
                          placeholder="留空默认匿名"
                          className="apple-input h-8 w-full rounded-xl pl-2.5 pr-8 font-mono text-[12px]"
                        />
                        <button
                          type="button"
                          onClick={() => setShowOpenAlexKey((v) => !v)}
                          aria-label={showOpenAlexKey ? '隐藏 OpenAlex API Key' : '显示 OpenAlex API Key'}
                          className="absolute right-2 text-apple-label-tertiary hover:text-apple-primary"
                        >
                          {showOpenAlexKey ? (
                            <EyeOff className="h-3.5 w-3.5" />
                          ) : (
                            <Eye className="h-3.5 w-3.5" />
                          )}
                        </button>
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-3 border-t border-apple-separator pt-3">
                      <div className="min-w-0">
                        <div className="text-[12.5px] font-medium text-apple-primary">
                          生成 PyTorch 代码后自动编译验算与修复
                        </div>
                        <p className="mt-0.5 text-[11.5px] leading-relaxed text-apple-label-secondary">
                          AI 输出可运行 PyTorch 例程后，自动在隔离沙箱完成语法编译与运行检验；若报 Traceback 自动静默修复（最多 3 轮）并就地更新为通过版本。
                        </p>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={appSettings.autoVerifyPythonCode}
                        onClick={() =>
                          void saveAppSettings(
                            { autoVerifyPythonCode: !appSettings.autoVerifyPythonCode },
                            true
                          )
                        }
                        className={`relative inline-flex h-[22px] w-[38px] shrink-0 cursor-pointer items-center rounded-full transition-colors ${
                          appSettings.autoVerifyPythonCode
                            ? 'bg-apple-success-fill'
                            : 'bg-apple-fill-secondary'
                        }`}
                      >
                        <span
                          className={`inline-block h-[18px] w-[18px] transform rounded-full bg-white shadow-sm transition-transform ${
                            appSettings.autoVerifyPythonCode ? 'translate-x-[18px]' : 'translate-x-[2px]'
                          }`}
                        />
                      </button>
                    </div>
                  </div>
                </section>

                {/* Section: 存储与缓存安全清理 (底部按需手动扫描 + 二次明细确认) */}
                <section>
                  <h3 className="mb-2 px-1 text-[12px] font-semibold text-apple-label-secondary">
                    存储与缓存清理
                  </h3>

                  <div className="apple-grouped-card overflow-hidden">
                    <div className="flex items-center justify-between gap-3 px-4 py-3.5">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 text-[13px] font-medium text-apple-primary">
                          <HardDrive className="h-3.5 w-3.5 shrink-0 text-apple-label-secondary" />
                          <span>清理缓存与冗余文件</span>
                        </div>
                        <p className="mt-0.5 text-[11.5px] leading-relaxed text-apple-label-secondary">
                          按需扫描浏览器缓存、临时工作区、数据库碎片、孤立文件与旧备份；正常在库 PDF 与笔记受白名单保护，清理前需二次确认。
                        </p>
                      </div>
                      <button
                        type="button"
                        disabled={scanningStorage || cleaningStorage}
                        onClick={() => void handleScanStorage(false)}
                        className="apple-btn-secondary flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-[12px] font-medium disabled:opacity-45"
                      >
                        {scanningStorage ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin text-apple-label-secondary" />
                        ) : (
                          <RefreshCw className="h-3.5 w-3.5 text-apple-label-secondary" />
                        )}
                        {scanningStorage
                          ? '扫描中...'
                          : storageReport
                            ? '重新扫描'
                            : '扫描冗余与缓存'}
                      </button>
                    </div>

                    {storageReport && (
                      <div className="border-t border-apple-separator">
                        <div className="divide-y divide-apple-separator px-4">
                          {storageReport.categories.map((cat) => {
                            const hasReclaimable = cat.totalBytes > 0 || cat.itemCount > 0
                            const isDisabled = Boolean(cat.lockedReason) || !hasReclaimable
                            const isChecked = selectedCleanupIds.has(cat.id) && !isDisabled
                            const isExpanded = expandedCleanupIds.has(cat.id)

                            return (
                              <div key={cat.id} className="py-3">
                                <div className="flex items-start justify-between gap-3">
                                  <label
                                    className={`flex min-w-0 flex-1 items-start gap-2.5 ${
                                      isDisabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'
                                    }`}
                                  >
                                    <input
                                      type="checkbox"
                                      disabled={isDisabled}
                                      checked={isChecked}
                                      onChange={() => handleToggleCleanupCategory(cat.id)}
                                      className="mt-0.5 h-3.5 w-3.5 shrink-0 rounded accent-[var(--accent)]"
                                    />
                                    <div className="min-w-0 flex-1">
                                      <div className="flex flex-wrap items-center gap-1.5">
                                        <span className="text-[12.5px] font-medium text-apple-primary">
                                          {cat.title}
                                        </span>
                                        {cat.lockedReason ? (
                                          <span className="inline-flex items-center gap-1 rounded-full bg-apple-warning-soft px-2 py-0.5 text-[10px] font-medium text-apple-warning">
                                            <Lock className="h-2.5 w-2.5" />
                                            运行中已锁定
                                          </span>
                                        ) : cat.deletionMode === 'trash' ? (
                                          <span className="rounded-full bg-apple-fill-tertiary px-2 py-0.5 text-[10px] font-medium text-apple-label-secondary">
                                            移入回收站 · 需手动勾选
                                          </span>
                                        ) : cat.deletionMode === 'vacuum' ? (
                                          <span className="rounded-full bg-apple-success-soft px-2 py-0.5 text-[10px] font-medium text-apple-success">
                                            无损压缩
                                          </span>
                                        ) : cat.deletionMode === 'cache' ? (
                                          <span className="rounded-full bg-apple-fill-tertiary px-2 py-0.5 text-[10px] font-medium text-apple-label-secondary">
                                            轻量缓存 · 按需清空
                                          </span>
                                        ) : null}
                                      </div>
                                      <p className="mt-0.5 text-[11.5px] leading-relaxed text-apple-label-secondary">
                                        {cat.lockedReason ? cat.lockedReason : cat.description}
                                      </p>
                                    </div>
                                  </label>

                                  <div className="flex shrink-0 items-center gap-1.5">
                                    <div className="text-right">
                                      <div className="font-mono text-[12px] font-medium tabular-nums text-apple-primary">
                                        {formatStorageBytes(cat.totalBytes)}
                                      </div>
                                      {cat.itemCount > 0 && (
                                        <div className="text-[10.5px] text-apple-label-tertiary">
                                          {cat.itemCount} 项
                                        </div>
                                      )}
                                    </div>
                                    {cat.items.length > 0 && (
                                      <button
                                        type="button"
                                        onClick={() => handleToggleExpandCleanup(cat.id)}
                                        aria-label={isExpanded ? '收起明细' : '展开明细'}
                                        title={isExpanded ? '收起路径明细' : '查看路径明细'}
                                        className="apple-btn-ghost flex h-6 w-6 items-center justify-center rounded-full"
                                      >
                                        {isExpanded ? (
                                          <ChevronDown className="h-3.5 w-3.5" />
                                        ) : (
                                          <ChevronRight className="h-3.5 w-3.5" />
                                        )}
                                      </button>
                                    )}
                                  </div>
                                </div>

                                {isExpanded && cat.items.length > 0 && (
                                  <div className="mt-2 ml-6 max-h-36 space-y-1 overflow-y-auto rounded-xl border border-apple-separator bg-apple-window/85 px-3 py-2 font-mono text-[11px] text-apple-label-secondary">
                                    {cat.items.slice(0, 60).map((it) => (
                                      <div
                                        key={it.path}
                                        className="flex items-center justify-between gap-2"
                                      >
                                        <span className="truncate" title={it.relativePath}>
                                          {it.relativePath}
                                        </span>
                                        <span className="shrink-0 tabular-nums text-apple-label-tertiary">
                                          {formatStorageBytes(it.sizeBytes)}
                                        </span>
                                      </div>
                                    ))}
                                    {cat.items.length > 60 && (
                                      <div className="pt-0.5 text-[10.5px] text-apple-label-tertiary">
                                        ... 其余 {cat.items.length - 60} 项已省略显示
                                      </div>
                                    )}
                                  </div>
                                )}
                              </div>
                            )
                          })}
                        </div>

                        <div className="flex items-center justify-between gap-3 border-t border-apple-separator bg-apple-window/65 px-4 py-2.5">
                          <div className="flex items-center gap-1.5 text-[12px] text-apple-label-secondary">
                            <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-apple-success" />
                            {selectedCleanupCategories.length > 0 ? (
                              <span>
                                已选 {selectedCleanupCategories.length} 类，预计释放{' '}
                                <span className="font-mono font-semibold tabular-nums text-apple-primary">
                                  {formatStorageBytes(selectedCleanupBytes)}
                                </span>
                              </span>
                            ) : (
                              <span>请勾选需要清理的分类（共可回收 {formatStorageBytes(storageReport.totalReclaimableBytes)}）</span>
                            )}
                          </div>
                          <button
                            type="button"
                            disabled={selectedCleanupCategories.length === 0 || cleaningStorage}
                            onClick={() => {
                              setCleanupConfirmShowDetails(false)
                              setCleanupConfirmOpen(true)
                            }}
                            className="apple-btn-primary flex h-7 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-[12px] font-medium disabled:opacity-45"
                          >
                            <Trash2 className="h-3 w-3" />
                            清理所选项
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                </section>

                {/* Section: 外观与彩蛋（默认关闭且无法打开） */}
                <section>
                  <div className="apple-grouped-card px-4">
                    <div className="flex items-center justify-between gap-4 py-3">
                      <div className="min-w-0">
                        <div className="text-[13px] font-medium text-apple-primary">
                          让烦人的熊二大人彻底消失
                        </div>
                        <div className="mt-0.5 text-[11.5px] text-apple-label-tertiary">
                          隐藏客户端中所有关于熊二大人的文案与署名
                        </div>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={false}
                        aria-label="让烦人的熊二大人彻底消失"
                        onClick={handleAttemptHideXionger}
                        className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border-0 p-0.5 transition-colors duration-200 ${
                          hideXiongerBounce ? 'bg-apple-switch' : 'bg-apple-switch-off'
                        }`}
                      >
                        <span
                          className={`pointer-events-none inline-block h-5 w-5 rounded-full border-0 bg-white shadow-sm transition-transform duration-200 ${
                            hideXiongerBounce ? 'translate-x-5' : 'translate-x-0'
                          }`}
                        />
                      </button>
                    </div>
                  </div>
                </section>
              </div>

              <div className="mt-4 flex shrink-0 items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setSettingsOpen(false)}
                  className="apple-btn-secondary h-8 rounded-full px-4 text-[12px] font-medium"
                >
                  关闭
                </button>
                <button
                  type="submit"
                  disabled={savingGeneral}
                  className="apple-btn-primary flex h-8 items-center gap-1.5 rounded-full px-5 text-[12px] font-medium disabled:opacity-45"
                >
                  {savingGeneral && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  保存
                </button>
              </div>
            </form>
          )}

          {/* Pane: 快捷键自定义 */}
          {activeTab === 'shortcuts' && (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-6 pb-5">
              <div className="mb-3 flex items-center justify-end">
                <button
                  type="button"
                  onClick={() => {
                    setRecordingAction(null)
                    void resetShortcuts()
                  }}
                  className="apple-btn-secondary flex h-7 items-center gap-1.5 rounded-full px-3 text-[12px] font-medium"
                >
                  <RotateCcw className="h-3 w-3" />
                  一键恢复默认
                </button>
              </div>

              <div className="flex-1 space-y-4 overflow-y-auto pr-0.5">
                {(['阅读与选区', '界面与全局', '追问交互'] as const).map((groupName) => {
                  const items = SHORTCUT_DEFINITIONS.filter((d) => d.group === groupName)
                  return (
                    <div key={groupName}>
                      <div className="mb-1.5 px-1 text-[12px] font-semibold text-apple-label-secondary">
                        {groupName}
                      </div>
                      <div className="apple-grouped-card divide-y divide-apple-separator overflow-hidden">
                        {items.map((item) => {
                          const currentCombo = appSettings.shortcuts[item.action] ?? item.defaultCombo
                          const isCustomized =
                            currentCombo.toLowerCase() !== item.defaultCombo.toLowerCase()
                          const isRecording = recordingAction === item.action

                          return (
                            <div
                              key={item.action}
                              className="flex items-center justify-between px-4 py-2.5 text-[13px]"
                            >
                              <span className="font-medium text-apple-primary">{item.label}</span>

                              <div className="flex items-center gap-1.5">
                                {isCustomized && !isRecording && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      const defaultCombo = DEFAULT_SHORTCUTS[item.action]
                                      const conflict = findShortcutConflict(
                                        appSettings.shortcuts,
                                        item.action,
                                        defaultCombo
                                      )
                                      if (conflict) {
                                        showToast(
                                          `默认快捷键「${formatShortcutDisplay(defaultCombo)}」已被「${conflict.label}」占用`,
                                          'error'
                                        )
                                        return
                                      }
                                      void updateShortcut(item.action, defaultCombo)
                                    }}
                                    aria-label={`恢复 ${item.label} 默认快捷键`}
                                    title="恢复该项默认"
                                    className="apple-btn-ghost flex h-7 w-7 items-center justify-center rounded-full"
                                  >
                                    <RotateCcw className="h-3.5 w-3.5" />
                                  </button>
                                )}

                                <button
                                  type="button"
                                  onClick={() =>
                                    setRecordingAction(isRecording ? null : item.action)
                                  }
                                  className={`h-7 min-w-[108px] rounded-full border px-3 font-mono text-[11px] font-medium transition ${
                                    isRecording
                                      ? 'border-apple-accent bg-apple-accent-soft text-apple-accent-text ring-2 ring-apple-accent/25'
                                      : isCustomized
                                        ? 'border-apple-separator-strong bg-apple-fill-tertiary text-apple-primary'
                                        : 'border-apple-separator bg-apple-window text-apple-primary hover:border-apple-separator-strong'
                                  }`}
                                >
                                  {isRecording ? '按下新按键...' : formatShortcutDisplay(currentCombo)}
                                </button>
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  )
                })}
              </div>

              <div className="mt-4 flex shrink-0 items-center justify-end pt-1">
                <button
                  type="button"
                  onClick={() => setSettingsOpen(false)}
                  className="apple-btn-primary h-8 rounded-full px-5 text-[12px] font-medium"
                >
                  完成
                </button>
              </div>
            </div>
          )}

          {/* Pane: 插件 (Extensions from workspace/extensions) */}
          {activeTab === 'plugins' && (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-6 pb-5">
              <div className="mb-3 flex items-center justify-end gap-1.5">
                <button
                  type="button"
                  onClick={() => void window.api.extensions?.openDir?.()}
                  aria-label="打开 extensions 目录"
                  title="打开 extensions 目录"
                  className="apple-btn-secondary flex h-7 items-center gap-1.5 rounded-full px-3 text-[12px] font-medium"
                >
                  <FolderOpen className="h-3.5 w-3.5 text-apple-label-secondary" />
                  打开目录
                </button>
                <button
                  type="button"
                  onClick={() => void handleRefreshExtensions()}
                  disabled={refreshingExts}
                  aria-label="重新扫描插件"
                  title="重新扫描插件"
                  className="apple-btn-secondary flex h-7 w-7 items-center justify-center rounded-full disabled:opacity-45"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${refreshingExts ? 'animate-spin' : ''}`} />
                </button>
              </div>

              <div className="flex-1 overflow-y-auto pr-0.5">
                {typeof window.api.extensions?.list !== 'function' ? (
                  <div className="apple-grouped-card flex h-40 items-center justify-center px-6 text-center text-[13px] text-apple-warning">
                    主进程尚未加载最新插件接口，请关闭并重新运行 npm run dev 以读取 extensions/ 插件
                  </div>
                ) : extensions.length === 0 ? (
                  <div className="apple-grouped-card flex h-40 items-center justify-center text-[13px] text-apple-label-tertiary">
                    暂无已安装插件
                  </div>
                ) : (
                  <div className="apple-grouped-card divide-y divide-apple-separator px-4">
                    {extensions.map((ext) => (
                      <div key={ext.id} className="py-3.5">
                        <div className="flex items-center justify-between gap-4">
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="truncate text-[13px] font-medium text-apple-primary">
                                {ext.name}
                              </span>
                              {ext.version && (
                                <span className="font-mono text-[11px] tabular-nums text-apple-label-tertiary">
                                  v{ext.version}
                                </span>
                              )}
                            </div>
                            {ext.description && (
                              <div className="mt-0.5 text-[12px] leading-relaxed text-apple-label-secondary">
                                {ext.description}
                              </div>
                            )}
                          </div>

                          <button
                            type="button"
                            role="switch"
                            aria-checked={ext.enabled}
                            aria-label={`切换插件 ${ext.name}`}
                            onClick={() => void toggleExtension(ext.id, !ext.enabled)}
                            className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border-0 p-0.5 transition-colors duration-200 ${
                              ext.enabled ? 'bg-apple-switch' : 'bg-apple-switch-off'
                            }`}
                          >
                            <span
                              className={`pointer-events-none inline-block h-5 w-5 rounded-full border-0 bg-white shadow-sm transition-transform duration-200 ${
                                ext.enabled ? 'translate-x-5' : 'translate-x-0'
                              }`}
                            />
                          </button>
                        </div>

                        {/* Inline Config Panel: BabelDOC Translate Plugin */}
                        {ext.id === 'babeldoc-translate' && ext.enabled && (
                          <div className="mt-3.5 space-y-3 rounded-2xl border border-apple-separator bg-apple-window/85 p-3.5">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="text-[12px] font-semibold text-apple-primary">
                                BabelDOC 专用运行时与模型配置
                              </div>
                              <button
                                type="button"
                                disabled={readingBabeldocLocal}
                                onClick={() => void handleReadBabeldocLocalDefaults()}
                                className="apple-btn-secondary flex h-7 items-center gap-1.5 rounded-full px-2.5 text-[11.5px] font-medium disabled:opacity-50"
                              >
                                {readingBabeldocLocal ? (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                ) : (
                                  <Sparkles className="h-3 w-3 text-apple-label-secondary" />
                                )}
                                一键读取本机配置
                              </button>
                            </div>

                            <div className="grid grid-cols-1 gap-2.5">
                              <div>
                                <label className="mb-1 block text-[11.5px] font-medium text-apple-label-secondary">
                                  BabelDOC 路径（填写便携版 BabelDOC 目录或 BabelDOC.exe）
                                </label>
                                <div className="flex items-center gap-2">
                                  <input
                                    value={babeldocConfig.executablePath}
                                    onChange={(e) =>
                                      setBabeldocConfig((prev) => ({
                                        ...prev,
                                        executablePath: e.target.value
                                      }))
                                    }
                                    placeholder="例如 D:\Tools\BabelDOC（留空将自动探测同级目录）"
                                    className="apple-input h-8 min-w-0 flex-1 rounded-xl px-2.5 font-mono text-[12px]"
                                  />
                                  <button
                                    type="button"
                                    disabled={checkingBabeldoc}
                                    onClick={() => void handleCheckBabeldoc()}
                                    className="apple-btn-secondary flex h-8 shrink-0 items-center gap-1 rounded-xl px-3 text-[12px] font-medium disabled:opacity-50"
                                  >
                                    {checkingBabeldoc && (
                                      <Loader2 className="h-3 w-3 animate-spin" />
                                    )}
                                    检测环境
                                  </button>
                                </div>
                                {babeldocCheck && (
                                  <div
                                    className={`mt-1.5 flex items-center gap-1.5 text-[11.5px] ${
                                      babeldocCheck.available
                                        ? 'text-apple-success'
                                        : 'text-apple-danger'
                                    }`}
                                  >
                                    {babeldocCheck.available ? (
                                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                                    ) : (
                                      <XCircle className="h-3.5 w-3.5 shrink-0" />
                                    )}
                                    <span className="truncate">
                                      {babeldocCheck.available
                                        ? `已就绪 · BabelDOC ${babeldocCheck.version ?? ''} (${babeldocCheck.runtimeDir ?? ''})`
                                        : babeldocCheck.error || '未检测到可用运行时'}
                                    </span>
                                  </div>
                                )}
                              </div>

                              <div className="grid grid-cols-2 gap-2.5">
                                <div>
                                  <label className="mb-1 block text-[11.5px] font-medium text-apple-label-secondary">
                                    专用 API Base URL
                                  </label>
                                  <input
                                    value={babeldocConfig.baseUrl}
                                    onChange={(e) =>
                                      setBabeldocConfig((prev) => ({
                                        ...prev,
                                        baseUrl: e.target.value
                                      }))
                                    }
                                    placeholder="https://api.openai.com/v1"
                                    className="apple-input h-8 w-full rounded-xl px-2.5 font-mono text-[12px]"
                                  />
                                </div>
                                <div>
                                  <label className="mb-1 block text-[11.5px] font-medium text-apple-label-secondary">
                                    专用 API Key（本地加密存储）
                                  </label>
                                  <div className="relative flex items-center">
                                    <input
                                      type={showBabeldocKey ? 'text' : 'password'}
                                      value={babeldocConfig.apiKey}
                                      onChange={(e) =>
                                        setBabeldocConfig((prev) => ({
                                          ...prev,
                                          apiKey: e.target.value
                                        }))
                                      }
                                      placeholder="sk-..."
                                      className="apple-input h-8 w-full rounded-xl pl-2.5 pr-8 font-mono text-[12px]"
                                    />
                                    <button
                                      type="button"
                                      onClick={() => setShowBabeldocKey((v) => !v)}
                                      aria-label={showBabeldocKey ? '隐藏 API Key' : '显示 API Key'}
                                      className="absolute right-2 text-apple-label-tertiary hover:text-apple-primary"
                                    >
                                      {showBabeldocKey ? (
                                        <EyeOff className="h-3.5 w-3.5" />
                                      ) : (
                                        <Eye className="h-3.5 w-3.5" />
                                      )}
                                    </button>
                                  </div>
                                </div>
                              </div>

                              <div className="grid grid-cols-3 gap-2.5">
                                <div className="col-span-2">
                                  <label className="mb-1 block text-[11.5px] font-medium text-apple-label-secondary">
                                    专用翻译模型
                                  </label>
                                  <input
                                    value={babeldocConfig.model}
                                    onChange={(e) =>
                                      setBabeldocConfig((prev) => ({
                                        ...prev,
                                        model: e.target.value
                                      }))
                                    }
                                    placeholder="例如 gpt-4o-mini / deepseek-chat"
                                    className="apple-input h-8 w-full rounded-xl px-2.5 font-mono text-[12px]"
                                  />
                                </div>
                                <div>
                                  <label className="mb-1 block text-[11.5px] font-medium text-apple-label-secondary">
                                    并发 QPS
                                  </label>
                                  <input
                                    type="number"
                                    min={1}
                                    max={20}
                                    value={babeldocConfig.qps}
                                    onChange={(e) =>
                                      setBabeldocConfig((prev) => ({
                                        ...prev,
                                        qps: Math.max(
                                          1,
                                          Math.min(20, Number.parseInt(e.target.value, 10) || 1)
                                        )
                                      }))
                                    }
                                    className="apple-input h-8 w-full rounded-xl px-2.5 font-mono text-[12px]"
                                  />
                                </div>
                              </div>

                              <div>
                                <label className="mb-1 block text-[11.5px] font-medium text-apple-label-secondary">
                                  自定义系统提示词（可选）
                                </label>
                                <textarea
                                  rows={2}
                                  value={babeldocConfig.customSystemPrompt}
                                  onChange={(e) =>
                                    setBabeldocConfig((prev) => ({
                                      ...prev,
                                      customSystemPrompt: e.target.value
                                    }))
                                  }
                                  placeholder="例如：保持计算机与机器学习术语专业规范，公式与代码符号原样保留..."
                                  className="apple-input w-full resize-none rounded-xl px-2.5 py-1.5 text-[12px]"
                                />
                              </div>

                              <div className="flex items-center justify-between gap-2 pt-0.5">
                                <span className="text-[11px] text-apple-label-tertiary">
                                  仅作用于未入库英文文献，默认纯中文版入库（不保留英文版、不改原目录文件）。
                                </span>
                                <button
                                  type="button"
                                  disabled={savingBabeldoc}
                                  onClick={() => void handleSaveBabeldocConfig()}
                                  className="apple-btn-primary flex h-7 shrink-0 items-center gap-1 rounded-full px-3.5 text-[12px] font-medium disabled:opacity-50"
                                >
                                  {savingBabeldoc && (
                                    <Loader2 className="h-3 w-3 animate-spin" />
                                  )}
                                  保存配置
                                </button>
                              </div>
                            </div>
                          </div>
                        )}

                        {/* Inline Config Panel: Discovery Title & Abstract Translate Plugin */}
                        {ext.id === 'discovery-translate' && ext.enabled && (
                          <div className="mt-3.5 space-y-2.5 rounded-2xl border border-apple-separator bg-apple-window/85 p-3.5">
                            <div className="flex items-center justify-between gap-3">
                              <div className="min-w-0">
                                <div className="text-[12.5px] font-medium text-apple-primary">
                                  检索完成后自动翻译本页
                                </div>
                                <div className="text-[11.5px] text-apple-label-secondary">
                                  关闭时仅在手动点击「翻译本页」或单条翻译按钮时调用模型
                                </div>
                              </div>
                              <button
                                type="button"
                                role="switch"
                                disabled={savingDiscoveryTranslate}
                                aria-checked={discoveryTranslateConfig.autoTranslate}
                                aria-label="检索完成后自动翻译本页"
                                onClick={() =>
                                  void handleUpdateDiscoveryTranslateConfig({
                                    autoTranslate: !discoveryTranslateConfig.autoTranslate
                                  })
                                }
                                className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border-0 p-0.5 transition-colors duration-200 disabled:opacity-50 ${
                                  discoveryTranslateConfig.autoTranslate
                                    ? 'bg-apple-switch'
                                    : 'bg-apple-switch-off'
                                }`}
                              >
                                <span
                                  className={`pointer-events-none inline-block h-4 w-4 rounded-full border-0 bg-white shadow-sm transition-transform duration-200 ${
                                    discoveryTranslateConfig.autoTranslate
                                      ? 'translate-x-4'
                                      : 'translate-x-0'
                                  }`}
                                />
                              </button>
                            </div>

                            <div className="flex items-center justify-between gap-3 border-t border-apple-separator pt-2.5">
                              <label
                                htmlFor="discovery-translate-model-select"
                                className="text-[12.5px] font-medium text-apple-primary"
                              >
                                翻译使用模型
                              </label>
                              <select
                                id="discovery-translate-model-select"
                                disabled={savingDiscoveryTranslate}
                                value={discoveryTranslateConfig.modelProfileId ?? ''}
                                onChange={(e) =>
                                  void handleUpdateDiscoveryTranslateConfig({
                                    modelProfileId: e.target.value || null
                                  })
                                }
                                className="apple-input h-8 max-w-[240px] rounded-xl px-2.5 text-[12px]"
                              >
                                <option value="">跟随默认文本模型</option>
                                {modelProfiles.map((p) => (
                                  <option key={p.id} value={p.id}>
                                    {p.name} ({p.modelId})
                                  </option>
                                ))}
                              </select>
                            </div>
                          </div>
                        )}

                        {/* Inline Config Panel: Scholar Inbox Plugin */}
                        {ext.id === 'scholar-inbox' && ext.enabled && (
                          <div className="mt-3.5 space-y-3 rounded-2xl border border-apple-separator bg-apple-window/85 p-3.5">
                            {/* Account connection status & login actions */}
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex min-w-0 items-center gap-1.5 text-[12px]">
                                {scholarInboxStatus?.connected ? (
                                  <>
                                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-apple-success" />
                                    <span className="truncate font-medium text-apple-primary">
                                      已连接 · {scholarInboxStatus.accountLabel || 'Scholar Inbox'}
                                    </span>
                                  </>
                                ) : (
                                  <>
                                    <XCircle className="h-3.5 w-3.5 shrink-0 text-apple-label-tertiary" />
                                    <span className="text-apple-label-secondary">
                                      {scholarInboxStatus?.lastError || '尚未连接 Scholar Inbox 账号'}
                                    </span>
                                  </>
                                )}
                              </div>

                              <div className="flex flex-wrap items-center gap-1.5">
                                {scholarInboxStatus?.connected ? (
                                  <>
                                    <button
                                      type="button"
                                      disabled={checkingScholarInbox}
                                      onClick={() => void handleCheckScholarInboxStatus()}
                                      className="apple-btn-secondary flex h-7 items-center gap-1 rounded-full px-2.5 text-[11.5px] font-medium disabled:opacity-50"
                                    >
                                      {checkingScholarInbox && (
                                        <Loader2 className="h-3 w-3 animate-spin" />
                                      )}
                                      检测会话
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => void handleLogoutScholarInbox()}
                                      className="apple-btn-ghost h-7 rounded-full px-2.5 text-[11.5px] text-apple-danger"
                                    >
                                      退出登录
                                    </button>
                                  </>
                                ) : (
                                  <>
                                    <button
                                      type="button"
                                      disabled={loggingInScholarWindow}
                                      onClick={() => void handleOpenScholarLoginWindow()}
                                      className="apple-btn-primary flex h-7 items-center gap-1 rounded-full px-3 text-[11.5px] font-medium disabled:opacity-50"
                                    >
                                      {loggingInScholarWindow && (
                                        <Loader2 className="h-3 w-3 animate-spin" />
                                      )}
                                      打开官方登录窗口
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setShowScholarMagicInput((v) => !v)}
                                      className="apple-btn-secondary h-7 rounded-full px-2.5 text-[11.5px] font-medium"
                                    >
                                      {showScholarMagicInput ? '收起 Magic Link' : '粘贴 Magic Link'}
                                    </button>
                                  </>
                                )}
                              </div>
                            </div>

                            {!scholarInboxStatus?.connected && showScholarMagicInput && (
                              <div className="flex items-center gap-2">
                                <input
                                  type="password"
                                  value={scholarMagicLink}
                                  onChange={(e) => setScholarMagicLink(e.target.value)}
                                  placeholder="粘贴含 sha_key= 的 Scholar Inbox 登录链接..."
                                  className="apple-input h-8 min-w-0 flex-1 rounded-xl px-2.5 font-mono text-[12px]"
                                />
                                <button
                                  type="button"
                                  disabled={!scholarMagicLink.trim() || bindingScholarMagic}
                                  onClick={() => void handleBindScholarMagicLink()}
                                  className="apple-btn-primary flex h-8 shrink-0 items-center gap-1 rounded-xl px-3 text-[12px] font-medium disabled:opacity-45"
                                >
                                  {bindingScholarMagic && (
                                    <Loader2 className="h-3 w-3 animate-spin" />
                                  )}
                                  绑定
                                </button>
                              </div>
                            )}

                            {/* Auto-bookmark on import */}
                            <div className="flex items-center justify-between gap-3 border-t border-apple-separator pt-2.5">
                              <div className="min-w-0">
                                <div className="text-[12.5px] font-medium text-apple-primary">
                                  导入时自动添加云端书签
                                </div>
                                <div className="text-[11.5px] text-apple-label-secondary">
                                  将你的导入行为反馈给 Scholar Inbox，帮助持续优化次日云端推荐模型
                                </div>
                              </div>
                              <button
                                type="button"
                                role="switch"
                                disabled={savingScholarInbox}
                                aria-checked={scholarInboxConfig.autoBookmarkOnImport}
                                aria-label="导入时自动添加云端书签"
                                onClick={() =>
                                  void handleUpdateScholarInboxConfig({
                                    autoBookmarkOnImport: !scholarInboxConfig.autoBookmarkOnImport
                                  })
                                }
                                className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border-0 p-0.5 transition-colors duration-200 disabled:opacity-50 ${
                                  scholarInboxConfig.autoBookmarkOnImport
                                    ? 'bg-apple-switch'
                                    : 'bg-apple-switch-off'
                                }`}
                              >
                                <span
                                  className={`pointer-events-none inline-block h-4 w-4 rounded-full border-0 bg-white shadow-sm transition-transform duration-200 ${
                                    scholarInboxConfig.autoBookmarkOnImport
                                      ? 'translate-x-4'
                                      : 'translate-x-0'
                                  }`}
                                />
                              </button>
                            </div>

                            {/* Aligned ranking freshness mode (Decision B7) */}
                            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-apple-separator pt-2.5">
                              <div className="min-w-0">
                                <div className="text-[12.5px] font-medium text-apple-primary">
                                  「贴合近读」时效排序策略
                                </div>
                                <div className="text-[11.5px] text-apple-label-secondary">
                                  新鲜度加权优先前沿新作（高匹配经典老论文受保护）；纯语义平等不区分年份
                                </div>
                              </div>
                              <div className="apple-segmented flex shrink-0 items-center text-[11px] font-medium">
                                <button
                                  type="button"
                                  disabled={savingScholarInbox}
                                  onClick={() =>
                                    void handleUpdateScholarInboxConfig({
                                      alignedRankingMode: 'freshness-boost'
                                    })
                                  }
                                  className={`h-6 rounded-full px-2.5 transition ${
                                    scholarInboxConfig.alignedRankingMode === 'freshness-boost'
                                      ? 'apple-segmented-active'
                                      : 'text-apple-label-secondary hover:text-apple-primary'
                                  }`}
                                >
                                  新鲜度加权
                                </button>
                                <button
                                  type="button"
                                  disabled={savingScholarInbox}
                                  onClick={() =>
                                    void handleUpdateScholarInboxConfig({
                                      alignedRankingMode: 'semantic-equal'
                                    })
                                  }
                                  className={`h-6 rounded-full px-2.5 transition ${
                                    scholarInboxConfig.alignedRankingMode === 'semantic-equal'
                                      ? 'apple-segmented-active'
                                      : 'text-apple-label-secondary hover:text-apple-primary'
                                  }`}
                                >
                                  纯语义平等
                                </button>
                              </div>
                            </div>

                            {/* Local negative feedback & dismissed papers management (Decision N5) */}
                            <div className="border-t border-apple-separator pt-2.5">
                              <div className="flex items-center justify-between gap-2">
                                <button
                                  type="button"
                                  onClick={() => setShowScholarDismissedList((v) => !v)}
                                  className="flex items-center gap-1 text-[12px] font-medium text-apple-primary hover:text-apple-accent-text"
                                >
                                  {showScholarDismissedList ? (
                                    <ChevronDown className="h-3.5 w-3.5" />
                                  ) : (
                                    <ChevronRight className="h-3.5 w-3.5" />
                                  )}
                                  <span>
                                    本地屏蔽与负反馈（已隐藏{' '}
                                    {scholarInboxFeedback?.dismissedPapers.length ?? 0} 篇
                                    {(scholarInboxFeedback?.activeNegativeTermCount ?? 0) > 0
                                      ? ` · ${scholarInboxFeedback?.activeNegativeTermCount} 个降权词`
                                      : ''}
                                    ）
                                  </span>
                                </button>

                                {((scholarInboxFeedback?.dismissedPapers.length ?? 0) > 0 ||
                                  (scholarInboxFeedback?.activeNegativeTermCount ?? 0) > 0) && (
                                  <button
                                    type="button"
                                    onClick={() => void handleClearScholarFeedback()}
                                    className="apple-btn-ghost h-6 rounded-full px-2.5 text-[11px] text-apple-danger"
                                  >
                                    一键重置
                                  </button>
                                )}
                              </div>

                              {showScholarDismissedList && (
                                <div className="mt-2 max-h-40 space-y-1 overflow-y-auto rounded-xl border border-apple-separator bg-apple-window px-2.5 py-2">
                                  {!scholarInboxFeedback ||
                                  scholarInboxFeedback.dismissedPapers.length === 0 ? (
                                    <div className="py-2 text-center text-[11.5px] text-apple-label-tertiary">
                                      暂无已屏蔽文献
                                    </div>
                                  ) : (
                                    scholarInboxFeedback.dismissedPapers.map((entry) => (
                                      <div
                                        key={entry.key}
                                        className="flex items-center justify-between gap-2 rounded-lg px-1.5 py-1 text-[11.5px] hover:bg-apple-hover"
                                      >
                                        <div className="min-w-0 flex-1">
                                          <div className="truncate text-apple-primary" title={entry.title}>
                                            {entry.title}
                                          </div>
                                          <div className="text-[10.5px] text-apple-label-tertiary">
                                            {entry.mode === 'hide-and-downrank'
                                              ? `降权同类（${entry.scopeLabel}）`
                                              : '仅隐藏单篇'}
                                          </div>
                                        </div>
                                        <button
                                          type="button"
                                          onClick={() => void handleRestoreScholarDismissed(entry.key)}
                                          className="apple-btn-secondary h-6 shrink-0 rounded-full px-2.5 text-[11px]"
                                        >
                                          恢复
                                        </button>
                                      </div>
                                    ))
                                  )}
                                </div>
                              )}
                            </div>

                            <div className="text-[11px] text-apple-label-tertiary">
                              会话 Cookie 仅经 Windows DPAPI 加密存于本地 data/paperlens.db；关闭插件后不发起任何联网请求。
                            </div>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="mt-4 flex shrink-0 items-center justify-end pt-1">
                <button
                  type="button"
                  onClick={() => setSettingsOpen(false)}
                  className="apple-btn-primary h-8 rounded-full px-5 text-[12px] font-medium"
                >
                  完成
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Secondary Confirmation Modal for Safe Storage & Cache Cleanup */}
      {cleanupConfirmOpen && storageReport && (
        <div
          onClick={() => {
            if (!cleaningStorage) setCleanupConfirmOpen(false)
          }}
          className="apple-backdrop fixed inset-0 z-[60] flex items-center justify-center p-4 pt-12"
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="确认清理缓存与冗余文件"
            onClick={(e) => e.stopPropagation()}
            className="apple-sheet flex max-h-[80vh] w-full max-w-[460px] flex-col overflow-hidden rounded-[22px] text-apple-primary"
          >
            <div className="flex items-center justify-between border-b border-apple-separator px-5 py-3.5">
              <div className="flex items-center gap-2">
                <ShieldCheck className="h-4 w-4 text-apple-success" />
                <h3 className="text-[15px] font-semibold tracking-[-0.015em]">
                  确认清理所选项目
                </h3>
              </div>
              <button
                type="button"
                disabled={cleaningStorage}
                onClick={() => setCleanupConfirmOpen(false)}
                aria-label="关闭确认弹窗"
                className="apple-btn-ghost flex h-7 w-7 items-center justify-center rounded-full"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-4">
              <p className="text-[12.5px] leading-relaxed text-apple-label-secondary">
                不会触碰任何在库 PDF、拆解对话或应用设置；标注「移入回收站」的项目可通过 Windows 回收站随时还原。
              </p>

              <div className="apple-grouped-card divide-y divide-apple-separator px-3.5">
                {selectedCleanupCategories.map((cat) => (
                  <div
                    key={cat.id}
                    className="flex items-center justify-between gap-3 py-2.5 text-[12.5px]"
                  >
                    <div className="min-w-0">
                      <div className="font-medium text-apple-primary">{cat.title}</div>
                      <div className="mt-0.5 text-[11px] text-apple-label-tertiary">
                        {cat.deletionMode === 'trash'
                          ? '移入系统回收站（可还原）'
                          : cat.deletionMode === 'vacuum'
                            ? '无损压缩数据库空闲页'
                            : cat.deletionMode === 'cache'
                              ? '清空轻量缓存（下次打开可重新获取）'
                              : '直接清空缓存（按需重建）'}
                        {cat.itemCount > 0 ? ` · ${cat.itemCount} 项` : ''}
                      </div>
                    </div>
                    <span className="shrink-0 font-mono text-[12px] font-semibold tabular-nums text-apple-primary">
                      {formatStorageBytes(cat.totalBytes)}
                    </span>
                  </div>
                ))}
              </div>

              {(() => {
                const allDetails = selectedCleanupCategories.flatMap((c) => c.items)
                if (allDetails.length === 0) return null
                return (
                  <div>
                    <button
                      type="button"
                      onClick={() => setCleanupConfirmShowDetails((v) => !v)}
                      className="flex items-center gap-1 text-[12px] font-medium text-apple-accent-text hover:underline"
                    >
                      {cleanupConfirmShowDetails ? (
                        <ChevronDown className="h-3.5 w-3.5" />
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5" />
                      )}
                      {cleanupConfirmShowDetails
                        ? '收起具体文件明细'
                        : `查看具体待清理明细（${allDetails.length} 项）`}
                    </button>
                    {cleanupConfirmShowDetails && (
                      <div className="mt-2 max-h-44 space-y-1 overflow-y-auto rounded-xl border border-apple-separator bg-apple-window/85 px-3 py-2 font-mono text-[11px] text-apple-label-secondary">
                        {allDetails.slice(0, 100).map((it) => (
                          <div
                            key={`${it.kind}:${it.path}`}
                            className="flex items-center justify-between gap-2"
                          >
                            <span className="truncate" title={it.relativePath}>
                              {it.relativePath}
                            </span>
                            <span className="shrink-0 tabular-nums text-apple-label-tertiary">
                              {formatStorageBytes(it.sizeBytes)}
                            </span>
                          </div>
                        ))}
                        {allDetails.length > 100 && (
                          <div className="pt-0.5 text-[10.5px] text-apple-label-tertiary">
                            ... 其余 {allDetails.length - 100} 项已省略显示
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )
              })()}
            </div>

            <div className="flex items-center justify-between gap-3 border-t border-apple-separator bg-apple-window/80 px-5 py-3">
              <div className="text-[12px] text-apple-label-secondary">
                预计释放{' '}
                <span className="font-mono font-semibold tabular-nums text-apple-primary">
                  {formatStorageBytes(selectedCleanupBytes)}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  autoFocus
                  disabled={cleaningStorage}
                  onClick={() => setCleanupConfirmOpen(false)}
                  className="apple-btn-secondary h-8 rounded-full px-4 text-[12px] font-medium"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={cleaningStorage}
                  onClick={() => void handleConfirmExecuteCleanup()}
                  className="apple-btn-primary flex h-8 items-center gap-1.5 rounded-full px-4 text-[12px] font-medium disabled:opacity-50"
                >
                  {cleaningStorage && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  {cleaningStorage ? '清理中...' : '确认清理'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <ConfirmModal
        open={Boolean(pendingDeleteProfile)}
        title="删除模型配置"
        description={
          pendingDeleteProfile
            ? `确定要删除模型配置「${pendingDeleteProfile.name}」（${pendingDeleteProfile.modelId}）吗？删除后无法恢复。`
            : ''
        }
        confirmLabel="确认删除"
        onCancel={() => setPendingDeleteProfile(null)}
        onConfirm={() => {
          if (!pendingDeleteProfile) return
          const targetId = pendingDeleteProfile.id
          setPendingDeleteProfile(null)
          void deleteModelProfile(targetId).then(() => {
            setModelDrafts((prev) => {
              const next = { ...prev }
              delete next[targetId]
              return next
            })
            if (selectedId === targetId) handleNewProfile()
          })
        }}
      />
    </div>
  )
}
