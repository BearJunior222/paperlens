# 诡计之神熊二大人教你读论文（PaperLens）插件开发规范

> 版本：`v1.0-draft`  
> 适用项目：`paperlens`（Electron + React + TypeScript + SQLite）  
> 插件存放目录：项目根目录 `extensions/`（打包版内置插件位于 `<安装目录>/resources/extensions/`，用户自定义插件位于 `<安装目录>/data/extensions/`）

---

## 1. 概述与状态说明

本规范定义插件的目录结构、清单格式（`manifest.json`）、生命周期、权限模型以及完整的宿主接口清单。

文中每个接口/能力均标注当前实现状态，便于同步开展插件编写与宿主运行时接入：

| 状态标记 | 含义 |
| --- | --- |
| `已实现` | 宿主当前已具备对应扫描、持久化或 `window.api` / IPC 能力，可直接对照调用或联调 |
| `规划接口` | 标准插件运行时（Plugin Runtime / SDK）约定接口，后续接入插件加载器时严格按此签名实现 |

---

## 2. 目录结构与发现规则（`已实现`）

### 2.1 存放路径
- **开发/未打包模式**：`<workspaceRoot>/extensions/<plugin-id>/`
- **打包安装模式**：
  - 内置插件：`<安装目录>/resources/extensions/<plugin-id>/`
  - 用户自定义插件：`<安装目录>/data/extensions/<plugin-id>/`

### 2.2 扫描与命名规范
由主进程 `src/main/services/extension-scanner.ts` 负责发现：
1. 宿主仅扫描 `extensions/` 下的一级子目录。
2. 以 `.` 或 `_` 开头的目录会被自动忽略（例如 `.gitkeep`、`_disabled`）。
3. 宿主优先读取插件目录下的 `manifest.json`；若不存在则回退读取 `package.json`；若两者都不存在，仍以目录名作为临时 `id` 和 `name` 展示在「设置 → 插件」中。
4. 插件启停状态统一保存在全局 SQLite `app_settings.enabledExtensions` 中（默认关闭 `false`），不随项目或单篇文献隔离。

### 2.3 推荐插件目录布局
```text
extensions/
└── my-plugin/
    ├── manifest.json          # 必填：插件元数据、入口、权限与贡献点声明
    ├── main.js                # 可选：主进程（Node/Electron）入口
    ├── renderer.js            # 可选：渲染进程（UI/阅读器）入口
    ├── assets/                # 可选：图标、样式等静态资源
    └── README.md              # 可选：插件自身使用说明
```

---

## 3. 插件清单规范（`manifest.json`）

### 3.1 完整字段定义

| 字段 | 类型 | 必填 | 状态 | 说明 |
| --- | --- | --- | --- | --- |
| `id` | `string` | 是 | `已实现` | 全局唯一标识，仅允许小写字母、数字、连字符（`/^[a-z0-9][a-z0-9-]{1,47}$/`），建议与目录名一致 |
| `name` | `string` | 是 | `已实现` | 插件展示名称（显示在「设置 → 插件」列表） |
| `version` | `string` | 是 | `已实现` | 语义化版本号（SemVer，如 `"1.0.0"`） |
| `description` | `string` | 否 | `已实现` | 一句话简介（建议不超过 60 字） |
| `author` | `string` | 否 | `规划接口` | 作者或组织名称 |
| `minAppVersion` | `string` | 否 | `规划接口` | 要求的最低宿主版本（如 `"0.1.0"`） |
| `main` | `string` | 否 | `规划接口` | 主进程入口相对路径（如 `"./main.js"`） |
| `renderer` | `string` | 否 | `规划接口` | 渲染进程入口相对路径（如 `"./renderer.js"`） |
| `permissions` | `ExtensionPermission[]` | 否 | `规划接口` | 所需宿主权限白名单（见第 7 节） |
| `contributes` | `ExtensionContributes` | 否 | `规划接口` | 声明式扩展点（视角模版、命令、快捷键、导出格式、来源解析器、设置项） |

