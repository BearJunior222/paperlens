import type { ShortcutMap } from './shortcuts'

export type PaperSourceType = 'local' | 'arxiv' | 'doi'

export type SelectionType = 'text' | 'region' | 'chat'

export type ContentKind =
  | 'formula'
  | 'figure'
  | 'algorithm'
  | 'table'
  | 'concept'
  | 'general'

export type BreakdownDepth =
  | 'intuitive'
  | 'technical'
  | 'implementation'
  | 'critical'
  | 'associate'

export interface NormalizedRect {
  x: number
  y: number
  w: number
  h: number
}

export interface OutlineNode {
  title: string
  pageNumber: number | null
  level: number
}

export interface NotationItem {
  symbol: string
  meaning: string
  dimension?: string
  firstPage?: number
  notes?: string
  source?: 'auto' | 'manual'
}

export interface SectionSummary {
  title: string
  pageNumber: number | null
  level: number
  summary: string
  keyPoints: string[]
}

export interface MindMapNode {
  id: string
  label: string
  note?: string
  pageNumber?: number | null
  children?: MindMapNode[]
}

export interface PaperDigest {
  tldr: string
  problem: string
  method: string
  keyContributions: string[]
  experiments: string[]
  limitations: string[]
  mindMap: MindMapNode
  generatedAt: number
  modelUsed?: string
}

export type DiscoverySort = 'relevance' | 'recent' | 'citations'

export interface DiscoveryPaperItem {
  key: string
  title: string
  authors: string[]
  year: number | null
  venue: string | null
  citationCount: number | null
  abstract: string
  arxivId: string | null
  doi: string | null
  pdfUrl: string | null
  landingUrl: string | null
  sources: Array<'arxiv' | 'openalex'>
  existingPaperId?: string | null
}

export interface DiscoverySearchInput {
  query: string
  sort: DiscoverySort
  onlyOpenPdf?: boolean
}

export interface DiscoverySearchResult {
  items: DiscoveryPaperItem[]
  warnings: string[]
}

export interface LibrarySearchMatch {
  paperId: string
  matchType: 'title' | 'author' | 'abstract' | 'digest' | 'fulltext' | 'note'
  pageNumber?: number | null
  snippet?: string
}

export interface LocalSimilarPaperItem {
  paperId: string
  title: string
  authors: string[]
  projectId: string | null
  sourceType: PaperSourceType
  sourceId: string | null
  score: number
  sharedKeywords: string[]
  reasons: string[]
}

export interface RelatedPapersResult {
  matchedWorkTitle: string | null
  localSimilar: LocalSimilarPaperItem[]
  citedBy: DiscoveryPaperItem[]
  related: DiscoveryPaperItem[]
  references: DiscoveryPaperItem[]
  warnings: string[]
}

export interface ProjectRecord {
  id: string
  name: string
  description: string
  color: string
  readerPersona: string
  createdAt: number
  updatedAt: number
}

export interface SaveProjectInput {
  id?: string
  name: string
  description?: string
  color?: string
  readerPersona?: string
}

export interface ProjectFolderRecord {
  id: string
  projectId: string
  parentId: string | null
  name: string
  sortOrder: number
  createdAt: number
  updatedAt: number
}

export interface SaveProjectFolderInput {
  id?: string
  projectId: string
  parentId?: string | null
  name: string
}

export interface PaperRecord {
  id: string
  projectId: string | null
  folderId: string | null
  title: string
  authors: string[]
  abstract: string
  sourceType: PaperSourceType
  sourceId: string | null
  filePath: string
  pageCount: number
  lastReadPage: number
  tags: string[]
  outline: OutlineNode[]
  sectionSummaries: SectionSummary[]
  digest: PaperDigest | null
  notations: NotationItem[]
  readerPersona: string
  lastReadAt: number | null
  createdAt: number
  updatedAt: number
}

export interface ThreadAttachment {
  id: string
  threadId: string
  paperId: string
  messageId?: string | null
  pageNumber: number
  selectionType: 'text' | 'region'
  selectedText: string
  imagePath: string | null
  imageDataUrl?: string | null
  rects: NormalizedRect[]
  label: string
  createdAt: number
}

export interface AddAttachmentInput {
  threadId: string
  paperId: string
  pageNumber: number
  selectionType: 'text' | 'region'
  selectedText: string
  imageDataUrl?: string | null
  rects: NormalizedRect[]
  label?: string
}

export type SettingsTabId = 'general' | 'models' | 'persona' | 'shortcuts' | 'plugins'

export const SETTINGS_TAB_OPTIONS: Array<{ id: SettingsTabId; label: string }> = [
  { id: 'general', label: '通用' },
  { id: 'models', label: 'AI 模型配置' },
  { id: 'persona', label: '偏好提示词' },
  { id: 'shortcuts', label: '快捷键' },
  { id: 'plugins', label: '插件' }
]

export interface ExtensionInfo {
  id: string
  name: string
  version: string
  description: string
  dirPath: string
  enabled: boolean
}

