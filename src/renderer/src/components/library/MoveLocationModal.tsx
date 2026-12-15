import React, { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Check,
  ChevronRight,
  Folder,
  FolderInput,
  FolderPlus,
  Inbox,
  Search,
  X
} from 'lucide-react'
import type { ProjectFolderRecord, ProjectRecord } from '@shared/types'
import { buildFolderBreadcrumb, formatFolderPath } from '@shared/folder-tree'
import { isImeComposing } from '@shared/shortcuts'

export interface MoveTargetSelection {
  projectId: string | null
  folderId: string | null
}

interface MoveLocationModalProps {
  open: boolean
  selectedCount: number
  projects: ProjectRecord[]
  folders: ProjectFolderRecord[]
  paperCountByProject: ReadonlyMap<string, number>
  paperCountByFolder: ReadonlyMap<string, number>
  unassignedCount: number
  initialProjectId: string | null
  initialFolderId: string | null
  onCreateFolder: (
    projectId: string,
    parentId: string | null,
    name: string
  ) => Promise<ProjectFolderRecord>
  onConfirm: (target: MoveTargetSelection) => Promise<void> | void
  onClose: () => void
}

interface BrowserRow {
  key: string
  kind: 'unassigned' | 'project' | 'folder'
  projectId: string | null
  folderId: string | null
  label: string
  subpath?: string
  color?: string
  paperCount: number
  subfolderCount: number
  canEnter: boolean
}

