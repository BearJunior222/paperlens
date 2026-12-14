import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ImageUrlRequiredError,
  fetchAvailableModelIds,
  streamOpenAIChat,
  testModelProfileConnection
} from '../src/main/services/llm-client'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
  vi.restoreAllMocks()
})

describe('llm-client vision-only worker compatibility', () => {
  it('succeeds on first text probe for standard models', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    )
    globalThis.fetch = fetchMock as unknown as typeof fetch

    const res = await testModelProfileConnection({
      baseUrl: 'https://api.example.com/v1/',
      apiKey: 'sk-test',
      modelId: 'gpt-4o'
    })

    expect(res.ok).toBe(true)
    expect(res.visionOnly).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('auto-retries with image_url when worker returns HTTP 400 requiring image_url', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ detail: 'this worker requires an image_url content part' }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        )
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      )
    globalThis.fetch = fetchMock as unknown as typeof fetch

    const res = await testModelProfileConnection({
      baseUrl: 'https://vision-gateway.example.com/v1/',
      apiKey: 'sk-test-gateway',
      modelId: 'qwen-vl'
    })

    expect(res.ok).toBe(true)
    expect(res.visionOnly).toBe(true)
    expect(res.message).toContain('视觉专用接口')
    expect(fetchMock).toHaveBeenCalledTimes(2)

    const secondBody = JSON.parse(String(fetchMock.mock.calls[1][1]?.body))
    const parts = secondBody.messages[0].content as Array<{ type: string }>
    expect(Array.isArray(parts)).toBe(true)
    expect(parts.some((p) => p.type === 'image_url')).toBe(true)
  })

  it('does not retry on unrelated HTTP 401 errors', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: { message: 'Invalid API key' } }), { status: 401 })
    )
    globalThis.fetch = fetchMock as unknown as typeof fetch

    const res = await testModelProfileConnection({
      baseUrl: 'https://vision-gateway.example.com/v1/',
      apiKey: 'bad-key',
      modelId: 'qwen-vl'
    })

    expect(res.ok).toBe(false)
    expect(res.message).toContain('HTTP 401')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('throws ImageUrlRequiredError in streamOpenAIChat when gateway demands image_url', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ detail: 'this worker requires an image_url content part' }),
        { status: 400 }
      )
    )
    globalThis.fetch = fetchMock as unknown as typeof fetch

    await expect(
      streamOpenAIChat({
        profile: {
          id: 'p1',
          name: 'Vision Gateway',
          baseUrl: 'https://vision-gateway.example.com/v1',
          apiKey: 'sk-test-gateway',
          modelId: 'qwen-vl',
          supportsVision: true,
          isDefaultText: false,
          isDefaultVision: true,
          createdAt: Date.now()
        },
        messages: [{ role: 'user', content: 'hello' }],
        onDelta: () => {}
      })
    ).rejects.toBeInstanceOf(ImageUrlRequiredError)
  })

  it('fetches, deduplicates, and sorts remote model IDs from GET /models', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [
            { id: 'qwen-vl-max' },
            { id: 'deepseek-chat' },
            { id: 'qwen-vl-max' }
          ]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    )
    globalThis.fetch = fetchMock as unknown as typeof fetch

    const res = await fetchAvailableModelIds({
      baseUrl: 'https://vision-gateway.example.com/v1/',
      apiKey: 'sk-test-gateway'
    })

    expect(res.ok).toBe(true)
    expect(res.models).toEqual(['deepseek-chat', 'qwen-vl-max'])
    expect(fetchMock.mock.calls[0][0]).toBe('https://vision-gateway.example.com/v1/models')
  })
})