export interface BabelDocPluginConfig {
  executablePath: string
  baseUrl: string
  apiKey: string
  model: string
  langIn: string
  langOut: string
  qps: number
  customSystemPrompt: string
  disableRichText: boolean
  autoExtractGlossary: boolean
}

export interface BabelDocCheckResult {
  available: boolean
  pythonPath?: string
  runtimeDir?: string
  version?: string
  error?: string
}

export interface BabelDocProgressEvent {
  jobId: string
  title: string
  stage: 'queued' | 'downloading' | 'translating' | 'importing' | 'done' | 'error' | 'canceled'
  message: string
  percent?: number
  queueIndex: number
  queueTotal: number
  paperId?: string
}

export interface BabelDocEnqueueResult {
  canceled?: boolean
  queuedCount: number
  skippedDuplicates: Array<{ title: string; existingPaperId: string }>
}

export interface DiscoveryTranslateConfig {
  autoTranslate: boolean
  modelProfileId: string | null
}

export interface DiscoveryTranslateInputItem {
  key: string
  title: string
  abstract: string
}

export interface DiscoveryTranslationEntry {
  key: string
  titleZh: string
  abstractZh: string
}

export interface ChatOutlineEntry {
  messageId: string
  index: number
  kind: 'initial' | 'followup'
  title: string
}

export interface BuildChatOutlineInput {
  threadId: string
  threadTitle: string
  contentKind: ContentKind
  selectedText: string
}

export const DEFAULT_FOLLOWUP_SUGGESTIONS_ENABLED = true
export const DEFAULT_FOLLOWUP_RETENTION_COUNT = 3
export const MIN_FOLLOWUP_RETENTION_COUNT = 1
export const MAX_FOLLOWUP_RETENTION_COUNT = 10

export function normalizeFollowUpRetentionCount(value: unknown): number {
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num)) return DEFAULT_FOLLOWUP_RETENTION_COUNT
  return Math.max(
    MIN_FOLLOWUP_RETENTION_COUNT,
    Math.min(MAX_FOLLOWUP_RETENTION_COUNT, Math.round(num))
  )
}

export interface AppSettings {
  readerPersona: string
  pythonPath: string
  shortcuts: ShortcutMap
  defaultSettingsTab: SettingsTabId
  enabledExtensions: Record<string, boolean>
  visionHandoffToText: boolean
  followUpSuggestionsEnabled: boolean
  followUpRetentionCount: number
}

export interface PythonEnvStatus {
  available: boolean
  pythonPath: string
  version?: string
  packages?: Record<string, boolean>
  error?: string
}

export interface PythonRunResult {
  ok: boolean
  stdout: string
  stderr: string
  exitCode: number | null
  durationMs: number
  timedOut?: boolean
  images?: string[]
}

export interface ExportMarkdownInput {
  paperId: string
  scope: 'all' | 'pinned'
}

export interface ExportMarkdownResult {
  canceled?: boolean
  filePath?: string
  exportedThreads?: number
  copiedImages?: number
}

export interface DownloadPdfResult {
  canceled?: boolean
  filePath?: string
  dirPath?: string
  savedCount?: number
  missingCount?: number
}

export type StorageCleanupCategoryId =
  | 'runtime-cache'
  | 'temp-workspace'
  | 'sqlite-vacuum'
  | 'orphaned-library'
  | 'old-backups'
  | 'discovery-cache'

export interface StorageCleanupItemDetail {
  path: string
  relativePath: string
  sizeBytes: number
  kind: 'file' | 'dir' | 'database'
}

export interface StorageCleanupCategoryReport {
  id: StorageCleanupCategoryId
  title: string
  description: string
  riskLevel: 'safe' | 'review'
  defaultSelected: boolean
  deletionMode: 'direct' | 'trash' | 'vacuum' | 'cache'
  lockedReason?: string
  itemCount: number
  totalBytes: number
  items: StorageCleanupItemDetail[]
}

export interface StorageScanReport {
  scannedAt: number
  dataRoot: string
  totalReclaimableBytes: number
  categories: StorageCleanupCategoryReport[]
}

export interface StorageCleanupExecuteInput {
  categoryIds: StorageCleanupCategoryId[]
}

export interface StorageCleanupExecuteResult {
  freedBytes: number
  removedCount: number
  trashedCount: number
  vacuumFreedBytes: number
  skippedLocked: string[]
  errors: string[]
}

export interface PaperPageBlock {
  text: string
  yRatio: number
}

export interface PaperPageIndex {
  paperId: string
  pageNumber: number
  rawText: string
  blocks: PaperPageBlock[]
}

export interface BreakdownThread {
  id: string
  paperId: string
  pageNumber: number
  selectionType: SelectionType
  selectedText: string
  imagePath: string | null
  imageDataUrl?: string | null
  rects: NormalizedRect[]
  attachments?: ThreadAttachment[]
  contentKind: ContentKind
  depthMode: BreakdownDepth
  modelProfileId?: string | null
  ocrText?: string | null
  title: string
  color: string
  pinned: boolean
  createdAt: number
  updatedAt: number
}