export const MoveLocationModal: React.FC<MoveLocationModalProps> = ({
  open,
  selectedCount,
  projects,
  folders,
  paperCountByProject,
  paperCountByFolder,
  unassignedCount,
  initialProjectId,
  initialFolderId,
  onCreateFolder,
  onConfirm,
  onClose
}) => {
  const [browseProjectId, setBrowseProjectId] = useState<string | null>(null)
  const [browseFolderId, setBrowseFolderId] = useState<string | null>(null)
  const [target, setTarget] = useState<MoveTargetSelection>({ projectId: null, folderId: null })
  const [query, setQuery] = useState('')
  const [creatingFolder, setCreatingFolder] = useState(false)
  const [newFolderName, setNewFolderName] = useState('')
  const [creatingBusy, setCreatingBusy] = useState(false)
  const [submitting, setSubmitting] = useState(false)

  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const newFolderInputRef = useRef<HTMLInputElement | null>(null)
  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map())

  const projectMap = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects])
  const folderMap = useMemo(() => new Map(folders.map((f) => [f.id, f])), [folders])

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

  const directSubfolderCount = useMemo(() => {
    const byProjectRoot = new Map<string, number>()
    const byFolder = new Map<string, number>()
    for (const f of folders) {
      if (f.parentId) {
        byFolder.set(f.parentId, (byFolder.get(f.parentId) ?? 0) + 1)
      } else {
        byProjectRoot.set(f.projectId, (byProjectRoot.get(f.projectId) ?? 0) + 1)
      }
    }
    return { byProjectRoot, byFolder }
  }, [folders])

  // Reset modal navigation whenever opened: default to current project/folder (or root when in all/unassigned)
  useEffect(() => {
    if (!open) return
    const validProj = initialProjectId && projectMap.has(initialProjectId) ? initialProjectId : null
    const validFolder =
      validProj && initialFolderId && folderMap.get(initialFolderId)?.projectId === validProj
        ? initialFolderId
        : null
    setBrowseProjectId(validProj)
    setBrowseFolderId(validFolder)
    setTarget({ projectId: validProj, folderId: validFolder })
    setQuery('')
    setCreatingFolder(false)
    setNewFolderName('')
    setCreatingBusy(false)
    setSubmitting(false)
  }, [open, initialProjectId, initialFolderId, projectMap, folderMap])

  useEffect(() => {
    if (creatingFolder) {
      setTimeout(() => newFolderInputRef.current?.focus(), 20)
    }
  }, [creatingFolder])

  const normalizedQuery = query.trim().toLowerCase()
  const isSearching = normalizedQuery.length > 0

  // Rows displayed in current view (either global fuzzy search or current directory's children)
  const rows: BrowserRow[] = useMemo(() => {
    if (isSearching) {
      const result: BrowserRow[] = []
      if ('未归类'.includes(normalizedQuery) || 'unassigned'.includes(normalizedQuery)) {
        result.push({
          key: 'unassigned',
          kind: 'unassigned',
          projectId: null,
          folderId: null,
          label: '未归类',
          paperCount: unassignedCount,
          subfolderCount: 0,
          canEnter: false
        })
      }
      for (const proj of projects) {
        if (proj.name.toLowerCase().includes(normalizedQuery)) {
          result.push({
            key: `proj:${proj.id}`,
            kind: 'project',
            projectId: proj.id,
            folderId: null,
            label: proj.name,
            color: proj.color,
            paperCount: paperCountByProject.get(proj.id) ?? 0,
            subfolderCount: directSubfolderCount.byProjectRoot.get(proj.id) ?? 0,
            canEnter: true
          })
        }
        const projFolders = foldersByProject.get(proj.id) ?? []
        for (const f of projFolders) {
          const folderPath = formatFolderPath(f.id, folderMap)
          const fullLabel = `${proj.name} / ${folderPath}`
          if (fullLabel.toLowerCase().includes(normalizedQuery)) {
            result.push({
              key: `folder:${f.id}`,
              kind: 'folder',
              projectId: proj.id,
              folderId: f.id,
              label: f.name,
              subpath: fullLabel,
              color: proj.color,
              paperCount: paperCountByFolder.get(f.id) ?? 0,
              subfolderCount: directSubfolderCount.byFolder.get(f.id) ?? 0,
              canEnter: true
            })
          }
        }
      }
      return result
    }

    // Root level: Unassigned + all projects
    if (!browseProjectId) {
      const rootRows: BrowserRow[] = [
        {
          key: 'unassigned',
          kind: 'unassigned',
          projectId: null,
          folderId: null,
          label: '未归类',
          paperCount: unassignedCount,
          subfolderCount: 0,
          canEnter: false
        }
      ]
      for (const proj of projects) {
        rootRows.push({
          key: `proj:${proj.id}`,
          kind: 'project',
          projectId: proj.id,
          folderId: null,
          label: proj.name,
          color: proj.color,
          paperCount: paperCountByProject.get(proj.id) ?? 0,
          subfolderCount: directSubfolderCount.byProjectRoot.get(proj.id) ?? 0,
          canEnter: true
        })
      }
      return rootRows
    }

    // Project or subfolder level: direct child folders
    const proj = projectMap.get(browseProjectId)
    const projFolders = foldersByProject.get(browseProjectId) ?? []
    const childFolders = projFolders.filter((f) => (f.parentId ?? null) === browseFolderId)
    return childFolders.map((f) => ({
      key: `folder:${f.id}`,
      kind: 'folder' as const,
      projectId: browseProjectId,
      folderId: f.id,
      label: f.name,
      color: proj?.color,
      paperCount: paperCountByFolder.get(f.id) ?? 0,
      subfolderCount: directSubfolderCount.byFolder.get(f.id) ?? 0,
      canEnter: true
    }))
  }, [
    isSearching,
    normalizedQuery,
    browseProjectId,
    browseFolderId,
    projects,
    projectMap,
    folderMap,
    foldersByProject,
    paperCountByProject,
    paperCountByFolder,
    unassignedCount,
    directSubfolderCount
  ])

  const breadcrumbs = useMemo(() => {
    if (!browseProjectId) return []
    return browseFolderId ? buildFolderBreadcrumb(browseFolderId, folderMap) : []
  }, [browseProjectId, browseFolderId, folderMap])

  const browseProject = browseProjectId ? projectMap.get(browseProjectId) ?? null : null

  const targetDisplayLabel = useMemo(() => {
    if (!target.projectId) return '未归类'
    const proj = projectMap.get(target.projectId)
    const projName = proj?.name ?? '研究项目'
    if (!target.folderId) return projName
    const pathLabel = formatFolderPath(target.folderId, folderMap)
    return pathLabel ? `${projName} / ${pathLabel}` : projName
  }, [target, projectMap, folderMap])

  const isRowSelected = (row: BrowserRow): boolean =>
    row.projectId === target.projectId && row.folderId === target.folderId

  const handleEnterRow = (row: BrowserRow) => {
    if (!row.canEnter || !row.projectId) return
    setQuery('')
    setCreatingFolder(false)
    setBrowseProjectId(row.projectId)
    setBrowseFolderId(row.folderId)
    setTarget({ projectId: row.projectId, folderId: row.folderId })
  }

  const handleNavigateBreadcrumb = (projId: string | null, folderId: string | null) => {
    setQuery('')
    setCreatingFolder(false)
    setBrowseProjectId(projId)
    setBrowseFolderId(folderId)
    setTarget({ projectId: projId, folderId })
  }

  const handleNavigateUp = () => {
    if (!browseProjectId) return
    setCreatingFolder(false)
    if (browseFolderId) {
      const cur = folderMap.get(browseFolderId)
      const parentId = cur?.parentId ?? null
      setBrowseFolderId(parentId)
      setTarget({ projectId: browseProjectId, folderId: parentId })
    } else {
      setBrowseProjectId(null)
      setBrowseFolderId(null)
      setTarget({ projectId: browseProjectId, folderId: null })
    }
  }

  const handleConfirmMove = async () => {
    if (submitting) return
    setSubmitting(true)
    try {
      await onConfirm(target)
      onClose()
    } finally {
      setSubmitting(false)
    }
  }

  const handleCreateInlineFolder = async () => {
    if (!browseProjectId || creatingBusy) return
    const trimmed = newFolderName.trim()
    if (!trimmed) return
    setCreatingBusy(true)
    try {
      const created = await onCreateFolder(browseProjectId, browseFolderId, trimmed)
      setNewFolderName('')
      setCreatingFolder(false)
      // Automatically select the newly created folder as move target
      setTarget({ projectId: created.projectId, folderId: created.id })
    } finally {
      setCreatingBusy(false)
    }
  }

  // Full lightweight keyboard navigation (↑/↓/→/←/Enter/Esc)
  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return

      const activeEl = document.activeElement
      const inNewFolderInput = activeEl === newFolderInputRef.current
      const inSearchInput = activeEl === searchInputRef.current

      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        if (creatingFolder) {
          setCreatingFolder(false)
          setNewFolderName('')
        } else if (query) {
          setQuery('')
        } else {
          onClose()
        }
        return
      }

      if (inNewFolderInput) return

      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (rows.length === 0) return
        e.preventDefault()
        const curIdx = rows.findIndex(isRowSelected)
        const nextIdx =
          e.key === 'ArrowDown'
            ? curIdx < 0
              ? 0
              : (curIdx + 1) % rows.length
            : curIdx < 0
              ? rows.length - 1
              : (curIdx - 1 + rows.length) % rows.length
        const nextRow = rows[nextIdx]
        setTarget({ projectId: nextRow.projectId, folderId: nextRow.folderId })
        rowRefs.current.get(nextRow.key)?.scrollIntoView({ block: 'nearest' })
        return
      }

      if (e.key === 'ArrowRight' && !inSearchInput && !isSearching) {
        const selectedRow = rows.find(isRowSelected)
        if (selectedRow?.canEnter) {
          e.preventDefault()
          handleEnterRow(selectedRow)
        }
        return
      }

      if (e.key === 'ArrowLeft' && !inSearchInput && !isSearching) {
        if (browseProjectId) {
          e.preventDefault()
          handleNavigateUp()
        }
        return
      }

      if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault()
        void handleConfirmMove()
      }
    }

    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [
    open,
    rows,
    target,
    browseProjectId,
    browseFolderId,
    creatingFolder,
    query,
    isSearching,
    submitting
  ])

  if (!open) return null

  return createPortal(
    <div
      onClick={(e) => {
        e.stopPropagation()
        onClose()
      }}
      className="apple-backdrop fixed inset-0 z-[60] flex items-center justify-center p-4 pt-12"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="移动文献到目标位置"
        onClick={(e) => e.stopPropagation()}
        className="apple-sheet flex max-h-[78vh] w-full max-w-[500px] flex-col overflow-hidden rounded-[22px] text-apple-primary"
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-apple-separator px-5 py-3.5">
          <div className="flex items-center gap-2">
            <FolderInput className="h-4 w-4 text-apple-accent-text" />
            <h3 className="text-[14.5px] font-semibold tracking-[-0.015em]">
              移动 {selectedCount} 篇文献到…
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭移动窗口"
            className="apple-btn-ghost flex h-7 w-7 items-center justify-center rounded-full text-apple-label-secondary"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Search + Breadcrumbs */}
        <div className="shrink-0 space-y-2.5 border-b border-apple-separator bg-apple-window/45 px-4 py-3">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-apple-label-tertiary" />
            <input
              ref={searchInputRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索任意研究项目或子文件夹..."
              className="apple-input h-8 w-full rounded-full pl-8 pr-7 text-[12.5px]"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                aria-label="清空搜索"
                className="absolute right-2 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded-full text-apple-label-tertiary hover:bg-apple-hover hover:text-apple-primary"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>

          {!isSearching && (
            <div className="flex flex-wrap items-center gap-1 text-[12px]">
              <button
                type="button"
                onClick={() => handleNavigateBreadcrumb(null, null)}
                className={`rounded-md px-1.5 py-0.5 transition ${
                  !browseProjectId
                    ? 'font-semibold text-apple-primary'
                    : 'text-apple-label-secondary hover:bg-apple-hover hover:text-apple-primary'
                }`}
              >
                全部位置
              </button>
              {browseProject && (
                <>
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-apple-label-tertiary" />
                  <button
                    type="button"
                    onClick={() => handleNavigateBreadcrumb(browseProject.id, null)}
                    className={`flex max-w-[160px] items-center gap-1.5 truncate rounded-md px-1.5 py-0.5 transition ${
                      !browseFolderId
                        ? 'font-semibold text-apple-primary'
                        : 'text-apple-label-secondary hover:bg-apple-hover hover:text-apple-primary'
                    }`}
                  >
                    <span
                      style={{ backgroundColor: browseProject.color }}
                      className="h-2 w-2 shrink-0 rounded-full"
                    />
                    <span className="truncate">{browseProject.name}</span>
                  </button>
                </>
              )}
              {breadcrumbs.map((crumb, idx) => {
                const isLast = idx === breadcrumbs.length - 1
                return (
                  <React.Fragment key={crumb.id}>
                    <ChevronRight className="h-3.5 w-3.5 shrink-0 text-apple-label-tertiary" />
                    <button
                      type="button"
                      onClick={() => handleNavigateBreadcrumb(browseProjectId, crumb.id)}
                      className={`max-w-[140px] truncate rounded-md px-1.5 py-0.5 transition ${
                        isLast
                          ? 'font-semibold text-apple-primary'
                          : 'text-apple-label-secondary hover:bg-apple-hover hover:text-apple-primary'
                      }`}
                    >
                      {crumb.name}
                    </button>
                  </React.Fragment>
                )
              })}
            </div>
          )}
        </div>

        {/* Directory List */}
        <div className="min-h-0 flex-1 overflow-y-auto px-2.5 py-2">
          {rows.length === 0 ? (
            <div className="flex h-full min-h-[160px] flex-col items-center justify-center px-4 text-center text-[12.5px] text-apple-label-tertiary">
              {isSearching
                ? '没有找到匹配的研究项目或文件夹'
                : browseProjectId
                  ? '当前目录下暂无子文件夹，可直接点下方「移动到此处」或新建子文件夹'
                  : '暂无研究项目'}
            </div>
          ) : (
            <div className="space-y-0.5">
              {rows.map((row) => {
                const selected = isRowSelected(row)
                return (
                  <div
                    key={row.key}
                    ref={(el) => {
                      if (el) rowRefs.current.set(row.key, el)
                      else rowRefs.current.delete(row.key)
                    }}
                    onClick={() =>
                      setTarget({ projectId: row.projectId, folderId: row.folderId })
                    }
                    onDoubleClick={() => {
                      if (row.canEnter) handleEnterRow(row)
                    }}
                    className={`group flex cursor-pointer items-center justify-between gap-2 rounded-xl px-2.5 py-2 transition ${
                      selected
                        ? 'bg-apple-accent-soft text-apple-accent-text'
                        : 'text-apple-primary hover:bg-apple-hover'
                    }`}
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2.5">
                      {row.kind === 'unassigned' ? (
                        <Inbox className="h-4 w-4 shrink-0 text-apple-label-secondary" />
                      ) : row.kind === 'project' ? (
                        <span
                          style={{ backgroundColor: row.color || '#007AFF' }}
                          className="h-2.5 w-2.5 shrink-0 rounded-full"
                        />
                      ) : (
                        <Folder
                          className={`h-4 w-4 shrink-0 ${
                            selected ? 'text-apple-accent-text' : 'text-apple-label-secondary'
                          }`}
                        />
                      )}

                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-[13px] font-medium">{row.label}</span>
                          {selected && <Check className="h-3.5 w-3.5 shrink-0" />}
                        </div>
                        {row.subpath && (
                          <div className="truncate text-[11px] text-apple-label-tertiary">
                            {row.subpath}
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      <span className="font-mono text-[11px] tabular-nums text-apple-label-tertiary">
                        {row.paperCount} 篇
                        {row.subfolderCount > 0 ? ` · ${row.subfolderCount} 夹` : ''}
                      </span>
                      {row.canEnter && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            handleEnterRow(row)
                          }}
                          aria-label={`进入 ${row.label}`}
                          title="进入查看子文件夹"
                          className="flex h-6 w-6 items-center justify-center rounded-full text-apple-label-tertiary transition hover:bg-apple-fill-tertiary hover:text-apple-primary"
                        >
                          <ChevronRight className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          )}

          {/* Inline New Folder inside current project/folder */}
          {!isSearching && browseProjectId && (
            <div className="mt-2 border-t border-apple-separator/70 pt-2">
              {creatingFolder ? (
                <div className="flex items-center gap-1.5 px-1">
                  <input
                    ref={newFolderInputRef}
                    value={newFolderName}
                    onChange={(e) => setNewFolderName(e.target.value)}
                    onKeyDown={(e) => {
                      if (isImeComposing(e)) return
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        e.stopPropagation()
                        void handleCreateInlineFolder()
                      } else if (e.key === 'Escape') {
                        e.preventDefault()
                        e.stopPropagation()
                        setCreatingFolder(false)
                        setNewFolderName('')
                      }
                    }}
                    placeholder="输入新文件夹名称..."
                    className="apple-input h-8 flex-1 rounded-xl px-2.5 text-[12.5px]"
                  />
                  <button
                    type="button"
                    disabled={!newFolderName.trim() || creatingBusy}
                    onClick={() => void handleCreateInlineFolder()}
                    className="apple-btn-primary h-8 rounded-full px-3 text-[12px] font-medium disabled:opacity-45"
                  >
                    创建
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setCreatingFolder(false)
                      setNewFolderName('')
                    }}
                    className="apple-btn-ghost h-8 rounded-full px-2.5 text-[12px]"
                  >
                    取消
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setCreatingFolder(true)}
                  className="apple-source-row flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-[12.5px] font-medium text-apple-accent-text"
                >
                  <FolderPlus className="h-3.5 w-3.5" />
                  <span>在当前位置新建文件夹</span>
                </button>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="shrink-0 space-y-2.5 border-t border-apple-separator bg-apple-window/45 px-4 py-3">
          <div className="flex min-w-0 items-start gap-1.5 text-[12px] leading-snug text-apple-label-secondary">
            <span className="shrink-0 text-apple-label-tertiary">目标：</span>
            <span
              title={targetDisplayLabel}
              className="line-clamp-2 min-w-0 flex-1 break-words font-medium text-apple-primary"
            >
              {targetDisplayLabel}
            </span>
          </div>
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              className="apple-btn-secondary h-8 rounded-full px-3.5 text-[12.5px] font-medium"
            >
              取消
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={() => void handleConfirmMove()}
              className="apple-btn-primary h-8 rounded-full px-4 text-[12.5px] font-medium disabled:opacity-50"
            >
              {submitting ? '移动中...' : '移动到此处'}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  )
}