### 3.2 `manifest.json` 示例
```json
{
  "id": "semantic-scholar-bridge",
  "name": "Semantic Scholar 关联引文",
  "version": "0.1.0",
  "description": "根据当前论文 DOI/arXiv 自动拉取高引前驱与后续工作",
  "author": "your-name",
  "minAppVersion": "0.1.0",
  "main": "./main.js",
  "renderer": "./renderer.js",
  "permissions": [
    "papers:read",
    "threads:read",
    "ai:invoke",
    "network:fetch",
    "storage:local"
  ],
  "contributes": {
    "perspectives": [
      {
        "id": "citation-graph",
        "shortLabel": "引文",
        "label": "引文脉络",
        "draftPrompt": "请结合引用关系梳理这段方法的前置依赖和后续改进。"
      }
    ],
    "commands": [
      {
        "id": "semantic-scholar-bridge.fetchRefs",
        "title": "拉取关联引文",
        "defaultShortcut": "Ctrl+Shift+R"
      }
    ]
  }
}
```

---

## 4. 插件生命周期规范（`规划接口`）

插件入口模块需导出标准生命周期钩子，宿主在启动且插件已启用、或在「设置 → 插件」中切换开关时调用：

```ts
export interface PluginModule {
  /** 插件被启用时调用；可通过 ctx.subscriptions 注册所有资源，禁用时自动释放 */
  activate(ctx: ExtensionContext): void | Promise<void>
  /** 插件被禁用或应用退出前调用，负责清理定时任务、监听器与子进程 */
  deactivate?(): void | Promise<void>
}

export interface Disposable {
  dispose(): void
}

export interface ExtensionContext {
  readonly manifest: ExtensionManifest
  readonly extensionPath: string
  readonly subscriptions: Disposable[]
  readonly api: PluginHostAPI
}
```

**生命周期要求**：
- 所有通过 `ctx.api.*` 注册的命令、按钮、视角模版、钩子均返回 `Disposable`，必须推入 `ctx.subscriptions`。
- 当用户在「设置 → 插件」关闭开关时，宿主立即释放 `subscriptions` 并调用 `deactivate()`，不得残留内存监听或后台进程。
- 插件异常必须被宿主隔离捕获，不能导致主阅读器崩溃或白屏。

---

## 5. 宿主现有 IPC / `window.api` 接口清单（`已实现`）

以下为项目当前已在 `src/main/ipc/handlers.ts` 与 `src/preload/index.ts` 中完整实现的真实接口，也是插件宿主 API 的底层能力来源。

### 5.1 项目管理（`window.api.projects`）

| 方法 | IPC Channel | 参数 | 返回值 | 说明 |
| --- | --- | --- | --- | --- |
| `projects.list()` | `projects:list` | 无 | `Promise<ProjectRecord[]>` | 获取全部研究项目 |
| `projects.save(input)` | `projects:save` | `SaveProjectInput` | `Promise<ProjectRecord>` | 新建或更新项目（含项目级偏好提示词） |
| `projects.delete(projectId)` | `projects:delete` | `projectId: string` | `Promise<boolean>` | 删除项目（原文献保留在未归类） |

### 5.2 文献与索引（`window.api.papers`）

| 方法 | IPC Channel | 参数 | 返回值 | 说明 |
| --- | --- | --- | --- | --- |
| `papers.list()` | `papers:list` | 无 | `Promise<PaperRecord[]>` | 获取全部文献记录 |
| `papers.get(paperId)` | `papers:get` | `paperId: string` | `Promise<PaperRecord \| null>` | 按 ID 获取单篇文献详情 |
| `papers.openLocalDialog(projectId?)` | `papers:open-local-dialog` | `projectId?: string \| null` | `Promise<PaperRecord[]>` | 弹出文件选择框导入本地 PDF |
| `papers.importBuffer(fileName, data, projectId?)` | `papers:import-buffer` | `fileName: string, data: Uint8Array, projectId?: string \| null` | `Promise<PaperRecord>` | 从二进制缓冲区导入 PDF |
| `papers.importIdentifier(identifier, projectId?)` | `papers:import-identifier` | `identifier: string, projectId?: string \| null` | `Promise<ImportIdentifierResult>` | 通过 arXiv ID / DOI / URL 导入文献 |
| `papers.attachLocalForMeta(meta)` | `papers:attach-local-for-meta` | 元数据对象（title/authors/abstract/sourceType/sourceId/projectId） | `Promise<PaperRecord \| null>` | 为已有元数据关联本地 PDF |
| `papers.readPdf(paperId)` | `papers:read-pdf` | `paperId: string` | `Promise<Uint8Array>` | 读取文献原始 PDF 字节流 |
| `papers.updateMeta(paperId, patch)` | `papers:update-meta` | `paperId: string, patch: Partial<PaperMetaPatch>` | `Promise<PaperRecord \| null>` | 更新标题、标签、目录、符号表、最后阅读页、文献级偏好提示词等 |
| `papers.analyzeStructure(paperId)` | `papers:analyze-structure` | `paperId: string` | `Promise<PaperRecord>` | 执行轻量化全文结构分析（章节要点 + 符号表） |
| `papers.exportMarkdown(input)` | `papers:export-markdown` | `{ paperId: string; scope: 'all' \| 'pinned' }` | `Promise<ExportMarkdownResult>` | 导出 Obsidian Markdown 及截图资源目录 |
| `papers.showInFolder(filePath)` | `shell:show-in-folder` | `filePath: string` | `Promise<boolean>` | 在系统资源管理器中定位文件 |
| `papers.delete(paperId)` | `papers:delete` | `paperId: string` | `Promise<boolean>` | 删除文献及其关联资源 |
| `papers.hasIndex(paperId)` | `papers:has-index` | `paperId: string` | `Promise<boolean>` | 检查文献全文文本索引是否已建立 |
| `papers.getPages(paperId)` | `papers:get-pages` | `paperId: string` | `Promise<PaperPageIndex[]>` | 获取按页存储的规范化文本与阅读顺序块 |
| `papers.saveIndex(payload)` | `papers:save-index` | `{ paperId, pageCount, outline, pages }` | `Promise<PaperRecord \| null>` | 写入/刷新文献全文索引与内置目录 |

