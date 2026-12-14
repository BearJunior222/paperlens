import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Compass,
  Download,
  FileText,
  FileUp,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Globe,
  Inbox,
  Languages,
  Layers,
  Loader2,
  PanelLeft,
  Pencil,
  Plus,
  Search,
  Settings,
  Trash2,
  X
} from 'lucide-react'
import type {
  FolderImportMode,
  ImportIdentifierResult,
  LibrarySearchMatch,
  LocalImportBatchResult,
  LocalPathsInspectResult,
  PaperRecord,
  ProjectFolderRecord,
  ProjectRecord
} from '@shared/types'
import {
  buildFolderBreadcrumb,
  buildFolderMap,
  collectDescendantFolderIds,
  computeLibraryPaperCounts,
  formatFolderPath,
  resolveHeaderPaperCount
} from '@shared/folder-tree'
import {
  clampBoxToRect,
  clampPointToRect,
  computeMarqueeSelectedIds,
  normalizeSelectionRect,
  resolveDraggedPaperIds,
  type NormalizedBoxRect
} from '@shared/marquee-selection'
import { isEditableEventTarget } from '@shared/shortcuts'
import { useAppStore } from '../../store/useAppStore'
import { ConfirmModal } from '../common/ConfirmModal'
import { PaperDigestModal } from '../reader/PaperDigestModal'
import { PaperDiscoveryModal } from './PaperDiscoveryModal'
import { ProjectSettingsModal } from './ProjectSettingsModal'

const MATCH_TYPE_LABEL: Record<LibrarySearchMatch['matchType'], string> = {
  title: '标题',
  author: '作者',
  abstract: '摘要',
  digest: '导读',
  fulltext: '正文',
  note: '笔记'
}

interface FolderModalState {
  mode: 'create' | 'rename'
  projectId: string
  parentId: string | null
  folder?: ProjectFolderRecord
}