export interface ChatMessage {
  id: string
  paperId: string
  threadId: string | null
  scope: 'thread' | 'paper'
  role: 'user' | 'assistant'
  content: string
  quotedExcerpt: string | null
  modelUsed: string | null
  createdAt: number
}

export interface ModelProfile {
  id: string
  name: string
  baseUrl: string
  apiKey: string
  modelId: string
  supportsVision: boolean
  isDefaultText: boolean
  isDefaultVision: boolean
  createdAt: number
}

export interface SaveModelProfileInput {
  id?: string
  name: string
  baseUrl: string
  apiKey: string
  modelId: string
  supportsVision: boolean
  isDefaultText: boolean
  isDefaultVision: boolean
}

export interface CreateThreadInput {
  paperId: string
  pageNumber: number
  selectionType: SelectionType
  selectedText: string
  imageDataUrl?: string | null
  rects: NormalizedRect[]
  contentKind: ContentKind
  depthMode: BreakdownDepth
  modelProfileId?: string | null
  title?: string
  color?: string
}

export interface StartBreakdownInput {
  threadId: string
  depthMode?: BreakdownDepth
  contentKind?: ContentKind
  profileId?: string
}

export interface SendFollowUpInput {
  threadId: string
  question: string
  quotedExcerpt?: string | null
  profileId?: string
}

export interface StreamEvent {
  requestId: string
  threadId: string
  messageId?: string
  type: 'start' | 'delta' | 'done' | 'error' | 'message_updated'
  delta?: string
  content?: string
  error?: string
  modelUsed?: string
}

export interface ImportIdentifierResult {
  paper?: PaperRecord
  duplicate?: boolean
  existingPaper?: PaperRecord
  requiresLocalPdf?: boolean
  pendingMetadata?: {
    title: string
    authors: string[]
    abstract: string
    sourceType: PaperSourceType
    sourceId: string
  }
  message?: string
}

export interface LocalImportBatchResult {
  imported: PaperRecord[]
  duplicates: Array<{
    fileName: string
    existingTitle: string
    existingPaperId: string
  }>
  canceled?: boolean
  scannedPdfCount?: number
  createdFoldersCount?: number
}

export type FolderImportMode = 'flatten' | 'preserve-hierarchy'

export interface LocalPathsInspectResult {
  canceled?: boolean
  paths: string[]
  pdfCount: number
  subfolderCount: number
  hasSubfolders: boolean
}

export interface SingleImportResult {
  paper?: PaperRecord
  duplicate?: boolean
  existingPaper?: PaperRecord
  message?: string
}

export interface ContextPacket {
  paperTitle: string
  paperAbstract: string
  currentSection: string | null
  paperOutline?: string[]
  surroundingText: string
  crossReferences: Array<{ label: string; pageNumber: number; excerpt: string }>
  relatedDefinitions?: Array<{ term: string; pageNumber: number; excerpt: string }>
  relevantNotations: NotationItem[]
}

export const CONTENT_KIND_META: Record<
  ContentKind,
  { label: string; color: string; badgeBg: string; badgeText: string }
> = {
  formula: {
    label: '公式推导',
    color: '#007AFF',
    badgeBg: 'bg-apple-fill-tertiary',
    badgeText: 'text-apple-primary'
  },
  figure: {
    label: '图表/架构',
    color: '#32ADE6',
    badgeBg: 'bg-apple-fill-tertiary',
    badgeText: 'text-apple-primary'
  },
  algorithm: {
    label: '算法机制',
    color: '#34C759',
    badgeBg: 'bg-apple-fill-tertiary',
    badgeText: 'text-apple-primary'
  },
  table: {
    label: '实验表格',
    color: '#FF9500',
    badgeBg: 'bg-apple-fill-tertiary',
    badgeText: 'text-apple-primary'
  },
  concept: {
    label: '核心概念',
    color: '#AF52DE',
    badgeBg: 'bg-apple-fill-tertiary',
    badgeText: 'text-apple-primary'
  },
  general: {
    label: '正文摘录',
    color: '#8E8E93',
    badgeBg: 'bg-apple-fill-tertiary',
    badgeText: 'text-apple-primary'
  }
}

export const DEPTH_MODE_META: Record<
  BreakdownDepth,
  { label: string; shortLabel: string; description: string }
> = {
  intuitive: {
    label: '直觉入门',
    shortLabel: '直觉',
    description: '通俗类比与核心思想，快速建立心智模型'
  },
  technical: {
    label: '技术精讲',
    shortLabel: '精讲',
    description: '逐层拆解符号、维度、推导逻辑与全文联系'
  },
  implementation: {
    label: '实现复现',
    shortLabel: '复现',
    description: '模块化可运行 PyTorch 例程、关键注释与工程细节'
  },
  critical: {
    label: '审稿批判',
    shortLabel: '批判',
    description: '隐含假设、边界条件、局限与消融思考'
  },
  associate: {
    label: '技术联想',
    shortLabel: '联想',
    description: '关联上下游代表论文、核心演进脉络与平行技术路线'
  }
}