### 5.3 选区线程与多锚点附件（`window.api.threads`）

| 方法 | IPC Channel | 参数 | 返回值 | 说明 |
| --- | --- | --- | --- | --- |
| `threads.list(paperId)` | `threads:list` | `paperId: string` | `Promise<BreakdownThread[]>` | 获取指定文献的全部拆解线程（含附件与图片 DataURL） |
| `threads.create(input)` | `threads:create` | `CreateThreadInput` | `Promise<BreakdownThread>` | 创建文本或框选截图锚点线程 |
| `threads.update(threadId, patch)` | `threads:update` | `threadId: string, patch` | `Promise<BreakdownThread \| null>` | 更新线程标题、类型、视角深度、收藏态、颜色 |
| `threads.delete(threadId)` | `threads:delete` | `threadId: string` | `Promise<boolean>` | 删除线程及其消息和附件 |
| `threads.messages(threadId)` | `threads:messages` | `threadId: string` | `Promise<ChatMessage[]>` | 获取线程下的完整对话消息列表 |
| `threads.addAttachment(input)` | `threads:add-attachment` | `AddAttachmentInput` | `Promise<ThreadAttachment>` | 为线程追加跨页文本或框选截图参考锚点 |
| `threads.deleteAttachment(attachmentId)` | `threads:delete-attachment` | `attachmentId: string` | `Promise<boolean>` | 删除线程附件 |

### 5.4 AI 拆解与追问流（`window.api.ai`）

| 方法 | IPC Channel | 参数 | 返回值 | 说明 |
| --- | --- | --- | --- | --- |
| `ai.startBreakdown(input)` | `ai:start-breakdown` | `StartBreakdownInput` | `Promise<{ requestId: string }>` | 发起或重跑选区上下文拆解（自动组装全文上下文与三层偏好提示词） |
| `ai.sendFollowUp(input)` | `ai:send-followup` | `SendFollowUpInput` | `Promise<{ requestId: string }>` | 在线程内发起追问（支持 `quotedExcerpt` 引用分支） |
| `ai.abort(requestId)` | `ai:abort` | `requestId: string` | `Promise<boolean>` | 中止进行中的流式生成 |
| `ai.onStream(callback)` | `ai:stream` (事件) | `(event: StreamEvent) => void` | `() => void`（取消监听） | 订阅流式输出事件（`start` / `delta` / `done` / `error`） |

### 5.5 本地 Python / PyTorch 验算（`window.api.python`）

| 方法 | IPC Channel | 参数 | 返回值 | 说明 |
| --- | --- | --- | --- | --- |
| `python.check(pythonPath?)` | `python:check` | `pythonPath?: string` | `Promise<PythonEnvStatus>` | 检测 Python 版本及 `torch` / `numpy` / `sympy` 可用性 |
| `python.run(code)` | `python:run` | `code: string` | `Promise<PythonRunResult>` | 在本地沙箱目录执行 Python 验算代码并返回 stdout/stderr/耗时 |

