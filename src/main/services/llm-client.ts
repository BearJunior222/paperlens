import type { ModelProfile } from '@shared/types'
import { normalizeBaseUrl } from './identifier-parser'

const TINY_TEST_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='

export function isImageUrlRequiredError(status: number, bodyText: string): boolean {
  if (status !== 400) return false
  return /image_url/i.test(bodyText)
}

export class ImageUrlRequiredError extends Error {
  constructor(rawDetail: string) {
    super(
      `该模型接口要求请求必须包含图片（image_url），无法直接处理纯文本请求。请在「设置 → AI 模型配置」中将其仅设为「默认视觉模型」，另配文本模型作为「默认文本模型」。(${rawDetail})`
    )
    this.name = 'ImageUrlRequiredError'
  }
}

export class HttpStatusError extends Error {
  readonly status: number
  readonly detail: string

  constructor(status: number, detail: string) {
    super(`模型请求失败 (${status}): ${detail}`)
    this.name = 'HttpStatusError'
    this.status = status
    this.detail = detail
  }
}

export type OpenAIMessageContent =
  | string
  | Array<
      | { type: 'text'; text: string }
      | { type: 'image_url'; image_url: { url: string; detail?: 'high' | 'low' | 'auto' } }
    >

export interface OpenAIChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: OpenAIMessageContent
}

export interface StreamChatOptions {
  profile: ModelProfile
  messages: OpenAIChatMessage[]
  temperature?: number
  stream?: boolean
  signal?: AbortSignal
  onDelta: (chunk: string) => void
}

function extractTextFromMessageContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (part && typeof part === 'object') {
          const rec = part as { text?: unknown; content?: unknown }
          if (typeof rec.text === 'string') return rec.text
          if (typeof rec.content === 'string') return rec.content
        }
        return ''
      })
      .join('')
  }
  return ''
}

function parseSseTextFallback(rawBody: string): string {
  let out = ''
  for (const rawLine of rawBody.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || !line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (!payload || payload === '[DONE]') break
    try {
      const parsed = JSON.parse(payload) as {
        choices?: Array<{
          delta?: { content?: unknown }
          message?: { content?: unknown }
        }>
      }
      const chunk =
        extractTextFromMessageContent(parsed.choices?.[0]?.delta?.content) ||
        extractTextFromMessageContent(parsed.choices?.[0]?.message?.content)
      if (chunk) out += chunk
    } catch {
      // Ignore non-JSON SSE heartbeat lines
    }
  }
  return out
}

export async function streamOpenAIChat(options: StreamChatOptions): Promise<string> {
  const { profile, messages, temperature = 0.3, stream = true, signal, onDelta } = options
  const endpoint = `${normalizeBaseUrl(profile.baseUrl)}/chat/completions`

  const headers: Record<string, string> = {
    'Content-Type': 'application/json'
  }
  if (profile.apiKey) {
    headers.Authorization = `Bearer ${profile.apiKey}`
  }

  const response = await fetch(endpoint, {
    method: 'POST',
    headers,
    signal,
    body: JSON.stringify({
      model: profile.modelId,
      messages,
      temperature,
      stream
    })
  })

  if (!response.ok) {
    const errorText = await response.text().catch(() => '')
    let detail = errorText
    try {
      const parsed = JSON.parse(errorText) as {
        error?: { message?: string }
        message?: string
        detail?: string
      }
      detail = parsed.error?.message ?? parsed.detail ?? parsed.message ?? errorText
    } catch {
      // Keep raw text
    }
    if (isImageUrlRequiredError(response.status, detail || errorText)) {
      throw new ImageUrlRequiredError(detail || errorText)
    }
    throw new HttpStatusError(response.status, detail || response.statusText)
  }

  const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
  const isEventStream = contentType.includes('text/event-stream')
  // Handle non-streaming JSON (or providers returning JSON when stream=true) without crashing if SSE is returned
  if ((!stream && !isEventStream) || contentType.includes('application/json')) {
    const rawBody = await response.text()
    let text = ''
    try {
      const json = JSON.parse(rawBody) as {
        choices?: Array<{
          message?: { content?: unknown }
          delta?: { content?: unknown }
          text?: unknown
        }>
      }
      text =
        extractTextFromMessageContent(json.choices?.[0]?.message?.content) ||
        extractTextFromMessageContent(json.choices?.[0]?.delta?.content) ||
        (typeof json.choices?.[0]?.text === 'string' ? json.choices[0].text : '')
    } catch {
      if (rawBody.includes('data:')) {
        text = parseSseTextFallback(rawBody)
      }
    }
    if (text) onDelta(text)
    return text
  }

  if (!response.body) {
    throw new Error('模型响应流为空')
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let fullContent = ''

  while (true) {
    const { done, value } = await reader.read()
    if (done) break

    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split(/\r?\n/)
    buffer = lines.pop() ?? ''

    for (const rawLine of lines) {
      const line = rawLine.trim()
      if (!line || !line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (payload === '[DONE]') {
        return fullContent
      }
      try {
        const parsed = JSON.parse(payload) as {
          choices?: Array<{
            delta?: { content?: unknown; reasoning_content?: string }
            message?: { content?: unknown }
          }>
        }
        const deltaText = extractTextFromMessageContent(parsed.choices?.[0]?.delta?.content)
        if (deltaText) {
          fullContent += deltaText
          onDelta(deltaText)
        }
      } catch {
        // Ignore partial / heartbeat SSE JSON lines
      }
    }
  }

  return fullContent
}

export async function testModelProfileConnection(profile: {
  baseUrl: string
  apiKey: string
  modelId: string
}): Promise<{ ok: boolean; latencyMs: number; message: string; visionOnly?: boolean }> {
  const startedAt = Date.now()
  const endpoint = `${normalizeBaseUrl(profile.baseUrl)}/chat/completions`
  const headers: Record<string, string> = {
    'Content-Type': 'application/json'
  }
  if (profile.apiKey.trim()) {
    headers.Authorization = `Bearer ${profile.apiKey.trim()}`
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 20000)

  const sendProbe = async (withImage: boolean) => {
    const content: OpenAIMessageContent = withImage
      ? [
          { type: 'text', text: 'Reply with OK only.' },
          { type: 'image_url', image_url: { url: TINY_TEST_PNG_DATA_URL } }
        ]
      : 'Reply with OK only.'
    return fetch(endpoint, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model: profile.modelId.trim(),
        messages: [{ role: 'user', content }],
        max_tokens: 16,
        stream: false
      })
    })
  }

  try {
    let res = await sendProbe(false)
    let visionOnly = false

    if (!res.ok) {
      const errText = await res.text().catch(() => res.statusText)
      if (isImageUrlRequiredError(res.status, errText)) {
        res = await sendProbe(true)
        visionOnly = true
        if (!res.ok) {
          const retryErr = await res.text().catch(() => res.statusText)
          const latencyMs = Date.now() - startedAt
          return {
            ok: false,
            latencyMs,
            message: `HTTP ${res.status}: ${retryErr.slice(0, 260)}`
          }
        }
      } else {
        const latencyMs = Date.now() - startedAt
        return {
          ok: false,
          latencyMs,
          message: `HTTP ${res.status}: ${errText.slice(0, 260)}`
        }
      }
    }

    const latencyMs = Date.now() - startedAt
    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>
    }
    const reply = json.choices?.[0]?.message?.content?.trim() ?? 'OK'
    return {
      ok: true,
      visionOnly,
      latencyMs,
      message: visionOnly
        ? `连接成功 (${latencyMs}ms · 视觉专用接口，仅支持带图请求；建议仅设为「默认视觉模型」)，响应：${reply.slice(0, 40)}`
        : `连接成功 (${latencyMs}ms)，模型响应：${reply.slice(0, 40)}`
    }
  } catch (err) {
    const latencyMs = Date.now() - startedAt
    return {
      ok: false,
      latencyMs,
      message: err instanceof Error ? err.message : String(err)
    }
  } finally {
    clearTimeout(timeout)
  }
}