export const LibraryView: React.FC = () => {
  const {
    projects,
    folders,
    activeProjectFilter,
    activeFolderId,
    setActiveProjectFilter,
    setActiveFolderId,
    saveProject,
    deleteProject,
    saveFolder,
    deleteFolder,
    assignPaperLocation,
    assignPapersLocation,
    papers,
    loadingPapers,
    modelProfiles,
    appSettings,
    openPaper,
    requestJumpToPage,
    deletePaper,
    deletePapers,
    refreshPapers,
    settingsOpen,
    setSettingsOpen,
    showToast
  } = useAppStore()

  const [projectSidebarOpen, setProjectSidebarOpen] = useState(true)
  const [discoveryOpen, setDiscoveryOpen] = useState(false)
  const [relatedModalPaperId, setRelatedModalPaperId] = useState<string | null>(null)
  const [identifierInput, setIdentifierInput] = useState('')
  const [importingId, setImportingId] = useState(false)
  const [importingLocal, setImportingLocal] = useState(false)
  const [importMenuOpen, setImportMenuOpen] = useState(false)
  const [confirmBabelDocLocalOpen, setConfirmBabelDocLocalOpen] = useState(false)
  const babeldocEnabled = Boolean(appSettings.enabledExtensions['babeldoc-translate'])
  const [pendingFolderImport, setPendingFolderImport] = useState<{
    paths: string[]
    pdfCount: number
    subfolderCount: number
    projectId: string | null
    folderId: string | null
  } | null>(null)
  const [dragFileActive, setDragFileActive] = useState(false)
  const [dragOverTargetKey, setDragOverTargetKey] = useState<string | null>(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [deepSearchMatches, setDeepSearchMatches] = useState<Map<string, LibrarySearchMatch> | null>(
    null
  )
  const [folderViewMode, setFolderViewMode] = useState<'directory' | 'all'>('directory')
  const [pendingDoi, setPendingDoi] = useState<ImportIdentifierResult['pendingMetadata'] | null>(
    null
  )

  // Sidebar tree expansion state
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(() => new Set())
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(() => new Set())

  // Batch marquee selection state (zero instructional hint copy)
  const [selectedPaperIds, setSelectedPaperIds] = useState<Set<string>>(() => new Set())
  const [marqueeRect, setMarqueeRect] = useState<NormalizedBoxRect | null>(null)
  const [longPressArmed, setLongPressArmed] = useState(false)
  const [batchMoveMenuOpen, setBatchMoveMenuOpen] = useState(false)
  const shelfScrollRef = useRef<HTMLDivElement | null>(null)
  const paperCardRefs = useRef<Map<string, HTMLDivElement>>(new Map())
  const longPressMarqueeArmedRef = useRef(false)
  const suppressCardClickRef = useRef(false)
  const marqueeCleanupRef = useRef<(() => void) | null>(null)

  // Project settings modal state
  const [projectModalOpen, setProjectModalOpen] = useState(false)
  const [editingProject, setEditingProject] = useState<ProjectRecord | null>(null)

  // Folder create/rename modal state
  const [folderModal, setFolderModal] = useState<FolderModalState | null>(null)
  const [folderNameInput, setFolderNameInput] = useState('')
  const [savingFolder, setSavingFolder] = useState(false)

  // Confirmation modal state
  const [pendingDelete, setPendingDelete] = useState<
    | { kind: 'paper'; id: string; title: string }
    | { kind: 'papers'; ids: string[]; titles: string[] }
    | { kind: 'project'; id: string; name: string }
    | { kind: 'folder'; id: string; name: string }
    | null
  >(null)
  const [deletingBatch, setDeletingBatch] = useState(false)

  const projectMap = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects])
  const folderMap = useMemo(() => buildFolderMap(folders), [folders])

  const activeProject: ProjectRecord | null =
    activeProjectFilter !== 'all' && activeProjectFilter !== 'unassigned'
      ? (projectMap.get(activeProjectFilter) ?? null)
      : null

  const activeFolder: ProjectFolderRecord | null = useMemo(() => {
    if (!activeProject || !activeFolderId) return null
    const f = folderMap.get(activeFolderId) ?? null
    return f && f.projectId === activeProject.id ? f : null
  }, [activeProject, activeFolderId, folderMap])

  const activeTargetProjectId: string | null = activeProject ? activeProject.id : null
  const activeTargetFolderId: string | null = activeFolder ? activeFolder.id : null

  const breadcrumbFolders = useMemo(
    () => (activeFolder ? buildFolderBreadcrumb(activeFolder.id, folderMap) : []),
    [activeFolder, folderMap]
  )

  const activeProjectFolders = useMemo(
    () => (activeProject ? folders.filter((f) => f.projectId === activeProject.id) : []),
    [activeProject, folders]
  )

  const activeProjectHasFolders = activeProjectFolders.length > 0

  const childFolders = useMemo(() => {
    if (!activeProject) return []
    const parentId = activeFolder ? activeFolder.id : null
    return activeProjectFolders
      .filter((f) => (f.parentId ?? null) === parentId)
      .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt)
  }, [activeProject, activeFolder, activeProjectFolders])

  // Auto-expand ancestor path in sidebar when selecting a nested folder
  useEffect(() => {
    if (!activeProject) return
    if (activeFolder) {
      setExpandedProjects((prev) => {
        if (prev.has(activeProject.id)) return prev
        const next = new Set(prev)
        next.add(activeProject.id)
        return next
      })
      const chain = buildFolderBreadcrumb(activeFolder.id, folderMap)
      if (chain.length > 1) {
        setExpandedFolders((prev) => {
          const next = new Set(prev)
          for (const anc of chain.slice(0, -1)) {
            next.add(anc.id)
          }
          return next
        })
      }
    }
  }, [activeProject, activeFolder, folderMap])

  // Close folder sheet on Escape
  useEffect(() => {
    if (!folderModal) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setFolderModal(null)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [folderModal])

  useEffect(() => {
    if (!importMenuOpen && !pendingFolderImport) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        if (pendingFolderImport) setPendingFolderImport(null)
        else setImportMenuOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [importMenuOpen, pendingFolderImport])

  // Clear batch selection when switching project/folder or pressing Escape
  useEffect(() => {
    setSelectedPaperIds(new Set())
    setBatchMoveMenuOpen(false)
  }, [activeProjectFilter, activeFolderId])

  useEffect(() => {
    setSelectedPaperIds((prev) => {
      if (prev.size === 0) return prev
      const valid = new Set(papers.map((p) => p.id))
      const next = new Set<string>()
      for (const id of prev) {
        if (valid.has(id)) next.add(id)
      }
      return next.size === prev.size ? prev : next
    })
  }, [papers])

  useEffect(() => {
    if (selectedPaperIds.size === 0) {
      setBatchMoveMenuOpen(false)
      return
    }
    const onKeyDown = (e: KeyboardEvent) => {
      const hasOpenModal = Boolean(
        settingsOpen ||
          pendingDelete ||
          pendingFolderImport ||
          confirmBabelDocLocalOpen ||
          folderModal ||
          projectModalOpen ||
          discoveryOpen ||
          relatedModalPaperId
      )
      if (hasOpenModal) return
      if (e.key === 'Escape') {
        e.preventDefault()
        setSelectedPaperIds(new Set())
        setBatchMoveMenuOpen(false)
        return
      }
      if (e.key === 'Delete' && !deletingBatch && !isEditableEventTarget(e.target)) {
        e.preventDefault()
        const selected = papers.filter((p) => selectedPaperIds.has(p.id))
        if (selected.length === 0) return
        setBatchMoveMenuOpen(false)
        setPendingDelete({
          kind: 'papers',
          ids: selected.map((p) => p.id),
          titles: selected.map((p) => p.title)
        })
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    selectedPaperIds,
    papers,
    deletingBatch,
    settingsOpen,
    pendingDelete,
    pendingFolderImport,
    confirmBabelDocLocalOpen,
    folderModal,
    projectModalOpen,
    discoveryOpen,
    relatedModalPaperId
  ])

  useEffect(() => {
    return () => {
      marqueeCleanupRef.current?.()
    }
  }, [])

  // Debounced Zero-Token local deep search across title, abstract, digest, full PDF text & notes
  useEffect(() => {
    const trimmed = searchQuery.trim()
    if (!trimmed) {
      setDeepSearchMatches(null)
      return
    }
    let cancelled = false
    const timer = window.setTimeout(async () => {
      try {
        if (typeof window.api.papers.searchLibrary === 'function') {
          const results = await window.api.papers.searchLibrary(trimmed)
          if (!cancelled) {
            setDeepSearchMatches(new Map(results.map((m) => [m.paperId, m])))
          }
        }
      } catch {
        if (!cancelled) {
          setDeepSearchMatches(null)
        }
      }
    }, 180)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [searchQuery, papers])

  // Precompute children lookup per project & folder
  const foldersByProject = useMemo(() => {
    const map = new Map<string, ProjectFolderRecord[]>()
    for (const f of folders) {
      const list = map.get(f.projectId) ?? []
      list.push(f)
      map.set(f.projectId, list)
    }
    for (const list of map.values()) {
      list.sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt)
    }
    return map
  }, [folders])

  // Compute counts: total, unassigned, per-project, and recursive per-folder
  const paperCounts = useMemo(
    () => computeLibraryPaperCounts(papers, projectMap, folders),
    [papers, projectMap, folders]
  )

  const filteredPapers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    const isSearching = q.length > 0
    const activeDescendantSet =
      activeProject && activeFolder && folderViewMode === 'all'
        ? collectDescendantFolderIds(activeFolder.id, activeProjectFolders)
        : null

    return papers.filter((p) => {
      if (activeProjectFilter === 'unassigned') {
        if (p.projectId && projectMap.has(p.projectId)) return false
      } else if (activeProjectFilter !== 'all') {
        if (p.projectId !== activeProjectFilter) return false

        // When not searching, enforce folder directory hierarchy (unless user toggled '含子文件夹')
        if (!isSearching) {
          const validPaperFolderId =
            p.folderId && folderMap.get(p.folderId)?.projectId === activeProjectFilter
              ? p.folderId
              : null

          if (folderViewMode === 'directory') {
            const targetFolderId = activeFolder ? activeFolder.id : null
            if (validPaperFolderId !== targetFolderId) return false
          } else if (activeDescendantSet) {
            if (!validPaperFolderId || !activeDescendantSet.has(validPaperFolderId)) return false
          }
        }
      }

      if (!q) return true
      if (deepSearchMatches) {
        return deepSearchMatches.has(p.id)
      }
      return (
        p.title.toLowerCase().includes(q) ||
        p.authors.some((a) => a.toLowerCase().includes(q)) ||
        (p.sourceId && p.sourceId.toLowerCase().includes(q))
      )
    })
  }, [
    papers,
    activeProjectFilter,
    activeProject,
    activeFolder,
    activeProjectFolders,
    folderViewMode,
    searchQuery,
    deepSearchMatches,
    projectMap,
    folderMap
  ])

  const headerPaperCount = useMemo(
    () =>
      resolveHeaderPaperCount({
        activeProjectFilter,
        activeProjectId: activeProject?.id ?? null,
        activeFolderId: activeFolder?.id ?? null,
        isSearching: searchQuery.trim().length > 0,
        filteredCount: filteredPapers.length,
        counts: paperCounts
      }),
    [
      activeProjectFilter,
      activeProject?.id,
      activeFolder?.id,
      searchQuery,
      filteredPapers.length,
      paperCounts
    ]
  )

  const relatedModalPaper: PaperRecord | null = useMemo(
    () => (relatedModalPaperId ? (papers.find((p) => p.id === relatedModalPaperId) ?? null) : null),
    [papers, relatedModalPaperId]
  )

  const openCreateProjectModal = () => {
    setEditingProject(null)
    setProjectModalOpen(true)
  }

  const openProjectSettingsModal = (project: ProjectRecord) => {
    setEditingProject(project)
    setProjectModalOpen(true)
  }

  const openCreateFolderModal = (projectId: string, parentId: string | null) => {
    setFolderModal({ mode: 'create', projectId, parentId })
    setFolderNameInput('')
  }

  const openRenameFolderModal = (folder: ProjectFolderRecord) => {
    setFolderModal({
      mode: 'rename',
      projectId: folder.projectId,
      parentId: folder.parentId,
      folder
    })
    setFolderNameInput(folder.name)
  }

  const handleSaveFolder = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!folderModal || !folderNameInput.trim()) return
    setSavingFolder(true)
    try {
      const saved = await saveFolder({
        id: folderModal.mode === 'rename' ? folderModal.folder?.id : undefined,
        projectId: folderModal.projectId,
        parentId: folderModal.parentId,
        name: folderNameInput.trim()
      })
      setExpandedProjects((prev) => {
        const next = new Set(prev)
        next.add(saved.projectId)
        return next
      })
      if (saved.parentId) {
        setExpandedFolders((prev) => {
          const next = new Set(prev)
          next.add(saved.parentId!)
          return next
        })
      }
      setFolderModal(null)
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存文件夹失败', 'error')
    } finally {
      setSavingFolder(false)
    }
  }

  const selectProjectRoot = (projectId: string) => {
    setActiveProjectFilter(projectId)
    setFolderViewMode('directory')
  }

  const selectFolderInProject = (folder: ProjectFolderRecord) => {
    if (activeProjectFilter !== folder.projectId) {
      setActiveProjectFilter(folder.projectId)
    }
    setActiveFolderId(folder.id)
    setFolderViewMode('directory')
  }

  const toggleProjectExpand = (projectId: string) => {
    setExpandedProjects((prev) => {
      const next = new Set(prev)
      if (next.has(projectId)) next.delete(projectId)
      else next.add(projectId)
      return next
    })
  }

  const toggleFolderExpand = (folderId: string) => {
    setExpandedFolders((prev) => {
      const next = new Set(prev)
      if (next.has(folderId)) next.delete(folderId)
      else next.add(folderId)
      return next
    })
  }

  const activeLocationLabel = useMemo(() => {
    if (!activeProject) return null
    if (!activeFolder) return activeProject.name
    return `${activeProject.name} / ${formatFolderPath(activeFolder.id, folderMap)}`
  }, [activeProject, activeFolder, folderMap])

  const applyBatchImportResult = async (res: LocalImportBatchResult) => {
    if (res.canceled) return
    const { imported, duplicates, scannedPdfCount, createdFoldersCount } = res

    if (imported.length > 0) {
      await refreshPapers()
      if (createdFoldersCount && createdFoldersCount > 0 && activeTargetProjectId) {
        setExpandedProjects((prev) => {
          const next = new Set(prev)
          next.add(activeTargetProjectId)
          return next
        })
      }
      const parts: string[] = [`已导入 ${imported.length} 篇文献`]
      if (createdFoldersCount && createdFoldersCount > 0) {
        parts.push(`新建 ${createdFoldersCount} 个子文件夹`)
      }
      if (duplicates.length > 0) {
        parts.push(`跳过 ${duplicates.length} 篇重复文献`)
      }
      if (duplicates.length > 0) {
        showToast(parts.join('，'), 'info')
      } else {
        showToast(
          activeLocationLabel && !(createdFoldersCount && createdFoldersCount > 0)
            ? `已导入 ${imported.length} 篇文献到「${activeLocationLabel}」`
            : parts.join('，'),
          'success'
        )
      }
      if (
        imported.length === 1 &&
        duplicates.length === 0 &&
        !(createdFoldersCount && createdFoldersCount > 0)
      ) {
        await openPaper(imported[0].id)
      }
    } else if (duplicates.length === 1) {
      showToast(
        `文献「${duplicates[0].existingTitle}」已在文献库中，不允许重复导入`,
        'error'
      )
    } else if (duplicates.length > 1) {
      showToast(`所选 ${duplicates.length} 篇文献均已在文献库中，不允许重复导入`, 'error')
    } else if (scannedPdfCount === 0) {
      showToast('所选内容中未找到可导入的 PDF 文件', 'info')
    }
  }

  const executeImportPaths = async (
    paths: string[],
    projectId: string | null,
    folderId: string | null,
    mode: FolderImportMode
  ) => {
    setImportingLocal(true)
    try {
      const res = await window.api.papers.importPaths(paths, projectId, folderId, mode)
      await applyBatchImportResult(res)
    } catch (err) {
      showToast(err instanceof Error ? err.message : '导入失败', 'error')
    } finally {
      setImportingLocal(false)
    }
  }

  const handleInspectedLocalPaths = async (inspected: LocalPathsInspectResult) => {
    if (inspected.canceled) return
    if (inspected.pdfCount === 0) {
      showToast('所选文件夹中未找到可导入的 PDF 文件', 'info')
      return
    }
    if (activeTargetProjectId && inspected.hasSubfolders) {
      setPendingFolderImport({
        paths: inspected.paths,
        pdfCount: inspected.pdfCount,
        subfolderCount: inspected.subfolderCount,
        projectId: activeTargetProjectId,
        folderId: activeTargetFolderId
      })
      return
    }
    await executeImportPaths(
      inspected.paths,
      activeTargetProjectId,
      activeTargetFolderId,
      'flatten'
    )
  }

  const handleOpenLocalDialog = async () => {
    setImportMenuOpen(false)
    setImportingLocal(true)
    try {
      const res = await window.api.papers.openLocalDialog(
        activeTargetProjectId,
        activeTargetFolderId
      )
      await applyBatchImportResult(res)
    } catch (err) {
      showToast(err instanceof Error ? err.message : '导入 PDF 失败', 'error')
    } finally {
      setImportingLocal(false)
    }
  }

  const handleOpenFolderDialog = async () => {
    setImportMenuOpen(false)
    setImportingLocal(true)
    try {
      const inspected = await window.api.papers.pickFolderDialog()
      setImportingLocal(false)
      await handleInspectedLocalPaths(inspected)
    } catch (err) {
      setImportingLocal(false)
      showToast(err instanceof Error ? err.message : '导入文件夹失败', 'error')
    }
  }

  const handleConfirmBabelDocLocalImport = async () => {
    setConfirmBabelDocLocalOpen(false)
    try {
      const res = await window.api.babeldoc.pickAndTranslateLocal(
        activeTargetProjectId,
        activeTargetFolderId
      )
      if (res.canceled) return
      if (res.queuedCount > 0) {
        const dupNote =
          res.skippedDuplicates.length > 0
            ? `（已跳过 ${res.skippedDuplicates.length} 篇重复文献）`
            : ''
        showToast(
          `已将 ${res.queuedCount} 篇英文文献加入 BabelDOC 后台翻译队列${dupNote}`,
          'info'
        )
      } else if (res.skippedDuplicates.length > 0) {
        showToast(
          `所选 ${res.skippedDuplicates.length} 篇文献已在文献库中，已跳过重复翻译`,
          'info'
        )
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '启动 BabelDOC 翻译失败', 'error')
    }
  }

  const handleImportIdentifier = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!identifierInput.trim()) return
    setImportingId(true)
    setPendingDoi(null)
    try {
      const res = await window.api.papers.importIdentifier(
        identifierInput.trim(),
        activeTargetProjectId,
        activeTargetFolderId
      )
      if (res.duplicate) {
        showToast(
          res.message ??
            `文献「${res.existingPaper?.title ?? ''}」已在文献库中，不允许重复导入`,
          'error'
        )
      } else if (res.paper) {
        setIdentifierInput('')
        await refreshPapers()
        showToast(`成功拉取「${res.paper.title.slice(0, 36)}」`, 'success')
        await openPaper(res.paper.id)
      } else if (res.requiresLocalPdf && res.pendingMetadata) {
        setPendingDoi(res.pendingMetadata)
        showToast(res.message ?? '已获取元数据，请关联本地 PDF', 'info')
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'arXiv / DOI 拉取失败', 'error')
    } finally {
      setImportingId(false)
    }
  }

  const handleAttachLocalForDoi = async () => {
    if (!pendingDoi) return
    try {
      const res = await window.api.papers.attachLocalForMeta({
        ...pendingDoi,
        projectId: activeTargetProjectId,
        folderId: activeTargetFolderId
      })
      if (!res) return
      if (res.duplicate) {
        setPendingDoi(null)
        showToast(
          res.message ??
            `文献「${res.existingPaper?.title ?? ''}」已在文献库中，不允许重复导入`,
          'error'
        )
        return
      }
      if (res.paper) {
        setPendingDoi(null)
        setIdentifierInput('')
        await refreshPapers()
        await openPaper(res.paper.id)
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '关联本地 PDF 失败', 'error')
    }
  }

  const handleDropPdfFiles = async (e: React.DragEvent) => {
    e.preventDefault()
    setDragFileActive(false)
    if (
      e.dataTransfer.types.includes('application/x-paperlens-paper') ||
      e.dataTransfer.types.includes('application/x-paperlens-papers')
    ) {
      return
    }

    const droppedFiles = Array.from(e.dataTransfer.files)
    if (droppedFiles.length === 0) return

    // Prefer native Electron file/folder paths via webUtils.getPathForFile (supports folders + PDFs)
    if (
      typeof window.api.papers.getPathForFile === 'function' &&
      typeof window.api.papers.inspectPaths === 'function'
    ) {
      const nativePaths = droppedFiles
        .map((file) => window.api.papers.getPathForFile(file))
        .filter((p) => p.length > 0)
      if (nativePaths.length > 0) {
        try {
          const inspected = await window.api.papers.inspectPaths(nativePaths)
          await handleInspectedLocalPaths(inspected)
        } catch (err) {
          showToast(err instanceof Error ? err.message : '拖拽导入失败', 'error')
        }
        return
      }
    }

    // Fallback when native path resolution is unavailable
    const files = droppedFiles.filter((f) => f.name.toLowerCase().endsWith('.pdf'))
    if (files.length === 0) {
      showToast('未检测到可导入的 PDF 文件', 'info')
      return
    }

    setImportingLocal(true)
    try {
      const imported: PaperRecord[] = []
      const duplicates: LocalImportBatchResult['duplicates'] = []
      for (const file of files) {
        const buffer = new Uint8Array(await file.arrayBuffer())
        const res = await window.api.papers.importBuffer(
          file.name,
          buffer,
          activeTargetProjectId,
          activeTargetFolderId
        )
        if (res.duplicate && res.existingPaper) {
          duplicates.push({
            fileName: file.name,
            existingTitle: res.existingPaper.title,
            existingPaperId: res.existingPaper.id
          })
        } else if (res.paper) {
          imported.push(res.paper)
        }
      }
      await applyBatchImportResult({
        imported,
        duplicates,
        scannedPdfCount: files.length
      })
    } catch (err) {
      showToast(err instanceof Error ? err.message : '拖拽导入失败', 'error')
    } finally {
      setImportingLocal(false)
    }
  }

  const handleDropPaperOnLocation = async (
    e: React.DragEvent,
    targetProjectId: string | null,
    targetFolderId: string | null = null
  ) => {
    e.preventDefault()
    e.stopPropagation()
    setDragOverTargetKey(null)

    const rawMulti = e.dataTransfer.getData('application/x-paperlens-papers')
    if (rawMulti) {
      try {
        const ids = JSON.parse(rawMulti) as unknown
        if (Array.isArray(ids) && ids.length > 0) {
          const validIds = ids.filter((id): id is string => typeof id === 'string' && id.length > 0)
          if (validIds.length > 0) {
            await assignPapersLocation(validIds, targetProjectId, targetFolderId)
            setSelectedPaperIds(new Set())
            setBatchMoveMenuOpen(false)
            return
          }
        }
      } catch {
        // Fall through to single paper ID
      }
    }

    const paperId = e.dataTransfer.getData('application/x-paperlens-paper')
    if (paperId) {
      await assignPaperLocation(paperId, targetProjectId, targetFolderId)
      setSelectedPaperIds((prev) => {
        if (!prev.has(paperId)) return prev
        const next = new Set(prev)
        next.delete(paperId)
        return next
      })
    }
  }

  const handleBatchMoveToLocation = async (
    targetProjectId: string | null,
    targetFolderId: string | null = null
  ) => {
    const ids = Array.from(selectedPaperIds)
    setBatchMoveMenuOpen(false)
    if (ids.length === 0) return
    await assignPapersLocation(ids, targetProjectId, targetFolderId)
    setSelectedPaperIds(new Set())
  }

  const handleDownloadSinglePdf = async (paperId: string) => {
    try {
      const res = await window.api.papers.downloadPdf(paperId)
      if (res.canceled) return
      if (res.filePath) {
        showToast(`已下载 PDF 至 ${res.filePath}`, 'success')
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '下载 PDF 失败', 'error')
    }
  }

  const handleRequestBatchDelete = () => {
    if (deletingBatch) return
    const selected = papers.filter((p) => selectedPaperIds.has(p.id))
    if (selected.length === 0) return
    setBatchMoveMenuOpen(false)
    setPendingDelete({
      kind: 'papers',
      ids: selected.map((p) => p.id),
      titles: selected.map((p) => p.title)
    })
  }

  const handleBatchDownloadPdf = async () => {
    const ids = Array.from(selectedPaperIds)
    if (ids.length === 0) return
    setBatchMoveMenuOpen(false)
    try {
      const res = await window.api.papers.batchDownloadPdf(ids)
      if (res.canceled) return
      const saved = res.savedCount ?? 0
      const missing = res.missingCount ?? 0
      if (saved > 0) {
        showToast(
          missing > 0
            ? `已下载 ${saved} 篇 PDF 至所选目录（${missing} 篇原文件缺失）`
            : `已下载 ${saved} 篇 PDF 至 ${res.dirPath ?? '所选目录'}`,
          missing > 0 ? 'info' : 'success'
        )
        setSelectedPaperIds(new Set())
      } else {
        showToast('所选文献均未找到可下载的本地 PDF 文件', 'error')
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '批量下载 PDF 失败', 'error')
    }
  }

  const startMarqueeSession = (params: {
    startX: number
    startY: number
    additive: boolean
    baseIds: Set<string>
    armedImmediately: boolean
  }) => {
    marqueeCleanupRef.current?.()
    window.getSelection()?.removeAllRanges()

    const { startX, startY, additive, baseIds } = params
    const initialShelfEl = shelfScrollRef.current
    const initialShelfRect = initialShelfEl?.getBoundingClientRect() ?? null
    const anchorContentX =
      initialShelfEl && initialShelfRect
        ? startX - initialShelfRect.left + initialShelfEl.scrollLeft
        : startX
    const anchorContentY =
      initialShelfEl && initialShelfRect
        ? startY - initialShelfRect.top + initialShelfEl.scrollTop
        : startY

    let active = params.armedImmediately
    let moved = false
    let latestX = startX
    let latestY = startY
    let autoScrollRaf: number | null = null

    const updateSelectionFromPointer = (clientX: number, clientY: number) => {
      const shelfEl = shelfScrollRef.current
      if (!shelfEl) return
      const sr = shelfEl.getBoundingClientRect()
      const bounds = { left: sr.left, top: sr.top, right: sr.right, bottom: sr.bottom }
      const clampedCurrent = clampPointToRect({ x: clientX, y: clientY }, bounds)
      const anchorViewport = {
        x: sr.left + anchorContentX - shelfEl.scrollLeft,
        y: sr.top + anchorContentY - shelfEl.scrollTop
      }
      const rawRect = normalizeSelectionRect(anchorViewport, clampedCurrent)
      const visualRect = clampBoxToRect(rawRect, bounds)
      setMarqueeRect(visualRect)

      const cardRects: Array<{ id: string; rect: { left: number; top: number; right: number; bottom: number } }> = []
      for (const [id, el] of paperCardRefs.current.entries()) {
        const r = el.getBoundingClientRect()
        cardRects.push({
          id,
          rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
        })
      }

      const hitIds = computeMarqueeSelectedIds(rawRect, cardRects, baseIds, additive)
      setSelectedPaperIds(new Set(hitIds))
    }

    const runAutoScroll = () => {
      if (!active) return
      const el = shelfScrollRef.current
      if (el) {
        const r = el.getBoundingClientRect()
        const edge = 36
        let step = 0
        if (latestY < r.top + edge && el.scrollTop > 0) {
          step = -Math.ceil(4 + ((r.top + edge - latestY) / edge) * 8)
        } else if (latestY > r.bottom - edge && el.scrollTop < el.scrollHeight - el.clientHeight) {
          step = Math.ceil(4 + ((latestY - (r.bottom - edge)) / edge) * 8)
        }
        if (step !== 0) {
          el.scrollTop += step
          updateSelectionFromPointer(latestX, latestY)
        }
      }
      autoScrollRaf = window.requestAnimationFrame(runAutoScroll)
    }

    const cleanup = (clearOnBlankClick = false) => {
      if (autoScrollRaf !== null) {
        window.cancelAnimationFrame(autoScrollRaf)
        autoScrollRaf = null
      }
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerCancel)
      marqueeCleanupRef.current = null
      longPressMarqueeArmedRef.current = false
      setLongPressArmed(false)
      setMarqueeRect(null)

      if (moved || params.armedImmediately) {
        suppressCardClickRef.current = true
        window.setTimeout(() => {
          suppressCardClickRef.current = false
        }, 0)
      } else if (clearOnBlankClick && !additive) {
        setSelectedPaperIds(new Set())
        setBatchMoveMenuOpen(false)
      }
    }

    const onPointerMove = (ev: PointerEvent) => {
      latestX = ev.clientX
      latestY = ev.clientY
      if (!active) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 4) return
        active = true
        autoScrollRaf = window.requestAnimationFrame(runAutoScroll)
      }
      moved = true
      ev.preventDefault()
      updateSelectionFromPointer(ev.clientX, ev.clientY)
    }

    const onPointerUp = () => cleanup(!params.armedImmediately)
    const onPointerCancel = () => cleanup(false)

    if (active) {
      autoScrollRaf = window.requestAnimationFrame(runAutoScroll)
    }

    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', onPointerUp)
    window.addEventListener('pointercancel', onPointerCancel)
    marqueeCleanupRef.current = () => cleanup(false)
  }

  const handleShelfPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    const target = e.target as HTMLElement | null
    if (
      target?.closest(
        '[data-paper-card], [data-folder-card], [data-batch-bar], button, input, select, a, textarea'
      )
    ) {
      return
    }
    e.preventDefault()
    window.getSelection()?.removeAllRanges()
    const additive = e.ctrlKey || e.metaKey || e.shiftKey
    startMarqueeSession({
      startX: e.clientX,
      startY: e.clientY,
      additive,
      baseIds: new Set(selectedPaperIds),
      armedImmediately: false
    })
  }

  const handlePaperCardPointerDown = (
    e: React.PointerEvent<HTMLDivElement>,
    paperId: string
  ) => {
    if (e.button !== 0) return
    const target = e.target as HTMLElement | null
    if (target?.closest('button, select, input, a')) return

    const startX = e.clientX
    const startY = e.clientY
    const additive = e.ctrlKey || e.metaKey || e.shiftKey

    const cancelPreHold = () => {
      window.clearTimeout(timerId)
      window.removeEventListener('pointermove', onPreMove)
      window.removeEventListener('pointerup', onPreEnd)
      window.removeEventListener('pointercancel', onPreEnd)
    }

    const onPreMove = (ev: PointerEvent) => {
      if (Math.hypot(ev.clientX - startX, ev.clientY - startY) > 6) {
        cancelPreHold()
      }
    }

    const onPreEnd = () => {
      cancelPreHold()
    }

    const timerId = window.setTimeout(() => {
      cancelPreHold()
      window.getSelection()?.removeAllRanges()
      longPressMarqueeArmedRef.current = true
      setLongPressArmed(true)
      suppressCardClickRef.current = true
      const nextBase = new Set(additive || selectedPaperIds.size > 0 ? selectedPaperIds : [])
      nextBase.add(paperId)
      setSelectedPaperIds(nextBase)
      startMarqueeSession({
        startX,
        startY,
        additive: true,
        baseIds: nextBase,
        armedImmediately: true
      })
    }, 260)

    window.addEventListener('pointermove', onPreMove)
    window.addEventListener('pointerup', onPreEnd)
    window.addEventListener('pointercancel', onPreEnd)
  }

  const defaultText = modelProfiles.find((p) => p.isDefaultText) ?? modelProfiles[0]
  const defaultVision = modelProfiles.find((p) => p.isDefaultVision && p.supportsVision)

  const renderSidebarFolderNodes = (
    projectId: string,
    parentId: string | null,
    depth: number
  ): React.ReactNode => {
    const projectFolders = foldersByProject.get(projectId) ?? []
    const siblings = projectFolders.filter((f) => (f.parentId ?? null) === parentId)
    if (siblings.length === 0) return null

    return siblings.map((folder) => {
      const hasChildren = projectFolders.some((f) => f.parentId === folder.id)
      const isExpanded = expandedFolders.has(folder.id)
      const isSelected = activeProjectFilter === projectId && activeFolderId === folder.id
      const targetKey = `folder:${folder.id}`
      const isDragTarget = dragOverTargetKey === targetKey
      const count = paperCounts.recursiveByFolder.get(folder.id) ?? 0

      return (
        <div key={folder.id}>
          <div
            onClick={() => selectFolderInProject(folder)}
            onDragOver={(e) => {
              if (e.dataTransfer.types.includes('application/x-paperlens-paper')) {
                e.preventDefault()
                setDragOverTargetKey(targetKey)
              }
            }}
            onDragLeave={() => setDragOverTargetKey(null)}
            onDrop={(e) => void handleDropPaperOnLocation(e, projectId, folder.id)}
            style={{ paddingLeft: `${18 + depth * 14}px` }}
            className={`group flex cursor-pointer items-center justify-between gap-1 rounded-lg py-1 pr-2 ${
              isDragTarget
                ? 'bg-apple-accent-soft ring-2 ring-apple-accent'
                : isSelected
                  ? 'apple-source-row-active'
                  : 'apple-source-row'
            }`}
          >
            <div className="flex min-w-0 items-center gap-1.5">
              {hasChildren ? (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    toggleFolderExpand(folder.id)
                  }}
                  aria-label={isExpanded ? `收起文件夹 ${folder.name}` : `展开文件夹 ${folder.name}`}
                  className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-apple-label-tertiary hover:text-apple-primary"
                >
                  {isExpanded ? (
                    <ChevronDown className="h-3 w-3" />
                  ) : (
                    <ChevronRight className="h-3 w-3" />
                  )}
                </button>
              ) : (
                <span className="inline-block w-4 shrink-0" />
              )}
              {isSelected ? (
                <FolderOpen className="h-3.5 w-3.5 shrink-0 text-apple-accent-text" />
              ) : (
                <Folder className="h-3.5 w-3.5 shrink-0 text-apple-label-secondary" />
              )}
              <span className="truncate text-[12.5px]">{folder.name}</span>
            </div>

            <div className="flex shrink-0 items-center gap-0.5">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  openCreateFolderModal(projectId, folder.id)
                }}
                aria-label={`在 ${folder.name} 下新建子文件夹`}
                className="apple-btn-ghost flex h-5 w-5 items-center justify-center rounded-md opacity-0 group-hover:opacity-100"
                title="新建子文件夹"
              >
                <FolderPlus className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  openRenameFolderModal(folder)
                }}
                aria-label={`重命名文件夹 ${folder.name}`}
                className="apple-btn-ghost flex h-5 w-5 items-center justify-center rounded-md opacity-0 group-hover:opacity-100"
                title="重命名文件夹"
              >
                <Pencil className="h-2.5 w-2.5" />
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  setPendingDelete({ kind: 'folder', id: folder.id, name: folder.name })
                }}
                aria-label={`删除文件夹 ${folder.name}`}
                className="flex h-5 w-5 items-center justify-center rounded-md text-apple-label-tertiary opacity-0 transition hover:bg-apple-danger-soft hover:text-apple-danger group-hover:opacity-100"
                title="删除文件夹（安全保留文献）"
              >
                <Trash2 className="h-2.5 w-2.5" />
              </button>
              <span className="ml-0.5 min-w-[14px] text-right font-mono text-[11px] font-normal tabular-nums text-apple-label-tertiary">
                {count}
              </span>
            </div>
          </div>

          {hasChildren && isExpanded && (
            <div className="mt-0.5 space-y-0.5">
              {renderSidebarFolderNodes(projectId, folder.id, depth + 1)}
            </div>
          )}
        </div>
      )
    })
  }

  return (
    <div
      className="apple-canvas relative flex h-full select-none flex-col text-apple-primary"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault()
          setDragFileActive(true)
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragFileActive(false)
      }}
      onDrop={handleDropPdfFiles}
    >
      {/* Full-Window Liquid Glass PDF Drop Overlay */}
      {dragFileActive && (
        <div className="apple-backdrop pointer-events-none fixed inset-0 z-50 flex items-center justify-center p-8">
          <div className="apple-glass-pill flex flex-col items-center gap-2.5 rounded-[28px] px-10 py-8 text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-apple-accent text-white shadow-apple-sm">
              <FileUp className="h-6 w-6" />
            </div>
            <div className="text-[16px] font-semibold tracking-[-0.015em] text-apple-primary">
              松开即可导入 PDF 或文件夹
            </div>
            <div className="text-[13px] text-apple-label-secondary">
              {activeLocationLabel
                ? `将自动归入「${activeLocationLabel}」`
                : '自动解析元信息，交由熊二大人指点迷津'}
            </div>
          </div>
        </div>
      )}

      {/* Integrated 44px Frameless Window Titlebar (PanelLeft Sidebar Toggle + Top-Right Global Settings) */}
      <header className="apple-titlebar-safe flex shrink-0 items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={() => setProjectSidebarOpen((v) => !v)}
            title={projectSidebarOpen ? '收起项目侧栏' : '展开项目侧栏'}
            aria-label={projectSidebarOpen ? '收起项目侧栏' : '展开项目侧栏'}
            aria-pressed={projectSidebarOpen}
            className={`apple-no-drag flex h-7 w-7 shrink-0 items-center justify-center rounded-lg transition ${
              projectSidebarOpen
                ? 'bg-apple-fill-tertiary text-apple-primary hover:bg-apple-hover'
                : 'apple-btn-ghost text-apple-label-secondary hover:text-apple-primary'
            }`}
          >
            <PanelLeft className="h-[15px] w-[15px]" strokeWidth={1.85} />
          </button>
          <BookOpen className="h-[15px] w-[15px] shrink-0 text-apple-label-secondary" strokeWidth={2} />
          <span className="truncate text-[13px] font-semibold tracking-[-0.01em] text-apple-label-secondary">
            诡计之神熊二大人教你读论文
          </span>
        </div>

        <button
          type="button"
          onClick={() => setSettingsOpen(true)}
          title="打开全局设置（模型配置、全局偏好提示词、快捷键、插件与环境）"
          className={`apple-no-drag flex h-7 shrink-0 items-center gap-1.5 rounded-full px-3 text-[12px] font-medium transition ${
            modelProfiles.length === 0
              ? 'bg-apple-warning-soft text-apple-warning hover:opacity-90'
              : 'bg-apple-fill-tertiary text-apple-primary hover:bg-apple-hover'
          }`}
        >
          <Settings className="h-3.5 w-3.5 text-apple-label-secondary" />
          <span>全局设置</span>
          <span className="h-3 w-px bg-apple-separator" />
          {modelProfiles.length === 0 ? (
            <span className="text-[11px]">未配置模型</span>
          ) : (
            <span className="max-w-[220px] truncate text-[11.5px] font-normal text-apple-label-secondary">
              {defaultText?.name}
              {defaultVision && defaultVision.id !== defaultText?.id
                ? ` · 视觉 ${defaultVision.name}`
                : ''}
            </span>
          )}
        </button>
      </header>

      {/* Main Split Body: Smooth Collapsible Translucent Sidebar + Apple Books Shelf */}
      <div className="flex min-h-0 flex-1 overflow-hidden px-2.5 pb-2.5">
        {/* Left: Floating macOS Source-List Sidebar with Smooth Width/Opacity Collapse */}
        <aside
          aria-hidden={!projectSidebarOpen}
          className={`apple-sidebar-pane flex shrink-0 flex-col rounded-2xl transition-[width,opacity,margin,padding] duration-200 ease-out motion-reduce:transition-none ${
            projectSidebarOpen
              ? 'mr-2.5 w-64 p-2.5 opacity-100'
              : 'pointer-events-none mr-0 w-0 overflow-hidden border-0 p-0 opacity-0'
          }`}
        >
            <div className="space-y-0.5">
              <button
                type="button"
                onClick={() => setActiveProjectFilter('all')}
                className={`flex h-8 w-full items-center justify-between rounded-lg px-2.5 text-[13px] ${
                  activeProjectFilter === 'all'
                    ? 'apple-source-row-active'
                    : 'apple-source-row font-normal'
                }`}
              >
                <span className="flex items-center gap-2">
                  <Layers className="h-4 w-4 text-apple-label-secondary" />
                  全部文献
                </span>
                <span className="font-mono text-[12px] font-normal tabular-nums text-apple-label-tertiary">
                  {paperCounts.total}
                </span>
              </button>

              <button
                type="button"
                onClick={() => setActiveProjectFilter('unassigned')}
                onDragOver={(e) => {
                  if (e.dataTransfer.types.includes('application/x-paperlens-paper')) {
                    e.preventDefault()
                    setDragOverTargetKey('unassigned')
                  }
                }}
                onDragLeave={() => setDragOverTargetKey(null)}
                onDrop={(e) => void handleDropPaperOnLocation(e, null, null)}
                className={`flex h-8 w-full items-center justify-between rounded-lg px-2.5 text-[13px] ${
                  dragOverTargetKey === 'unassigned'
                    ? 'bg-apple-accent-soft text-apple-primary ring-2 ring-apple-accent'
                    : activeProjectFilter === 'unassigned'
                      ? 'apple-source-row-active'
                      : 'apple-source-row font-normal'
                }`}
              >
                <span className="flex items-center gap-2">
                  <Inbox className="h-4 w-4 text-apple-label-secondary" />
                  未归类
                </span>
                <span className="font-mono text-[12px] font-normal tabular-nums text-apple-label-tertiary">
                  {paperCounts.unassigned}
                </span>
              </button>
            </div>

            {/* Projects & Folders Hierarchy Section */}
            <div className="mb-1.5 mt-5 flex items-center justify-between px-2.5">
              <span className="text-[11px] font-semibold tracking-wide text-apple-label-tertiary">
                研究项目
              </span>
              <button
                type="button"
                onClick={openCreateProjectModal}
                aria-label="新建研究项目"
                className="apple-btn-ghost flex h-6 items-center gap-1 rounded-full px-2 text-[11px] font-medium text-apple-label-secondary hover:text-apple-primary"
              >
                <FolderPlus className="h-3.5 w-3.5" />
                新建
              </button>
            </div>

            <div className="flex-1 space-y-1 overflow-y-auto pr-0.5">
              {projects.length === 0 ? (
                <div className="px-2.5 py-4 text-[12px] leading-relaxed text-apple-label-tertiary">
                  暂无研究项目，点击上方「新建」按课题整理文献。
                </div>
              ) : (
                projects.map((proj) => {
                  const projectFolders = foldersByProject.get(proj.id) ?? []
                  const hasFolders = projectFolders.length > 0
                  const isExpanded = expandedProjects.has(proj.id)
                  const isProjectRootSelected =
                    activeProjectFilter === proj.id && activeFolderId === null
                  const isInsideProject = activeProjectFilter === proj.id
                  const targetKey = `project:${proj.id}`
                  const isDragTarget = dragOverTargetKey === targetKey
                  const count = paperCounts.byProject.get(proj.id) ?? 0

                  return (
                    <div key={proj.id}>
                      <div
                        onClick={() => selectProjectRoot(proj.id)}
                        onDragOver={(e) => {
                          if (e.dataTransfer.types.includes('application/x-paperlens-paper')) {
                            e.preventDefault()
                            setDragOverTargetKey(targetKey)
                          }
                        }}
                        onDragLeave={() => setDragOverTargetKey(null)}
                        onDrop={(e) => void handleDropPaperOnLocation(e, proj.id, null)}
                        className={`group flex cursor-pointer items-center justify-between gap-1 rounded-lg px-2 py-1.5 ${
                          isDragTarget
                            ? 'bg-apple-accent-soft ring-2 ring-apple-accent'
                            : isProjectRootSelected
                              ? 'apple-source-row-active'
                              : isInsideProject
                                ? 'bg-apple-fill-tertiary/55 text-apple-primary font-medium'
                                : 'apple-source-row'
                        }`}
                      >
                        <div className="flex min-w-0 items-center gap-1.5">
                          {hasFolders ? (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation()
                                toggleProjectExpand(proj.id)
                              }}
                              aria-label={isExpanded ? `收起项目 ${proj.name} 目录` : `展开项目 ${proj.name} 目录`}
                              className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-apple-label-tertiary hover:text-apple-primary"
                            >
                              {isExpanded ? (
                                <ChevronDown className="h-3 w-3" />
                              ) : (
                                <ChevronRight className="h-3 w-3" />
                              )}
                            </button>
                          ) : (
                            <span className="inline-block w-4 shrink-0" />
                          )}
                          {isInsideProject ? (
                            <FolderOpen className="h-4 w-4 shrink-0" style={{ color: proj.color }} />
                          ) : (
                            <Folder className="h-4 w-4 shrink-0" style={{ color: proj.color }} />
                          )}
                          <div className="min-w-0">
                            <div className="truncate text-[13px]">{proj.name}</div>
                            {proj.description && (
                              <div className="truncate text-[11px] font-normal text-apple-label-tertiary">
                                {proj.description}
                              </div>
                            )}
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-0.5">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              openCreateFolderModal(proj.id, null)
                            }}
                            aria-label={`在项目 ${proj.name} 中新建文件夹`}
                            className="apple-btn-ghost flex h-6 w-6 items-center justify-center rounded-md opacity-0 group-hover:opacity-100"
                            title="新建文件夹"
                          >
                            <FolderPlus className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              openProjectSettingsModal(proj)
                            }}
                            aria-label={`项目设置 ${proj.name}`}
                            className="apple-btn-ghost flex h-6 w-6 items-center justify-center rounded-md opacity-0 group-hover:opacity-100"
                            title="项目设置"
                          >
                            <Settings className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              setPendingDelete({ kind: 'project', id: proj.id, name: proj.name })
                            }}
                            aria-label={`删除项目 ${proj.name}`}
                            className="flex h-6 w-6 items-center justify-center rounded-md text-apple-label-tertiary opacity-0 transition hover:bg-apple-danger-soft hover:text-apple-danger group-hover:opacity-100"
                            title="删除项目（保留项目内文献）"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                          <span className="ml-0.5 min-w-[16px] text-right font-mono text-[12px] font-normal tabular-nums text-apple-label-tertiary">
                            {count}
                          </span>
                        </div>
                      </div>

                      {hasFolders && isExpanded && (
                        <div className="mt-0.5 space-y-0.5">
                          {renderSidebarFolderNodes(proj.id, null, 0)}
                        </div>
                      )}
                    </div>
                  )
                })
              )}
            </div>

            <div
              title="拜见熊二大人！唯熊二大人马首是瞻，熊二大人千古！"
              className="mt-2 truncate border-t border-apple-separator/70 px-2.5 pt-2 text-[11px] text-apple-label-tertiary"
            >
              诡计之神熊二大人教你读论文
            </div>
          </aside>

        {/* Right: Apple Books Main Paper Shelf */}
        <main className="relative flex min-w-0 flex-1 flex-col overflow-hidden rounded-2xl px-6 pb-4 pt-2">

          {/* macOS Large Title Row + Project Settings & Hierarchy Controls */}
          <div className="mb-3 flex items-end justify-between gap-4">
            <div className="min-w-0">
              <div className="flex items-baseline gap-2.5">
                {activeProject && (
                  <span
                    style={{ backgroundColor: activeProject.color }}
                    className="mb-1 inline-block h-2.5 w-2.5 shrink-0 rounded-full"
                  />
                )}
                <h1 className="truncate text-[28px] font-bold leading-tight tracking-[-0.03em] text-apple-primary">
                  {activeFolder
                    ? activeFolder.name
                    : activeProject
                      ? activeProject.name
                      : activeProjectFilter === 'unassigned'
                        ? '未归类'
                        : '全部文献'}
                </h1>
                <span className="font-mono text-[13px] tabular-nums text-apple-label-tertiary">
                  {headerPaperCount} 篇
                </span>
              </div>

              {/* Project Breadcrumb Navigation (Supports Drag-Drop to Move Papers Up) */}
              {activeProject && (
                <nav
                  aria-label="文件夹路径"
                  className="mt-1 flex flex-wrap items-center gap-1 text-[12px] text-apple-label-secondary"
                >
                  <button
                    type="button"
                    onClick={() => setActiveFolderId(null)}
                    onDragOver={(e) => {
                      if (e.dataTransfer.types.includes('application/x-paperlens-paper')) {
                        e.preventDefault()
                        setDragOverTargetKey(`crumb:root`)
                      }
                    }}
                    onDragLeave={() => setDragOverTargetKey(null)}
                    onDrop={(e) => void handleDropPaperOnLocation(e, activeProject.id, null)}
                    className={`rounded-md px-1.5 py-0.5 transition ${
                      dragOverTargetKey === 'crumb:root'
                        ? 'bg-apple-accent-soft text-apple-primary ring-1 ring-apple-accent'
                        : !activeFolder
                          ? 'font-medium text-apple-primary'
                          : 'hover:bg-apple-hover hover:text-apple-primary'
                    }`}
                  >
                    {activeProject.name}
                  </button>
                  {breadcrumbFolders.map((crumb, idx) => {
                    const isLast = idx === breadcrumbFolders.length - 1
                    const crumbKey = `crumb:${crumb.id}`
                    return (
                      <React.Fragment key={crumb.id}>
                        <ChevronRight className="h-3 w-3 shrink-0 text-apple-label-tertiary" />
                        <button
                          type="button"
                          onClick={() => setActiveFolderId(crumb.id)}
                          onDragOver={(e) => {
                            if (e.dataTransfer.types.includes('application/x-paperlens-paper')) {
                              e.preventDefault()
                              setDragOverTargetKey(crumbKey)
                            }
                          }}
                          onDragLeave={() => setDragOverTargetKey(null)}
                          onDrop={(e) =>
                            void handleDropPaperOnLocation(e, activeProject.id, crumb.id)
                          }
                          className={`rounded-md px-1.5 py-0.5 transition ${
                            dragOverTargetKey === crumbKey
                              ? 'bg-apple-accent-soft text-apple-primary ring-1 ring-apple-accent'
                              : isLast
                                ? 'font-medium text-apple-primary'
                                : 'hover:bg-apple-hover hover:text-apple-primary'
                          }`}
                        >
                          {crumb.name}
                        </button>
                      </React.Fragment>
                    )
                  })}
                  {activeProject.description && !activeFolder && (
                    <span className="ml-1.5 truncate text-apple-label-tertiary">
                      · {activeProject.description}
                    </span>
                  )}
                </nav>
              )}
            </div>

            {activeProject && (
              <div className="flex shrink-0 items-center gap-2">
                {activeProjectHasFolders && (
                  <div className="apple-segmented flex items-center text-[11.5px] font-medium">
                    <button
                      type="button"
                      onClick={() => setFolderViewMode('directory')}
                      className={`h-7 rounded-full px-2.5 transition ${
                        folderViewMode === 'directory'
                          ? 'apple-segmented-active'
                          : 'text-apple-label-secondary hover:text-apple-primary'
                      }`}
                    >
                      当前目录
                    </button>
                    <button
                      type="button"
                      onClick={() => setFolderViewMode('all')}
                      className={`h-7 rounded-full px-2.5 transition ${
                        folderViewMode === 'all'
                          ? 'apple-segmented-active'
                          : 'text-apple-label-secondary hover:text-apple-primary'
                      }`}
                    >
                      含子文件夹
                    </button>
                  </div>
                )}

                <button
                  type="button"
                  onClick={() => openProjectSettingsModal(activeProject)}
                  className="apple-btn-secondary flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-[12px] font-medium"
                >
                  <Settings className="h-3.5 w-3.5 text-apple-label-secondary" />
                  项目设置
                </button>
              </div>
            )}
          </div>

          {/* Compact Single-Row Apple Capsule Toolbar */}
          <div className="mb-5 flex flex-wrap items-center gap-2.5">
            {/* Pill Search */}
            <div className="apple-search-pill flex h-9 w-60 shrink-0 items-center gap-2 rounded-full px-3">
              <Search className="h-3.5 w-3.5 shrink-0 text-apple-label-tertiary" />
              <input
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="搜索标题、正文或笔记"
                className="min-w-0 flex-1 bg-transparent text-[13px] text-apple-primary placeholder:text-apple-label-tertiary focus:outline-none"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  aria-label="清空搜索"
                  className="flex h-4 w-4 items-center justify-center rounded-full bg-apple-fill-secondary text-apple-label-secondary hover:text-apple-primary"
                >
                  <X className="h-2.5 w-2.5" />
                </button>
              )}
            </div>

            {/* Inline Quick arXiv / DOI Capsule */}
            <form
              onSubmit={handleImportIdentifier}
              className="apple-search-pill flex h-9 min-w-[220px] flex-1 items-center gap-2 rounded-full pl-3.5 pr-1"
            >
              <Globe className="h-3.5 w-3.5 shrink-0 text-apple-label-tertiary" />
              <input
                value={identifierInput}
                onChange={(e) => setIdentifierInput(e.target.value)}
                placeholder={
                  activeLocationLabel
                    ? `输入 arXiv ID / DOI 导入到「${activeLocationLabel}」...`
                    : '输入 arXiv ID / 链接或 DOI（如 1706.03762），回车拉取...'
                }
                className="min-w-0 flex-1 bg-transparent text-[13px] text-apple-primary placeholder:text-apple-label-tertiary focus:outline-none"
              />
              <button
                type="submit"
                disabled={importingId || !identifierInput.trim()}
                className="apple-btn-secondary flex h-7 shrink-0 items-center gap-1 rounded-full px-3 text-[12px] font-medium disabled:opacity-40"
              >
                {importingId && <Loader2 className="h-3 w-3 animate-spin" />}
                {importingId ? '拉取中' : '拉取'}
              </button>
            </form>

            {/* Project-Only New Folder Action */}
            {activeProject && (
              <button
                type="button"
                onClick={() => openCreateFolderModal(activeProject.id, activeTargetFolderId)}
                title={
                  activeFolder
                    ? `在「${activeFolder.name}」下新建子文件夹`
                    : `在项目「${activeProject.name}」下新建文件夹`
                }
                className="apple-btn-secondary flex h-9 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-[13px] font-medium"
              >
                <FolderPlus className="h-4 w-4 text-apple-label-secondary" />
                <span>新建文件夹</span>
              </button>
            )}

            {/* Built-in OpenAlex + arXiv Academic Discovery Trigger */}
            <button
              type="button"
              onClick={() => setDiscoveryOpen(true)}
              title="内置 OpenAlex + arXiv 学术检索（0 Token 直搜并一键导入）"
              className="apple-btn-secondary flex h-9 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-[13px] font-medium"
            >
              <Compass className="h-4 w-4 text-apple-label-secondary" />
              <span>发现论文</span>
            </button>

            {/* Single Prominent Apple Blue Primary Action: Import Menu (PDF Files / Folder) */}
            <div className="relative shrink-0">
              <button
                type="button"
                onClick={() => setImportMenuOpen((v) => !v)}
                disabled={importingLocal}
                aria-expanded={importMenuOpen}
                aria-haspopup="menu"
                title={
                  activeLocationLabel
                    ? `导入 PDF 文件或文件夹到「${activeLocationLabel}」`
                    : '导入 PDF 文件或文件夹'
                }
                className="apple-btn-primary flex h-9 shrink-0 items-center gap-1.5 rounded-full px-4 text-[13px] font-medium disabled:opacity-50"
              >
                {importingLocal ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Plus className="h-4 w-4" strokeWidth={2.2} />
                )}
                <span>导入</span>
                <ChevronDown className="h-3.5 w-3.5 opacity-85" />
              </button>

              {importMenuOpen && (
                <>
                  <div
                    className="fixed inset-0 z-30"
                    onClick={() => setImportMenuOpen(false)}
                  />
                  <div
                    role="menu"
                    className="absolute right-0 top-11 z-40 w-52 overflow-hidden rounded-2xl border border-apple-separator bg-apple-elevated p-1.5 shadow-apple-lg"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => void handleOpenLocalDialog()}
                      className="apple-source-row flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[13px] font-medium text-apple-primary"
                    >
                      <FileText className="h-4 w-4 shrink-0 text-apple-label-secondary" />
                      <span>导入文件 (.pdf)</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => void handleOpenFolderDialog()}
                      className="apple-source-row flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[13px] font-medium text-apple-primary"
                    >
                      <FolderOpen className="h-4 w-4 shrink-0 text-apple-label-secondary" />
                      <span>导入文件夹</span>
                    </button>
                    {babeldocEnabled && (
                      <>
                        <div className="my-1 border-t border-apple-separator" />
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setImportMenuOpen(false)
                            setConfirmBabelDocLocalOpen(true)
                          }}
                          className="apple-source-row flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[13px] font-medium text-apple-primary"
                        >
                          <Languages className="h-4 w-4 shrink-0 text-apple-accent-text" />
                          <span>翻译并导入英文 PDF</span>
                        </button>
                      </>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>

          {/* Pending DOI attachment banner */}
          {pendingDoi && (
            <div className="mb-4 flex items-center justify-between gap-4 rounded-2xl border border-apple-separator bg-apple-warning-soft px-4 py-3 text-[13px] text-apple-primary">
              <div className="flex items-start gap-2.5">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-apple-warning" />
                <div>
                  <div className="font-semibold">{pendingDoi.title}</div>
                  <div className="text-[12px] text-apple-label-secondary">
                    已通过 DOI ({pendingDoi.sourceId}) 获取论文元数据，但暂无开放直链 PDF，请选择本地文件完成关联。
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={handleAttachLocalForDoi}
                className="apple-btn-primary h-8 shrink-0 rounded-full px-3.5 text-[12px] font-medium"
              >
                选择本地 PDF
              </button>
            </div>
          )}

          {/* Folder Grid + Paper Grid */}
          <div
            ref={shelfScrollRef}
            onPointerDown={handleShelfPointerDown}
            className={`flex-1 overflow-y-auto pb-20 pr-0.5 ${marqueeRect ? 'select-none' : ''}`}
          >
            {/* Child Folders Shelf (Directory Mode Only, Not Searching) */}
            {activeProject &&
              folderViewMode === 'directory' &&
              !searchQuery.trim() &&
              childFolders.length > 0 && (
                <section className="mb-5">
                  <div className="mb-2 flex items-center justify-between px-0.5">
                    <span className="text-[11px] font-semibold tracking-wide text-apple-label-tertiary">
                      文件夹 · {childFolders.length}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-4">
                    {childFolders.map((folder) => {
                      const cardKey = `folder-card:${folder.id}`
                      const isDragTarget = dragOverTargetKey === cardKey
                      const count = paperCounts.recursiveByFolder.get(folder.id) ?? 0
                      return (
                        <div
                          key={folder.id}
                          data-folder-card="true"
                          onClick={() => setActiveFolderId(folder.id)}
                          onDragOver={(e) => {
                            if (e.dataTransfer.types.includes('application/x-paperlens-paper')) {
                              e.preventDefault()
                              setDragOverTargetKey(cardKey)
                            }
                          }}
                          onDragLeave={() => setDragOverTargetKey(null)}
                          onDrop={(e) =>
                            void handleDropPaperOnLocation(e, activeProject.id, folder.id)
                          }
                          className={`group flex cursor-pointer items-center justify-between gap-2 rounded-2xl border px-3.5 py-2.5 transition ${
                            isDragTarget
                              ? 'border-apple-accent bg-apple-accent-soft ring-2 ring-apple-accent'
                              : 'border-apple-separator bg-apple-content shadow-apple-xs hover:-translate-y-0.5 hover:shadow-apple-sm'
                          }`}
                        >
                          <div className="flex min-w-0 items-center gap-2.5">
                            <Folder
                              className="h-4 w-4 shrink-0"
                              style={{ color: activeProject.color }}
                            />
                            <div className="min-w-0">
                              <div
                                title={folder.name}
                                className="truncate text-[13px] font-medium leading-normal text-apple-primary"
                              >
                                {folder.name}
                              </div>
                              <div className="font-mono text-[11px] tabular-nums text-apple-label-tertiary">
                                {count} 篇文献
                              </div>
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition group-hover:opacity-100">
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation()
                                openRenameFolderModal(folder)
                              }}
                              aria-label={`重命名文件夹 ${folder.name}`}
                              className="apple-btn-ghost flex h-6 w-6 items-center justify-center rounded-full"
                              title="重命名"
                            >
                              <Pencil className="h-3 w-3" />
                            </button>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation()
                                setPendingDelete({
                                  kind: 'folder',
                                  id: folder.id,
                                  name: folder.name
                                })
                              }}
                              aria-label={`删除文件夹 ${folder.name}`}
                              className="flex h-6 w-6 items-center justify-center rounded-full text-apple-label-tertiary transition hover:bg-apple-danger-soft hover:text-apple-danger"
                              title="删除文件夹（安全保留文献）"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </section>
              )}

            {loadingPapers ? (
              <div className="flex h-48 items-center justify-center text-[13px] text-apple-label-secondary">
                <Loader2 className="mr-2 h-4 w-4 animate-spin text-apple-label-secondary" />
                加载文献库中...
              </div>
            ) : filteredPapers.length === 0 ? (
              childFolders.length > 0 &&
              activeProject &&
              folderViewMode === 'directory' &&
              !searchQuery.trim() ? (
                <div className="rounded-[20px] border border-dashed border-apple-separator bg-apple-content/50 px-5 py-8 text-center text-[12.5px] text-apple-label-tertiary">
                  当前目录下暂无直属文献，点击上方文件夹进入子目录，或切换右上角「含子文件夹」查看全部。
                </div>
              ) : (
                <div className="flex h-64 flex-col items-center justify-center rounded-[22px] border border-apple-separator bg-apple-content/75 px-6 text-center">
                  <FileText className="mb-3 h-9 w-9 text-apple-label-tertiary" strokeWidth={1.4} />
                  <div className="text-[15px] font-semibold text-apple-primary">
                    {activeFolder
                      ? `文件夹「${activeFolder.name}」里还没有文献`
                      : activeProject
                        ? `项目「${activeProject.name}」里还没有文献`
                        : papers.length === 0
                          ? '熊二大人还没有检索到书架上的论文'
                          : '当前筛选下暂无匹配文献'}
                  </div>
                  <p className="mt-1.5 max-w-md text-[13px] leading-relaxed text-apple-label-secondary">
                    {activeProject
                      ? '可以直接点击右上角「导入 PDF」、将 PDF 拖入窗口，或把其他文献卡片拖到左侧文件夹中。'
                      : '点击右上角「导入 PDF」、在上方输入 arXiv 编号，或直接将本地 PDF 拖入窗口即可开始。'}
                  </p>
                </div>
              )
            ) : (
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
                {filteredPapers.map((paper) => {
                  const assignedProj = paper.projectId ? projectMap.get(paper.projectId) : null
                  const paperFolderPath =
                    assignedProj &&
                    paper.folderId &&
                    folderMap.get(paper.folderId)?.projectId === assignedProj.id
                      ? formatFolderPath(paper.folderId, folderMap)
                      : ''
                  const projectValue = assignedProj ? assignedProj.id : ''
                  const searchMatch = searchQuery.trim() ? deepSearchMatches?.get(paper.id) ?? null : null
                  const showMatchSnippet =
                    Boolean(searchMatch?.snippet) &&
                    searchMatch?.matchType !== 'title' &&
                    searchMatch?.matchType !== 'author'
                  const isBatchSelected = selectedPaperIds.has(paper.id)

                  return (
                    <div
                      key={paper.id}
                      data-paper-card="true"
                      ref={(el) => {
                        if (el) paperCardRefs.current.set(paper.id, el)
                        else paperCardRefs.current.delete(paper.id)
                      }}
                      draggable={!longPressArmed}
                      onPointerDown={(e) => handlePaperCardPointerDown(e, paper.id)}
                      onDragStart={(e) => {
                        if (longPressMarqueeArmedRef.current) {
                          e.preventDefault()
                          return
                        }
                        const draggedIds = resolveDraggedPaperIds(paper.id, selectedPaperIds)
                        e.dataTransfer.setData('application/x-paperlens-paper', draggedIds[0])
                        e.dataTransfer.setData(
                          'application/x-paperlens-papers',
                          JSON.stringify(draggedIds)
                        )
                        e.dataTransfer.effectAllowed = 'move'
                      }}
                      onClick={(e) => {
                        if (suppressCardClickRef.current) return
                        if (e.ctrlKey || e.metaKey || selectedPaperIds.size > 0) {
                          e.preventDefault()
                          setSelectedPaperIds((prev) => {
                            const next = new Set(prev)
                            if (next.has(paper.id)) next.delete(paper.id)
                            else next.add(paper.id)
                            return next
                          })
                          return
                        }
                        void openPaper(paper.id)
                      }}
                      className={`group relative flex min-w-0 cursor-pointer flex-col justify-between rounded-[20px] border p-5 shadow-apple-card transition duration-200 ${
                        isBatchSelected
                          ? 'border-apple-accent bg-apple-accent-soft/20 ring-2 ring-apple-accent/35 shadow-apple-sm'
                          : 'border-apple-separator bg-apple-content hover:-translate-y-0.5 hover:shadow-apple-md'
                      }`}
                    >
                      {isBatchSelected && (
                        <span
                          aria-hidden="true"
                          className="pointer-events-none absolute right-3 top-3 z-10 flex h-5 w-5 items-center justify-center rounded-full bg-apple-accent text-white shadow-sm"
                        >
                          <Check className="h-3 w-3" strokeWidth={2.6} />
                        </span>
                      )}
                      <div className="min-w-0">
                        <div className="mb-2.5 flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <span className="shrink-0 rounded-full bg-apple-fill-tertiary px-2.5 py-0.5 text-[11px] font-medium text-apple-label-secondary">
                              {paper.sourceType === 'arxiv'
                                ? `arXiv ${paper.sourceId}`
                                : paper.sourceType === 'doi'
                                  ? 'DOI'
                                  : 'PDF'}
                            </span>

                            {assignedProj && (
                              <span
                                title={
                                  paperFolderPath
                                    ? `${assignedProj.name} / ${paperFolderPath}`
                                    : assignedProj.name
                                }
                                className="flex min-w-0 items-center gap-1.5 truncate text-[11px] font-medium text-apple-label-secondary"
                              >
                                <span
                                  style={{ backgroundColor: assignedProj.color }}
                                  className="h-2 w-2 shrink-0 rounded-full"
                                />
                                <span className="truncate">
                                  {activeProject && paperFolderPath
                                    ? paperFolderPath
                                    : paperFolderPath
                                      ? `${assignedProj.name} / ${paperFolderPath}`
                                      : assignedProj.name}
                                </span>
                              </span>
                            )}
                          </div>

                          <div
                            className={`flex shrink-0 items-center gap-0.5 ${
                              isBatchSelected ? 'mr-6' : ''
                            }`}
                          >
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation()
                                setRelatedModalPaperId(paper.id)
                              }}
                              aria-label={`查找 ${paper.title} 的相关论文`}
                              className="apple-btn-ghost flex h-7 w-7 items-center justify-center rounded-full opacity-0 transition group-hover:opacity-100"
                              title="查找相关论文（本地相似 · Cited by · 相似推荐 · 参考文献）"
                            >
                              <Compass className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation()
                                void handleDownloadSinglePdf(paper.id)
                              }}
                              aria-label={`下载 ${paper.title} 的 PDF`}
                              className="apple-btn-ghost flex h-7 w-7 items-center justify-center rounded-full opacity-0 transition group-hover:opacity-100"
                              title="下载 PDF 到本地"
                            >
                              <Download className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation()
                                setPendingDelete({ kind: 'paper', id: paper.id, title: paper.title })
                              }}
                              aria-label={`删除文献 ${paper.title}`}
                              className="flex h-7 w-7 items-center justify-center rounded-full text-apple-label-tertiary opacity-0 transition hover:bg-apple-danger-soft hover:text-apple-danger group-hover:opacity-100"
                              title="删除文献"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>

                        <h3
                          title={paper.title}
                          className="break-words text-[15px] font-semibold leading-[1.48] tracking-[-0.015em] text-apple-primary [overflow-wrap:anywhere]"
                        >
                          {paper.title}
                        </h3>

                        {paper.authors.length > 0 && (
                          <p className="mt-1.5 truncate text-[12px] leading-normal text-apple-label-secondary">
                            {paper.authors.slice(0, 4).join(', ')}
                            {paper.authors.length > 4 ? ' et al.' : ''}
                          </p>
                        )}

                        {paper.abstract && (
                          <p className="mt-2 line-clamp-2 break-words text-[12px] leading-relaxed text-apple-label-tertiary">
                            {paper.abstract}
                          </p>
                        )}

                        {showMatchSnippet && searchMatch && (
                          <div className="mt-2.5 flex items-center gap-1.5 rounded-xl bg-apple-fill-tertiary/80 px-2.5 py-1.5 text-[11.5px] text-apple-label-secondary">
                            <span className="shrink-0 rounded-full bg-apple-content px-1.5 py-0.5 text-[10px] font-semibold text-apple-primary">
                              {MATCH_TYPE_LABEL[searchMatch.matchType]}
                              {searchMatch.pageNumber ? ` p.${searchMatch.pageNumber}` : ''}
                            </span>
                            <span className="truncate">{searchMatch.snippet}</span>
                          </div>
                        )}
                      </div>

                      <div className="mt-4 flex items-center justify-between gap-2 border-t border-apple-separator pt-3 text-[12px] text-apple-label-tertiary">
                        <span className="tabular-nums">
                          {paper.pageCount > 0
                            ? `第 ${paper.lastReadPage} / ${paper.pageCount} 页`
                            : '点击阅读'}
                        </span>

                        {projects.length > 0 ? (
                          <select
                            value={projectValue}
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) => {
                              e.stopPropagation()
                              const val = e.target.value
                              if (!val) {
                                void assignPaperLocation(paper.id, null, null)
                              } else {
                                void assignPaperLocation(paper.id, val, null)
                              }
                            }}
                            className="h-6 max-w-[165px] truncate rounded-full bg-apple-fill-tertiary px-2.5 text-[11px] text-apple-label-secondary transition hover:bg-apple-hover focus:outline-none"
                            title="归类到研究项目"
                          >
                            <option value="">未归类</option>
                            {projects.map((proj) => (
                              <option key={proj.id} value={proj.id}>
                                {proj.name}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <span className="tabular-nums">
                            {new Date(paper.updatedAt).toLocaleDateString('zh-CN')}
                          </span>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>

          {/* Floating Liquid Glass Batch Move Capsule (Appears Only When Papers Selected, Zero Hint Text) */}
          {selectedPaperIds.size > 0 && (
            <div
              data-batch-bar="true"
              className="apple-glass-pill absolute bottom-4 left-1/2 z-40 flex -translate-x-1/2 items-center gap-2 rounded-full px-3.5 py-2 shadow-apple-md"
            >
              <span className="px-1 font-mono text-[12.5px] font-semibold tabular-nums text-apple-primary">
                已选 {selectedPaperIds.size} 篇
              </span>

              <div className="h-3.5 w-px bg-apple-separator" />

              <div className="relative">
                <button
                  type="button"
                  onClick={() => setBatchMoveMenuOpen((v) => !v)}
                  className="apple-btn-primary flex h-7 items-center gap-1.5 rounded-full px-3 text-[12px] font-medium"
                >
                  <FolderInput className="h-3.5 w-3.5" />
                  移动到项目
                </button>

                {batchMoveMenuOpen && (
                  <>
                    <div
                      className="fixed inset-0 z-40"
                      onClick={() => setBatchMoveMenuOpen(false)}
                    />
                    <div className="absolute bottom-9 left-0 z-50 max-h-72 w-60 overflow-y-auto rounded-2xl border border-apple-separator bg-apple-elevated p-1.5 shadow-apple-lg">
                      <button
                        type="button"
                        onClick={() => void handleBatchMoveToLocation(null, null)}
                        className="apple-source-row flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12.5px]"
                      >
                        <Inbox className="h-3.5 w-3.5 shrink-0 text-apple-label-secondary" />
                        <span className="truncate">未归类</span>
                      </button>

                      {projects.length > 0 && (
                        <div className="my-1 h-px bg-apple-separator" />
                      )}

                      {projects.map((proj) => (
                        <button
                          key={proj.id}
                          type="button"
                          onClick={() => void handleBatchMoveToLocation(proj.id, null)}
                          className="apple-source-row flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12.5px] font-medium"
                        >
                          <span
                            style={{ backgroundColor: proj.color }}
                            className="h-2.5 w-2.5 shrink-0 rounded-full"
                          />
                          <span className="truncate">{proj.name}</span>
                        </button>
                      ))}
                    </div>
                  </>
                )}
              </div>

              <button
                type="button"
                onClick={() => void handleBatchDownloadPdf()}
                className="apple-btn-secondary flex h-7 items-center gap-1.5 rounded-full px-3 text-[12px] font-medium"
              >
                <Download className="h-3.5 w-3.5 text-apple-label-secondary" />
                下载 PDF
              </button>

              <button
                type="button"
                disabled={deletingBatch}
                onClick={handleRequestBatchDelete}
                className="flex h-7 items-center gap-1.5 rounded-full bg-apple-danger-soft px-3 text-[12px] font-medium text-apple-danger transition hover:opacity-90 disabled:opacity-45"
                title="删除选中文献（Delete 键）"
              >
                <Trash2 className="h-3.5 w-3.5" />
                {deletingBatch ? '删除中...' : '删除'}
              </button>

              {filteredPapers.length > selectedPaperIds.size && (
                <button
                  type="button"
                  onClick={() => setSelectedPaperIds(new Set(filteredPapers.map((p) => p.id)))}
                  className="apple-btn-ghost h-7 rounded-full px-2.5 text-[12px] font-medium"
                >
                  全选
                </button>
              )}

              <button
                type="button"
                onClick={() => {
                  setSelectedPaperIds(new Set())
                  setBatchMoveMenuOpen(false)
                }}
                aria-label="取消选中"
                className="apple-btn-ghost flex h-7 items-center gap-1 rounded-full px-2.5 text-[12px] font-medium text-apple-label-secondary"
              >
                <X className="h-3.5 w-3.5" />
                取消
              </button>
            </div>
          )}

          {/* Translucent Apple Blue Marquee Selection Rectangle */}
          {marqueeRect && marqueeRect.width >= 2 && marqueeRect.height >= 2 && (
            <div
              aria-hidden="true"
              style={{
                left: `${marqueeRect.left}px`,
                top: `${marqueeRect.top}px`,
                width: `${marqueeRect.width}px`,
                height: `${marqueeRect.height}px`
              }}
              className="pointer-events-none fixed z-50 rounded-lg border border-apple-accent/70 bg-apple-accent/12"
            />
          )}
        </main>
      </div>

      {/* Independent Project Settings / Create Modal */}
      <ProjectSettingsModal
        open={projectModalOpen}
        project={editingProject}
        defaultColorIndex={projects.length}
        globalPersona={appSettings.readerPersona}
        onClose={() => setProjectModalOpen(false)}
        onSave={async (input) => {
          const saved = await saveProject(input)
          if (!editingProject) {
            setActiveProjectFilter(saved.id)
          }
          return saved
        }}
        onRequestDelete={(proj) =>
          setPendingDelete({ kind: 'project', id: proj.id, name: proj.name })
        }
      />

      {/* Create / Rename Folder Sheet */}
      {folderModal && (
        <div
          onClick={() => setFolderModal(null)}
          className="apple-backdrop fixed inset-0 z-50 flex items-center justify-center p-4 pt-12"
        >
          <form
            role="dialog"
            aria-modal="true"
            aria-label={folderModal.mode === 'rename' ? '重命名文件夹' : '新建文件夹'}
            onClick={(e) => e.stopPropagation()}
            onSubmit={handleSaveFolder}
            className="apple-sheet w-full max-w-sm overflow-hidden rounded-2xl text-apple-primary"
          >
            <div className="flex items-center justify-between border-b border-apple-separator px-5 py-3.5">
              <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-apple-primary">
                {folderModal.mode === 'rename' ? '重命名文件夹' : '新建文件夹'}
              </h3>
              <button
                type="button"
                onClick={() => setFolderModal(null)}
                aria-label="关闭窗口"
                className="apple-btn-ghost flex h-7 w-7 items-center justify-center rounded-lg"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-3 p-5">
              <div className="text-[12px] text-apple-label-secondary">
                所属位置：
                <span className="font-medium text-apple-primary">
                  {projectMap.get(folderModal.projectId)?.name ?? '项目'}
                  {folderModal.parentId
                    ? ` / ${formatFolderPath(folderModal.parentId, folderMap)}`
                    : '（根目录）'}
                </span>
              </div>
              <input
                required
                autoFocus
                value={folderNameInput}
                onChange={(e) => setFolderNameInput(e.target.value)}
                placeholder="例如：综述 / 核心基线 / KV Cache 优化"
                className="apple-input h-9 w-full rounded-xl px-3 text-[13px]"
              />
              <p className="text-[11.5px] leading-relaxed text-apple-label-tertiary">
                文件夹仅用于项目内文献分层目录管理，不影响项目设置与偏好提示词。
              </p>
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-apple-separator bg-apple-window/80 px-5 py-3">
              <button
                type="button"
                onClick={() => setFolderModal(null)}
                className="apple-btn-secondary h-8 rounded-full px-3.5 text-[12px] font-medium"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={savingFolder || !folderNameInput.trim()}
                className="apple-btn-primary flex h-8 items-center gap-1.5 rounded-full px-4 text-[12px] font-medium disabled:opacity-45"
              >
                {savingFolder && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                {folderModal.mode === 'rename' ? '保存' : '创建'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Subfolder Import Mode Choice Modal (When Subfolders Are Detected Inside a Project) */}
      {pendingFolderImport && (
        <div
          onClick={() => setPendingFolderImport(null)}
          className="apple-backdrop fixed inset-0 z-50 flex items-center justify-center p-4 pt-12"
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="选择文件夹导入方式"
            onClick={(e) => e.stopPropagation()}
            className="apple-sheet w-full max-w-[420px] overflow-hidden rounded-[22px] text-apple-primary"
          >
            <div className="flex items-center justify-between border-b border-apple-separator px-5 py-3.5">
              <h3 className="text-[15px] font-semibold tracking-[-0.015em] text-apple-primary">
                检测到子文件夹
              </h3>
              <button
                type="button"
                onClick={() => setPendingFolderImport(null)}
                aria-label="关闭窗口"
                className="apple-btn-ghost flex h-7 w-7 items-center justify-center rounded-full"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-3 p-5">
              <p className="text-[13px] leading-relaxed text-apple-label-secondary">
                共扫描到{' '}
                <span className="font-mono font-semibold tabular-nums text-apple-primary">
                  {pendingFolderImport.pdfCount}
                </span>{' '}
                篇 PDF，包含{' '}
                <span className="font-mono font-semibold tabular-nums text-apple-primary">
                  {pendingFolderImport.subfolderCount}
                </span>{' '}
                个子文件夹，请选择导入方式：
              </p>

              <div className="space-y-2">
                <button
                  type="button"
                  onClick={() => {
                    const pending = pendingFolderImport
                    setPendingFolderImport(null)
                    void executeImportPaths(
                      pending.paths,
                      pending.projectId,
                      pending.folderId,
                      'preserve-hierarchy'
                    )
                  }}
                  className="apple-grouped-card flex w-full items-start gap-3 p-3.5 text-left transition hover:border-apple-accent hover:bg-apple-accent-soft/25"
                >
                  <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-apple-accent text-white">
                    <FolderOpen className="h-4 w-4" />
                  </span>
                  <div className="min-w-0">
                    <div className="text-[13.5px] font-semibold text-apple-primary">
                      保留子目录结构
                    </div>
                    <div className="mt-0.5 text-[12px] leading-relaxed text-apple-label-secondary">
                      在当前位置按原目录层级自动创建子文件夹，并将各 PDF 放入对应目录。
                    </div>
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    const pending = pendingFolderImport
                    setPendingFolderImport(null)
                    void executeImportPaths(
                      pending.paths,
                      pending.projectId,
                      pending.folderId,
                      'flatten'
                    )
                  }}
                  className="apple-grouped-card flex w-full items-start gap-3 p-3.5 text-left transition hover:border-apple-separator-strong hover:bg-apple-hover"
                >
                  <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-apple-fill-tertiary text-apple-primary">
                    <FileText className="h-4 w-4" />
                  </span>
                  <div className="min-w-0">
                    <div className="text-[13.5px] font-semibold text-apple-primary">
                      平铺导入当前位置
                    </div>
                    <div className="mt-0.5 text-[12px] leading-relaxed text-apple-label-secondary">
                      不创建子文件夹，直接将全部 PDF 导入当前目录。
                    </div>
                  </div>
                </button>
              </div>
            </div>

            <div className="flex items-center justify-end border-t border-apple-separator bg-apple-window/80 px-5 py-3">
              <button
                type="button"
                onClick={() => setPendingFolderImport(null)}
                className="apple-btn-secondary h-8 rounded-full px-4 text-[12px] font-medium"
              >
                取消
              </button>
            </div>
          </div>
        </div>
      )}

      <PaperDiscoveryModal
        open={discoveryOpen}
        activeProject={activeProject}
        activeFolderId={activeTargetFolderId}
        onClose={() => setDiscoveryOpen(false)}
      />

      {relatedModalPaper && (
        <PaperDigestModal
          open={Boolean(relatedModalPaper)}
          paper={relatedModalPaper}
          initialTab="related"
          onClose={() => setRelatedModalPaperId(null)}
          onJumpToPage={(pageNumber) => {
            const targetId = relatedModalPaper.id
            setRelatedModalPaperId(null)
            void openPaper(targetId).then(() => requestJumpToPage(pageNumber))
          }}
        />
      )}

      <ConfirmModal
        open={confirmBabelDocLocalOpen}
        title="翻译并导入英文 PDF"
        description="将使用 BabelDOC 翻译为纯中文 PDF 入库，文献库内不保留英文版；电脑原目录中的原始英文文件不会被删改。"
        confirmLabel="选择文件并翻译"
        danger={false}
        onCancel={() => setConfirmBabelDocLocalOpen(false)}
        onConfirm={() => void handleConfirmBabelDocLocalImport()}
      />

      <ConfirmModal
        open={Boolean(pendingDelete)}
        title={
          pendingDelete?.kind === 'project'
            ? '确认删除此项目？'
            : pendingDelete?.kind === 'folder'
              ? '确认删除此文件夹？'
              : pendingDelete?.kind === 'papers'
                ? `确认删除选中的 ${pendingDelete.ids.length} 篇文献？`
                : '确认删除此文献？'
        }
        description={
          pendingDelete?.kind === 'project'
            ? `将删除项目「${pendingDelete.name}」及其文件夹目录，项目内的文献与笔记会安全保留在「未归类」中。`
            : pendingDelete?.kind === 'folder'
              ? `仅删除目录「${pendingDelete.name}」，其中的文献与子文件夹会安全上移到上一级目录，不会删除任何 PDF 或笔记。`
              : pendingDelete?.kind === 'papers'
                ? pendingDelete.ids.length === 1
                  ? `将彻底移除「${pendingDelete.titles[0] ?? ''}」的数据库记录与全部拆解对话（不可恢复）；本地 PDF 将移入 Windows 回收站，可在回收站中找回。`
                  : `将彻底移除「${pendingDelete.titles.slice(0, 2).join('」「')}」等 ${pendingDelete.ids.length} 篇文献的数据库记录与全部拆解对话（不可恢复）；本地 PDF 将移入 Windows 回收站，可在回收站中找回。`
                : `将彻底移除「${pendingDelete?.title ?? ''}」的数据库记录与全部拆解对话（不可恢复）；本地 PDF 将移入 Windows 回收站，可在回收站中找回。`
        }
        confirmLabel={
          pendingDelete?.kind === 'papers'
            ? `确认删除 (${pendingDelete.ids.length})`
            : '确认删除'
        }
        onCancel={() => setPendingDelete(null)}
        onConfirm={() => {
          const target = pendingDelete
          setPendingDelete(null)
          if (!target) return
          if (target.kind === 'project') {
            void deleteProject(target.id)
          } else if (target.kind === 'folder') {
            void deleteFolder(target.id)
          } else if (target.kind === 'papers') {
            setDeletingBatch(true)
            void deletePapers(target.ids).then((deletedIds) => {
              if (deletedIds.length > 0) {
                const deletedSet = new Set(deletedIds)
                setSelectedPaperIds((prev) => {
                  const next = new Set<string>()
                  for (const id of prev) {
                    if (!deletedSet.has(id)) next.add(id)
                  }
                  return next
                })
              }
            }).finally(() => {
              setDeletingBatch(false)
            })
          } else {
            void deletePaper(target.id)
          }
        }}
      />
    </div>
  )
}