### 5.6 模型配置、全局设置与插件管理（`window.api.models / settings / extensions`）

| 方法 | IPC Channel | 参数 | 返回值 | 说明 |
| --- | --- | --- | --- | --- |
| `models.list()` | `models:list` | 无 | `Promise<ModelProfile[]>` | 获取已配置的模型列表（插件调用层须脱敏 `apiKey`） |
| `models.save(input)` | `models:save` | `SaveModelProfileInput` | `Promise<ModelProfile>` | 新增或更新模型配置 |
| `models.delete(id)` | `models:delete` | `id: string` | `Promise<boolean>` | 删除模型配置 |
| `models.test(profile)` | `models:test` | `{ baseUrl, apiKey, modelId }` | `Promise<{ ok, latencyMs, message }>` | 测试模型连通性 |
| `settings.get()` | `settings:get` | 无 | `Promise<AppSettings>` | 读取全局设置（含 `defaultSettingsTab`、`pythonPath`、`shortcuts`、`enabledExtensions`） |
| `settings.save(patch)` | `settings:save` | `Partial<AppSettings>` | `Promise<AppSettings>` | 保存全局设置 |
| `extensions.list()` | `extensions:list` | 无 | `Promise<ExtensionInfo[]>` | 扫描 `extensions/` 并合并启停状态 |
| `extensions.toggle(id, enabled)` | `extensions:toggle` | `{ id: string; enabled: boolean }` | `Promise<ExtensionInfo[]>` | 切换指定插件开关并持久化 |
| `extensions.openDir()` | `extensions:open-dir` | 无 | `Promise<boolean>` | 在系统文件管理器中打开 `extensions/` 目录 |

---

## 6. 插件运行时扩展接口清单（`PluginHostAPI` · `规划接口`）

宿主向插件注入受权限控制的 `ctx.api: PluginHostAPI`，按能力域划分为 6 组接口：

### 6.1 阅读器与选区接口（`ctx.api.reader`）

| 接口 | 签名 | 所需权限 | 说明 |
| --- | --- | --- | --- |
| `getActivePaper` | `() => PaperRecord \| null` | `papers:read` | 获取当前打开的论文元数据 |
| `getCurrentPage` | `() => number` | `papers:read` | 获取当前可视主页码（1-based） |
| `getPageTexts` | `(paperId: string) => Promise<PaperPageIndex[]>` | `papers:read` | 读取按阅读顺序索引后的每页文本 |
| `jumpToPage` | `(pageNumber: number, threadId?: string) => void` | `reader:control` | 平滑跳转至指定页码或锚点线程 |
| `registerSelectionAction` | `(action: SelectionActionSpec) => Disposable` | `ui:reader` | 在文本/框选浮窗中追加自定义操作按钮（如“查术语”“转 BibTeX”） |
| `registerPageOverlay` | `(provider: PageOverlayProvider) => Disposable` | `ui:reader` | 在 PDF 页面指定归一化矩形区域渲染自定义高亮/徽章 |
| `onDidChangePaper` | `(cb: (paper: PaperRecord \| null) => void) => Disposable` | `papers:read` | 监听切换或关闭论文事件 |
| `onDidChangeSelection` | `(cb: (sel: SelectionSnapshot \| null) => void) => Disposable` | `papers:read` | 监听用户文本选区或框选事件 |

```ts
export interface SelectionActionSpec {
  id: string
  label: string
  icon?: string
  supports: Array<'text' | 'region'>
  onClick: (selection: {
    paperId: string
    pageNumber: number
    selectionType: 'text' | 'region'
    selectedText: string
    imageDataUrl?: string | null
    rects: NormalizedRect[]
  }) => void | Promise<void>
}
```

### 6.2 AI 拆解与视角模版接口（`ctx.api.ai`）

| 接口 | 签名 | 所需权限 | 说明 |
| --- | --- | --- | --- |
| `registerPerspective` | `(spec: PerspectiveTemplateSpec) => Disposable` | `ui:companion` | 在右侧栏追加自定义视角按钮（与「直觉/精讲/复现/批判/联想」并列；默认点击预填追问框，不直接消耗 Token） |
| `registerPromptHook` | `(hook: PromptTransformHook) => Disposable` | `ai:hook` | 在拆解或追问发送前注入补充上下文或后置格式化响应 |
| `complete` | `(req: PluginLLMRequest) => Promise<PluginLLMResponse>` | `ai:invoke` | 使用宿主当前默认文本/视觉模型发起单次或流式请求（**不向插件暴露用户原始 API Key**） |

