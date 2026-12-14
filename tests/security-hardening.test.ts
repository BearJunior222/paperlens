import fs from 'fs'
import path from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { PaperLensDatabase, persistBufferAtomically } from '../src/main/db/database'
import { PromptTraceLogger } from '../src/main/services/prompt-trace-logger'
import { buildMinimalPythonEnv } from '../src/main/services/python-runner'
import { createHardenedCipher, type SafeStorageLike } from '../src/main/services/secret-cipher'

const tmpDir = path.resolve(process.cwd(), '.app-data', 'security-hardening-test-tmp')

afterEach(() => {
  if (fs.existsSync(tmpDir)) {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

function makeMockSafeStorage(opts: { available: boolean; throwOnEncrypt?: boolean }): SafeStorageLike {
  return {
    isEncryptionAvailable: () => opts.available,
    encryptString: (plain) => {
      if (opts.throwOnEncrypt) throw new Error('DPAPI unavailable')
      const raw = Buffer.from(`MOCK_OS_ENC:${plain}`, 'utf8')
      return Buffer.from(raw.map((b) => b ^ 0x5a))
    },
    decryptString: (buf) => {
      const s = Buffer.from(buf.map((b) => b ^ 0x5a)).toString('utf8')
      if (!s.startsWith('MOCK_OS_ENC:')) throw new Error('corrupt ciphertext')
      return s.slice('MOCK_OS_ENC:'.length)
    }
  }
}

describe('Phase 1 security & reliability hardening', () => {
  it('refuses Base64 persistence fallback when safeStorage is unavailable or throws, keeping session-only tokens', () => {
    const warnings: string[] = []
    const unavailableCipher = createHardenedCipher(
      makeMockSafeStorage({ available: false }),
      (reason) => warnings.push(reason)
    )
    const token = unavailableCipher.encrypt('sk-live-secret-9999')
    expect(token.startsWith('session:')).toBe(true)
    expect(token).not.toContain('b64:')
    expect(token).not.toContain('sk-live-secret-9999')
    expect(unavailableCipher.decrypt(token)).toBe('sk-live-secret-9999')
    expect(warnings.length).toBe(1)

    // Simulated restart: a fresh cipher instance cannot recover session-only tokens
    const restartedCipher = createHardenedCipher(makeMockSafeStorage({ available: false }))
    expect(restartedCipher.decrypt(token)).toBe('')

    // Encryption throw case
    const throwWarnings: string[] = []
    const throwingCipher = createHardenedCipher(
      makeMockSafeStorage({ available: true, throwOnEncrypt: true }),
      (reason) => throwWarnings.push(reason)
    )
    const errToken = throwingCipher.encrypt('sk-throw-secret')
    expect(errToken.startsWith('session:')).toBe(true)
    expect(throwingCipher.decrypt(errToken)).toBe('sk-throw-secret')
    expect(throwWarnings.length).toBe(1)
  })

  it('reads legacy b64: secrets and auto-migrates them to OS-encrypted enc: on DB init', async () => {
    fs.mkdirSync(tmpDir, { recursive: true })
    const dbPath = path.join(tmpDir, 'legacy-secrets.db')

    // 1. Seed DB with legacy b64: values using a legacy mock cipher
    const legacyCipher = {
      encrypt: (p: string) => `b64:${Buffer.from(p, 'utf8').toString('base64')}`,
      decrypt: (e: string) =>
        e.startsWith('b64:') ? Buffer.from(e.slice(4), 'base64').toString('utf8') : e
    }
    const legacyDb = new PaperLensDatabase(dbPath, legacyCipher)
    await legacyDb.init()
    legacyDb.saveModelProfile({
      name: 'Legacy Model',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-legacy-model-key',
      modelId: 'gpt-test',
      supportsVision: false,
      isDefaultText: true,
      isDefaultVision: false
    })
    legacyDb.saveBabelDocConfig({ apiKey: 'sk-legacy-babel-key' })
    legacyDb.close()

    // 2. Reopen with hardened cipher when OS safeStorage is available -> auto-migrates to enc:
    const hardenedCipher = createHardenedCipher(makeMockSafeStorage({ available: true }))
    const upgradedDb = new PaperLensDatabase(dbPath, hardenedCipher)
    await upgradedDb.init()
    expect(upgradedDb.listModelProfiles()[0]?.apiKey).toBe('sk-legacy-model-key')
    expect(upgradedDb.getBabelDocConfig().apiKey).toBe('sk-legacy-babel-key')
    upgradedDb.close()

    // 3. Verify raw DB bytes no longer contain b64: encoding of legacy keys
    const rawBytes = fs.readFileSync(dbPath)
    const rawLatin = rawBytes.toString('latin1')
    expect(rawLatin).not.toContain('b64:')
    expect(rawLatin).not.toContain(Buffer.from('sk-legacy-model-key', 'utf8').toString('base64'))
    expect(rawLatin).not.toContain(Buffer.from('sk-legacy-babel-key', 'utf8').toString('base64'))
    expect(rawLatin).toContain('enc:')
  })

  it('stores only metadata stats in PromptTraceLogger by default with zero paper/question/reply text', () => {
    fs.mkdirSync(tmpDir, { recursive: true })
    const traceFile = path.join(tmpDir, 'trace-default.jsonl')
    const logger = new PromptTraceLogger(traceFile)
    expect(logger.isVerbose()).toBe(false)

    logger.append({
      kind: 'breakdown',
      threadId: 't-1',
      paperId: 'p-1',
      pageNumber: 3,
      modelId: 'gpt-test',
      selectedText: 'CONFIDENTIAL_UNPUBLISHED_MANUSCRIPT_EXCERPT',
      userQuestion: 'SECRET_RESEARCH_HYPOTHESIS_QUESTION',
      contextStats: {
        selectedLen: 43,
        surroundingMatched: true,
        surroundingLen: 210,
        surroundingPreview: 'CONFIDENTIAL_SURROUNDING_PARAGRAPH',
        abstractLen: 0
      },
      promptMessages: [
        { role: 'system', text: 'SYSTEM_PROMPT_WITH_sk-1234567890abcdef' },
        { role: 'user', text: 'CONFIDENTIAL_UNPUBLISHED_MANUSCRIPT_EXCERPT', imageCount: 1 }
      ],
      outputPreview: 'PRIVATE_MODEL_REPLY_TEXT',
      parsedFollowUps: ['PRIVATE_FOLLOWUP_1']
    })

    const rawLog = fs.readFileSync(traceFile, 'utf8')
    expect(rawLog).not.toContain('CONFIDENTIAL_UNPUBLISHED_MANUSCRIPT_EXCERPT')
    expect(rawLog).not.toContain('SECRET_RESEARCH_HYPOTHESIS_QUESTION')
    expect(rawLog).not.toContain('CONFIDENTIAL_SURROUNDING_PARAGRAPH')
    expect(rawLog).not.toContain('PRIVATE_MODEL_REPLY_TEXT')
    expect(rawLog).not.toContain('PRIVATE_FOLLOWUP_1')
    expect(rawLog).not.toContain('sk-1234567890abcdef')

    const entries = logger.readRecent(5)
    expect(entries).toHaveLength(1)
    expect(entries[0].stats?.selectedChars).toBe(43)
    expect(entries[0].stats?.promptMessageCount).toBe(2)
    expect(entries[0].stats?.promptImageCount).toBe(1)
    expect(entries[0].contextStats?.surroundingMatched).toBe(true)
    expect(entries[0].promptMessages).toBeUndefined()
  })

  it('builds a minimal allowlisted Python environment stripping sensitive host credentials', () => {
    const runDir = path.join(tmpDir, 'py-run')
    const env = buildMinimalPythonEnv(
      {
        PATH: 'C:\\Windows\\System32',
        SYSTEMROOT: 'C:\\Windows',
        CUDA_VISIBLE_DEVICES: '0',
        OPENAI_API_KEY: 'sk-should-never-leak',
        GITHUB_TOKEN: 'ghp_should_never_leak',
        AWS_SECRET_ACCESS_KEY: 'aws-secret-never-leak',
        CUSTOM_USER_SECRET: 'top-secret'
      },
      runDir,
      { MPLBACKEND: 'Agg' }
    )

    expect(env.PATH).toBe('C:\\Windows\\System32')
    expect(env.CUDA_VISIBLE_DEVICES).toBe('0')
    expect(env.TEMP).toBe(runDir)
    expect(env.TMP).toBe(runDir)
    expect(env.MPLCONFIGDIR).toBe(runDir)
    expect(env.MPLBACKEND).toBe('Agg')
    expect(env.OPENAI_API_KEY).toBeUndefined()
    expect(env.GITHUB_TOKEN).toBeUndefined()
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined()
    expect(env.CUSTOM_USER_SECRET).toBeUndefined()
  })

  it('retries atomic DB persist with backoff on transient EBUSY and preserves live DB + pending snapshot on total lock failure', () => {
    fs.mkdirSync(tmpDir, { recursive: true })
    const dbPath = path.join(tmpDir, 'atomic.db')
    fs.writeFileSync(dbPath, Buffer.from('ORIGINAL_GOOD_DB'))

    // 1. Transient EBUSY twice, then succeeds on 3rd attempt
    let attempts = 0
    const sleeps: number[] = []
    persistBufferAtomically(dbPath, Buffer.from('UPDATED_DB_V2'), 1, {
      retryDelaysMs: [10, 20, 30],
      sleepMs: (ms) => sleeps.push(ms),
      renameSync: (oldP, newP) => {
        attempts += 1
        if (attempts <= 2) {
          const err = new Error('locked') as NodeJS.ErrnoException
          err.code = 'EBUSY'
          throw err
        }
        fs.renameSync(oldP, newP)
      }
    })
    expect(attempts).toBe(3)
    expect(sleeps).toEqual([10, 20])
    expect(fs.readFileSync(dbPath, 'utf8')).toBe('UPDATED_DB_V2')

    // 2. Persistent EBUSY across all retries -> original DB remains untouched & .pending-*.db snapshot preserved
    expect(() =>
      persistBufferAtomically(dbPath, Buffer.from('UNSAVED_NEW_STATE'), 2, {
        retryDelaysMs: [5, 10],
        sleepMs: () => {},
        renameSync: () => {
          const err = new Error('still locked') as NodeJS.ErrnoException
          err.code = 'EBUSY'
          throw err
        }
      })
    ).toThrow(/原主库未被破坏/)

    expect(fs.readFileSync(dbPath, 'utf8')).toBe('UPDATED_DB_V2')
    const pendingFiles = fs.readdirSync(tmpDir).filter((f) => f.includes('.pending-'))
    expect(pendingFiles).toHaveLength(1)
    expect(fs.readFileSync(path.join(tmpDir, pendingFiles[0]), 'utf8')).toBe('UNSAVED_NEW_STATE')
  })
})
