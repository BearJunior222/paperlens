import type { ProjectFolderRecord } from './types'

export interface FlattenedFolderEntry {
  folder: ProjectFolderRecord
  depth: number
  pathLabel: string
}

export function buildFolderMap(folders: ProjectFolderRecord[]): Map<string, ProjectFolderRecord> {
  return new Map(folders.map((f) => [f.id, f]))
}

/**
 * Returns ancestor chain from top-level folder down to `folderId` (inclusive).
 */
export function buildFolderBreadcrumb(
  folderId: string | null,
  folderMap: Map<string, ProjectFolderRecord>
): ProjectFolderRecord[] {
  if (!folderId) return []
  const chain: ProjectFolderRecord[] = []
  const visited = new Set<string>()
  let cursor = folderMap.get(folderId) ?? null
  while (cursor && !visited.has(cursor.id)) {
    visited.add(cursor.id)
    chain.unshift(cursor)
    cursor = cursor.parentId ? (folderMap.get(cursor.parentId) ?? null) : null
  }
  return chain
}

export function formatFolderPath(
  folderId: string | null,
  folderMap: Map<string, ProjectFolderRecord>,
  separator = ' / '
): string {
  return buildFolderBreadcrumb(folderId, folderMap)
    .map((f) => f.name)
    .join(separator)
}

/**
 * Returns a Set containing `rootFolderId` and all of its descendant folder IDs.
 */
export function collectDescendantFolderIds(
  rootFolderId: string,
  folders: ProjectFolderRecord[]
): Set<string> {
  const childrenByParent = new Map<string, ProjectFolderRecord[]>()
  for (const f of folders) {
    if (!f.parentId) continue
    const list = childrenByParent.get(f.parentId) ?? []
    list.push(f)
    childrenByParent.set(f.parentId, list)
  }

  const result = new Set<string>([rootFolderId])
  const queue = [rootFolderId]
  while (queue.length > 0) {
    const current = queue.shift()!
    const children = childrenByParent.get(current) ?? []
    for (const child of children) {
      if (!result.has(child.id)) {
        result.add(child.id)
        queue.push(child.id)
      }
    }
  }
  return result
}

/**
 * Flattens folders of a given project in depth-first tree order for tree & select rendering.
 */
export function buildFlattenedProjectFolders(
  projectId: string,
  folders: ProjectFolderRecord[]
): FlattenedFolderEntry[] {
  const projectFolders = folders.filter((f) => f.projectId === projectId)
  const validIds = new Set(projectFolders.map((f) => f.id))
  const childrenByParent = new Map<string | null, ProjectFolderRecord[]>()

  for (const f of projectFolders) {
    const parentKey = f.parentId && validIds.has(f.parentId) ? f.parentId : null
    const list = childrenByParent.get(parentKey) ?? []
    list.push(f)
    childrenByParent.set(parentKey, list)
  }

  for (const list of childrenByParent.values()) {
    list.sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt)
  }

  const output: FlattenedFolderEntry[] = []
  const visited = new Set<string>()

  const visit = (parentId: string | null, depth: number, prefix: string[]) => {
    const siblings = childrenByParent.get(parentId) ?? []
    for (const folder of siblings) {
      if (visited.has(folder.id)) continue
      visited.add(folder.id)
      const nextPrefix = [...prefix, folder.name]
      output.push({
        folder,
        depth,
        pathLabel: nextPrefix.join(' / ')
      })
      visit(folder.id, depth + 1, nextPrefix)
    }
  }

  visit(null, 0, [])
  return output
}

export interface LibraryPaperCounts {
  total: number
  unassigned: number
  byProject: Map<string, number>
  directByFolder: Map<string, number>
  recursiveByFolder: Map<string, number>
}

export interface CountablePaperRef {
  projectId: string | null
  folderId: string | null
}

/**
 * Computes consistent library paper counts across projects and nested folder hierarchies:
 * - `byProject` includes both direct root papers and all papers inside any nested subfolder of that project;
 * - `directByFolder` validates that the paper's folder belongs to the same project;
 * - `recursiveByFolder` recursively aggregates each folder with all of its descendant subfolders.
 */
export function computeLibraryPaperCounts(
  papers: CountablePaperRef[],
  validProjectIds: ReadonlySet<string> | ReadonlyMap<string, unknown>,
  folders: ProjectFolderRecord[]
): LibraryPaperCounts {
  const folderMap = buildFolderMap(folders)
  const byProject = new Map<string, number>()
  const directByFolder = new Map<string, number>()
  let unassigned = 0

  for (const p of papers) {
    if (!p.projectId || !validProjectIds.has(p.projectId)) {
      unassigned++
    } else {
      byProject.set(p.projectId, (byProject.get(p.projectId) ?? 0) + 1)
      const folder = p.folderId ? folderMap.get(p.folderId) : undefined
      if (folder && folder.projectId === p.projectId) {
        directByFolder.set(folder.id, (directByFolder.get(folder.id) ?? 0) + 1)
      }
    }
  }

  const foldersByProject = new Map<string, ProjectFolderRecord[]>()
  for (const f of folders) {
    const list = foldersByProject.get(f.projectId) ?? []
    list.push(f)
    foldersByProject.set(f.projectId, list)
  }

  const recursiveByFolder = new Map<string, number>()
  for (const f of folders) {
    const projectFolders = foldersByProject.get(f.projectId) ?? []
    const descendants = collectDescendantFolderIds(f.id, projectFolders)
    let sum = 0
    for (const id of descendants) {
      sum += directByFolder.get(id) ?? 0
    }
    recursiveByFolder.set(f.id, sum)
  }

  return {
    total: papers.length,
    unassigned,
    byProject,
    directByFolder,
    recursiveByFolder
  }
}

/**
 * Resolves the paper count displayed beside the active project/folder title header:
 * - While searching: displays the exact matched count (`filteredCount`);
 * - Otherwise: recursively counts all papers under the active project or active folder (including all nested subfolders).
 */
export function resolveHeaderPaperCount(params: {
  activeProjectFilter: 'all' | 'unassigned' | string
  activeProjectId: string | null
  activeFolderId: string | null
  isSearching: boolean
  filteredCount: number
  counts: LibraryPaperCounts
}): number {
  const {
    activeProjectFilter,
    activeProjectId,
    activeFolderId,
    isSearching,
    filteredCount,
    counts
  } = params

  if (isSearching) {
    return filteredCount
  }
  if (activeProjectId && activeFolderId) {
    return counts.recursiveByFolder.get(activeFolderId) ?? 0
  }
  if (activeProjectId) {
    return counts.byProject.get(activeProjectId) ?? 0
  }
  if (activeProjectFilter === 'unassigned') {
    return counts.unassigned
  }
  return counts.total
}