```ts
export interface PerspectiveTemplateSpec {
  id: string
  shortLabel: string        // 按钮短标签（2-3字，如 "引文" / "对照"）
  label: string             // 完整名称
  draftPrompt: string       // 点击后预填至底部追问输入框的提示词
  systemInstruction?: string
}

export interface PluginLLMRequest {
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>
  requireVision?: boolean
  imageDataUrl?: string
  onDelta?: (chunk: string) => void
  signal?: AbortSignal
}
```

### 6.3 文献库与导入导出接口（`ctx.api.library`）

| 接口 | 签名 | 所需权限 | 说明 |
| --- | --- | --- | --- |
| `listPapers` | `() => Promise<PaperRecord[]>` | `papers:read` | 列出本地文献库全部论文 |
| `listProjects` | `() => Promise<ProjectRecord[]>` | `papers:read` | 列出全部项目 |
| `listThreads` | `(paperId: string) => Promise<BreakdownThread[]>` | `threads:read` | 读取指定论文的全部拆解线程 |
| `listMessages` | `(threadId: string) => Promise<ChatMessage[]>` | `threads:read` | 读取线程对话记录 |
| `updatePaperTags` | `(paperId: string, tags: string[]) => Promise<void>` | `papers:write` | 增删论文标签 |
| `updatePaperNotations` | `(paperId: string, notations: NotationItem[]) => Promise<void>` | `papers:write` | 补充论文符号表条目 |
| `registerSourceResolver` | `(resolver: PaperSourceResolver) => Disposable` | `library:import` | 扩展标识导入能力（如 OpenReview、ACL Anthology、Semantic Scholar、Zotero） |
| `registerExporter` | `(exporter: PaperExporterSpec) => Disposable` | `library:export` | 在导出菜单增加自定义导出格式（如 BibTeX、LaTeX、Anki、Notion） |
| `onDidImportPaper` | `(cb: (paper: PaperRecord) => void) => Disposable` | `papers:read` | 监听新论文导入完成事件 |

### 6.4 界面与命令接口（`ctx.api.ui`）

| 接口 | 签名 | 所需权限 | 说明 |
| --- | --- | --- | --- |
| `showToast` | `(text: string, type?: 'info' \| 'success' \| 'error') => void` | 无（基础能力） | 弹出顶部轻提示 |
| `registerCommand` | `(cmd: CommandSpec) => Disposable` | `ui:commands` | 注册命令并可选接入快捷键系统 |
| `registerToolbarButton` | `(btn: ToolbarButtonSpec) => Disposable` | `ui:reader` | 在阅读器顶栏右侧注册图标按钮 |
| `registerSidebarTab` | `(panel: SidebarPanelSpec) => Disposable` | `ui:sidebar` | 在左侧栏（目录/笔记/符号表旁）扩展自定义面板 |
| `fillFollowUpInput` | `(text: string, focus?: boolean) => void` | `ui:companion` | 向右侧底部追问输入框填充草稿文本（不自动发送） |

### 6.5 插件私有存储与全局设置读取（`ctx.api.storage`）

| 接口 | 签名 | 所需权限 | 说明 |
| --- | --- | --- | --- |
| `get` | `<T>(key: string, fallback?: T) => Promise<T \| undefined>` | `storage:local` | 读取当前插件隔离命名空间下的数据（存储键自动加前缀 `ext:<plugin-id>:`） |
| `set` | `<T>(key: string, value: T) => Promise<void>` | `storage:local` | 写入插件私有配置或缓存 |
| `delete` | `(key: string) => Promise<void>` | `storage:local` | 删除指定键 |

### 6.6 本地计算与系统环境（`ctx.api.runtime`）

| 接口 | 签名 | 所需权限 | 说明 |
| --- | --- | --- | --- |
| `runPython` | `(code: string) => Promise<PythonRunResult>` | `python:exec` | 复用宿主配置的本地 Python/PyTorch 沙箱运行计算脚本（退出时自动清理子进程） |
| `openExternal` | `(url: string) => Promise<void>` | `shell:open` | 使用系统默认浏览器打开 `https://` 链接 |
| `fetch` | `(url: string, init?: RequestInit) => Promise<Response>` | `network:fetch` | 通过主进程受控网络代理发起 HTTP 请求（规避渲染进程 CORS 限制） |

---

## 7. 权限清单与安全边界

