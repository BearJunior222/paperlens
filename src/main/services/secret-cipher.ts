import { v4 as uuidv4 } from 'uuid'
import type { SecretCipher } from '../db/database'

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean
  encryptString(plainText: string): Buffer
  decryptString(encrypted: Buffer): string
}

export interface HardenedSecretCipher extends SecretCipher {
  needsMigration(encoded: string): boolean
  isSessionToken(encoded: string): boolean
  getSessionFallbackCount(): number
}

const SESSION_PREFIX = 'session:'
const ENC_PREFIX = 'enc:'
const LEGACY_B64_PREFIX = 'b64:'

/**
 * Hardened secret cipher backed by OS safeStorage (DPAPI on Windows).
 * - Never writes reversible `b64:` plaintext to disk when OS encryption is unavailable or throws.
 * - Falls back to an in-memory session-only token (`session:<uuid>`) that becomes invalid on restart.
 * - Keeps read-only backward compatibility for legacy `b64:` entries and flags them for automatic
 *   re-encryption to `enc:` once OS encryption is available.
 */
export function createHardenedCipher(
  backend: SafeStorageLike,
  onSessionFallback?: (reason: string) => void
): HardenedSecretCipher {
  const sessionSecrets = new Map<string, string>()
  let sessionFallbackCount = 0

  const storeInSession = (plain: string, reason: string): string => {
    const token = `${SESSION_PREFIX}${uuidv4()}`
    sessionSecrets.set(token, plain)
    sessionFallbackCount += 1
    onSessionFallback?.(reason)
    return token
  }

  return {
    encrypt(plain: string): string {
      if (!plain) return ''
      try {
        if (backend.isEncryptionAvailable()) {
          return `${ENC_PREFIX}${backend.encryptString(plain).toString('base64')}`
        }
        return storeInSession(plain, '系统安全存储暂不可用，密钥仅保留在本次运行会话中')
      } catch (err) {
        return storeInSession(
          plain,
          `系统安全加密失败（${err instanceof Error ? err.message : String(err)}），密钥仅保留在本次运行会话中`
        )
      }
    },

    decrypt(encoded: string): string {
      if (!encoded) return ''
      if (encoded.startsWith(ENC_PREFIX)) {
        try {
          if (backend.isEncryptionAvailable()) {
            return backend.decryptString(Buffer.from(encoded.slice(ENC_PREFIX.length), 'base64'))
          }
        } catch {
          return ''
        }
        return ''
      }
      if (encoded.startsWith(SESSION_PREFIX)) {
        return sessionSecrets.get(encoded) ?? ''
      }
      // Read-only backward compatibility for legacy persisted values
      if (encoded.startsWith(LEGACY_B64_PREFIX)) {
        return Buffer.from(encoded.slice(LEGACY_B64_PREFIX.length), 'base64').toString('utf8')
      }
      try {
        return Buffer.from(encoded, 'base64').toString('utf8')
      } catch {
        return encoded
      }
    },

    needsMigration(encoded: string): boolean {
      if (!encoded) return false
      if (encoded.startsWith(ENC_PREFIX) || encoded.startsWith(SESSION_PREFIX)) return false
      try {
        return backend.isEncryptionAvailable()
      } catch {
        return false
      }
    },

    isSessionToken(encoded: string): boolean {
      return encoded.startsWith(SESSION_PREFIX)
    },

    getSessionFallbackCount(): number {
      return sessionFallbackCount
    }
  }
}
