import { describe, expect, it } from 'vitest'
import type { ProjectFolderRecord } from '@shared/types'
import {
  buildFlattenedProjectFolders,
  buildFolderBreadcrumb,
  buildFolderMap,
  collectDescendantFolderIds,
  computeLibraryPaperCounts,
  formatFolderPath,
  resolveHeaderPaperCount
} from '@shared/folder-tree'

function makeFolder(
  id: string,
  projectId: string,
  name: string,
  parentId: string | null = null,
  sortOrder = 0
): ProjectFolderRecord {
  return {
    id,
    projectId,
    parentId,
    name,
    sortOrder,
    createdAt: 1000 + sortOrder,
    updatedAt: 1000 + sortOrder
  }
}

describe('folder-tree helpers', () => {
  const folders: ProjectFolderRecord[] = [
    makeFolder('f1', 'p1', 'Attention', null, 0),
    makeFolder('f2', 'p1', 'KV Cache', 'f1', 0),
    makeFolder('f3', 'p1', 'Quantization', 'f2', 0),
    makeFolder('f4', 'p1', 'Sparse', 'f1', 1),
    makeFolder('f5', 'p1', 'Benchmarks', null, 1),
    makeFolder('f6', 'p2', 'Other Project Folder', null, 0)
  ]

  it('builds breadcrumbs and formatted path cleanly', () => {
    const map = buildFolderMap(folders)
    const chain = buildFolderBreadcrumb('f3', map)
    expect(chain.map((f) => f.id)).toEqual(['f1', 'f2', 'f3'])
    expect(formatFolderPath('f3', map)).toBe('Attention / KV Cache / Quantization')
    expect(formatFolderPath(null, map)).toBe('')
  })

  it('collects all descendant folder IDs including root', () => {
    const set = collectDescendantFolderIds('f1', folders)
    expect(Array.from(set).sort()).toEqual(['f1', 'f2', 'f3', 'f4'])
  })

  it('flattens a project folder tree in DFS order with depth and path labels', () => {
    const flat = buildFlattenedProjectFolders('p1', folders)
    expect(flat.map((e) => ({ id: e.folder.id, depth: e.depth, path: e.pathLabel }))).toEqual([
      { id: 'f1', depth: 0, path: 'Attention' },
      { id: 'f2', depth: 1, path: 'Attention / KV Cache' },
      { id: 'f3', depth: 2, path: 'Attention / KV Cache / Quantization' },
      { id: 'f4', depth: 1, path: 'Attention / Sparse' },
      { id: 'f5', depth: 0, path: 'Benchmarks' }
    ])
  })

  it('recursively counts project and nested subfolder papers for the header and guards cross-project stale folderIds', () => {
    // Project p1 has 0 direct root papers: all 4 papers sit inside nested subfolders (f2, f3, f4, f5)
    // Project p2 has 1 paper with a stale cross-project folderId ('f1' belongs to p1, not p2)
    // Plus 1 unassigned paper
    const papers = [
      { projectId: 'p1', folderId: 'f2' },
      { projectId: 'p1', folderId: 'f3' },
      { projectId: 'p1', folderId: 'f4' },
      { projectId: 'p1', folderId: 'f5' },
      { projectId: 'p2', folderId: 'f1' },
      { projectId: null, folderId: null }
    ]
    const validProjects = new Set(['p1', 'p2'])
    const counts = computeLibraryPaperCounts(papers, validProjects, folders)

    expect(counts.total).toBe(6)
    expect(counts.unassigned).toBe(1)
    expect(counts.byProject.get('p1')).toBe(4)
    expect(counts.byProject.get('p2')).toBe(1)
    // f1 has 0 direct papers, but f2 (1) + f3 (1) + f4 (1) = 3 recursive papers (and MUST NOT count p2's stale paper!)
    expect(counts.directByFolder.get('f1') ?? 0).toBe(0)
    expect(counts.recursiveByFolder.get('f1')).toBe(3)
    expect(counts.recursiveByFolder.get('f2')).toBe(2)
    expect(counts.recursiveByFolder.get('f3')).toBe(1)
    expect(counts.recursiveByFolder.get('f5')).toBe(1)

    // Header on p1 root in default 'directory' mode (filteredCount=0 direct root papers) must show recursive 4
    expect(
      resolveHeaderPaperCount({
        activeProjectFilter: 'p1',
        activeProjectId: 'p1',
        activeFolderId: null,
        isSearching: false,
        filteredCount: 0,
        counts
      })
    ).toBe(4)

    // Header on parent folder f1 (filteredCount=0 direct papers) must show recursive 3
    expect(
      resolveHeaderPaperCount({
        activeProjectFilter: 'p1',
        activeProjectId: 'p1',
        activeFolderId: 'f1',
        isSearching: false,
        filteredCount: 0,
        counts
      })
    ).toBe(3)

    // When searching, header count switches to exact search match count
    expect(
      resolveHeaderPaperCount({
        activeProjectFilter: 'p1',
        activeProjectId: 'p1',
        activeFolderId: 'f1',
        isSearching: true,
        filteredCount: 2,
        counts
      })
    ).toBe(2)

    // All & unassigned views
    expect(
      resolveHeaderPaperCount({
        activeProjectFilter: 'all',
        activeProjectId: null,
        activeFolderId: null,
        isSearching: false,
        filteredCount: 6,
        counts
      })
    ).toBe(6)
    expect(
      resolveHeaderPaperCount({
        activeProjectFilter: 'unassigned',
        activeProjectId: null,
        activeFolderId: null,
        isSearching: false,
        filteredCount: 1,
        counts
      })
    ).toBe(1)
  })
})