### 7.1 权限枚举（`ExtensionPermission`）

| 权限标识 | 允许范围 | 风险级别 |
| --- | --- | --- |
| `papers:read` | 读取文献元数据、项目列表、页面文本索引 | 低 |
| `papers:write` | 修改文献标签、符号表等元数据 | 中 |
| `threads:read` | 读取拆解线程与对话消息 | 低 |
| `reader:control` | 控制页码跳转与高亮定位 | 低 |
| `ui:reader` | 注册选区浮窗动作、顶栏按钮与页面叠加层 | 低 |
| `ui:sidebar` | 注册左侧栏扩展面板 | 低 |
| `ui:companion` | 注册右侧视角模版、填充追问输入框 | 低 |
| `ui:commands` | 注册命令与快捷键 | 低 |
| `storage:local` | 读写本插件隔离的 KV 存储 | 低 |
| `ai:invoke` | 通过宿主代理调用已配置的默认模型 | 中 |
| `ai:hook` | 拦截或增强拆解/追问 Prompt | 中 |
| `library:import` | 注册外部文献来源导入器 | 中 |
| `library:export` | 注册自定义导出器 | 中 |
| `network:fetch` | 发起外部 HTTPS 网络请求 | 中 |
| `shell:open` | 打开外部网页链接 | 低 |
| `python:exec` | 在本地 Python 沙箱执行脚本 | 高 |

### 7.2 硬性安全红线
1. **严禁直接访问 SQLite 文件**：插件不得直接读写 `.app-data/paperlens.db` 或 `.app-data/library/` 原始文件，必须通过宿主 API 交互，防止破坏原子写入与备份机制。
2. **严禁暴露用户密钥**：宿主不得向插件返回 `ModelProfile.apiKey` 明文；插件调用大模型必须走 `ctx.api.ai.complete(...)` 代理。
3. **禁止绕过 Token 确认交互**：插件注册的视角模版默认遵循“点击预填追问框、由用户决定是否发送”的原则，不得在用户无感知的情况下静默批量消耗 API 额度。
4. **资源与进程清理**：插件启动的定时器、监听器和外部请求必须在 `deactivate()` 中释放，避免内存泄漏或残留孤儿进程。

---

## 8. 核心共享数据结构速查（摘自 `src/shared/types.ts`）

```ts
export type PaperSourceType = 'local' | 'arxiv' | 'doi'
export type SelectionType = 'text' | 'region'
export type ContentKind = 'formula' | 'figure' | 'algorithm' | 'table' | 'concept' | 'general'
export type BreakdownDepth = 'intuitive' | 'technical' | 'implementation' | 'critical' | 'associate'
export type SettingsTabId = 'general' | 'models' | 'persona' | 'shortcuts' | 'plugins'

export interface NormalizedRect {
  x: number // 0..1 相对页宽
  y: number // 0..1 相对页高
  w: number // 0..1
  h: number // 0..1
}

export interface ExtensionInfo {
  id: string
  name: string
  version: string
  description: string
  dirPath: string
  enabled: boolean
}
```

---

## 9. 最小插件示例

目录：`extensions/bibtex-copy/`

**`extensions/bibtex-copy/manifest.json`**
```json
{
  "id": "bibtex-copy",
  "name": "一键复制 BibTeX",
  "version": "0.1.0",
  "description": "根据当前阅读论文的元数据生成并复制 BibTeX 引用条目",
  "renderer": "./renderer.js",
  "permissions": ["papers:read", "ui:reader"]
}
```

**`extensions/bibtex-copy/renderer.js`**
```js
export function activate(ctx) {
  const disposable = ctx.api.ui.registerToolbarButton({
    id: 'bibtex-copy.copy',
    title: '复制 BibTeX',
    icon: 'quote',
    async onClick() {
      const paper = ctx.api.reader.getActivePaper()
      if (!paper) return
      const key = (paper.authors[0]?.split(/\s+/).pop() || 'paper').toLowerCase()
      const bib = [
        `@article{${key},`,
        `  title={${paper.title}},`,
        `  author={${paper.authors.join(' and ')}}`,
        `}`
      ].join('\n')
      await navigator.clipboard.writeText(bib)
      ctx.api.ui.showToast('已复制 BibTeX 到剪贴板', 'success')
    }
  })

  ctx.subscriptions.push(disposable)
}

export function deactivate() {
  // ctx.subscriptions 中的资源由宿主自动释放
}
```