export async function completeQuickText(options: {
  profile: ModelProfile
  system: string
  user: string
  maxTokens?: number
  temperature?: number
  timeoutMs?: number
}): Promise<string> {
  const {
    profile,
    system,
    user,
    maxTokens = 48,
    temperature = 0.2,
    timeoutMs = 8000
  } = options

  const endpoint = `${normalizeBaseUrl(profile.baseUrl)}/chat/completions`
  const headers: Record<string, string> = {
    'Content-Type': 'application/json'
  }
  if (profile.apiKey.trim()) {
    headers.Authorization = `Bearer ${profile.apiKey.trim()}`
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model: profile.modelId.trim(),
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user }
        ],
        max_tokens: maxTokens,
        temperature,
        stream: false
      })
    })
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`)
    }
    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>
    }
    return json.choices?.[0]?.message?.content?.trim() ?? ''
  } finally {
    clearTimeout(timeout)
  }
}

export async function fetchAvailableModelIds(profile: {
  baseUrl: string
  apiKey: string
}): Promise<{ ok: boolean; models: string[]; message: string }> {
  const endpoint = `${normalizeBaseUrl(profile.baseUrl)}/models`
  const headers: Record<string, string> = {}
  if (profile.apiKey.trim()) {
    headers.Authorization = `Bearer ${profile.apiKey.trim()}`
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 15000)

  try {
    const res = await fetch(endpoint, {
      method: 'GET',
      headers,
      signal: controller.signal
    })
    if (!res.ok) {
      const errText = await res.text().catch(() => res.statusText)
      return {
        ok: false,
        models: [],
        message: `HTTP ${res.status}: ${errText.slice(0, 260)}`
      }
    }

    const json = (await res.json()) as {
      data?: Array<{ id?: unknown } | string>
      models?: Array<{ id?: unknown; name?: unknown } | string>
    }
    const rawItems = Array.isArray(json.data)
      ? json.data
      : Array.isArray(json.models)
        ? json.models
        : []

    const idSet = new Set<string>()
    for (const item of rawItems) {
      if (typeof item === 'string' && item.trim()) {
        idSet.add(item.trim())
      } else if (item && typeof item === 'object') {
        const candidate =
          'id' in item && typeof item.id === 'string'
            ? item.id
            : 'name' in item && typeof item.name === 'string'
              ? item.name
              : ''
        if (candidate.trim()) idSet.add(candidate.trim())
      }
    }

    const models = Array.from(idSet).sort((a, b) => a.localeCompare(b))
    return {
      ok: true,
      models,
      message: models.length > 0 ? `已获取 ${models.length} 个可用模型` : '接口连接成功，但未返回模型列表'
    }
  } catch (err) {
    return {
      ok: false,
      models: [],
      message: err instanceof Error ? err.message : String(err)
    }
  } finally {
    clearTimeout(timeout)
  }
}
