import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AppConfig } from '../config.js'
import { createInstallToken, verifyInstallToken } from './install-token.js'

const ALGORITHM = 'aes-256-gcm'
const IV_BYTES = 12
const KEY_BYTES = 32

export function secretKeyPath(config: AppConfig): string {
  return join(config.home, 'secret.key')
}

/** Reads secret.key or creates it with 0600 permissions on first launch. */
export function loadOrCreateKey(config: AppConfig): Buffer {
  const file = secretKeyPath(config)
  if (existsSync(file)) {
    const key = Buffer.from(readFileSync(file, 'utf8').trim(), 'base64')
    if (key.length !== KEY_BYTES) throw new Error('secret.key invalide : 32 octets attendus.')
    return key
  }
  const key = randomBytes(KEY_BYTES)
  writeFileSync(file, `${key.toString('base64')}\n`, { mode: 0o600 })
  return key
}

/** AES-256-GCM encryption for keystore passwords and environment variables. */
export class Secrets {
  private readonly key: Buffer

  constructor(key: Buffer) {
    if (key.length !== KEY_BYTES) throw new Error('Clé de chiffrement invalide : 32 octets attendus.')
    this.key = key
  }

  encrypt(value: string): string {
    const iv = randomBytes(IV_BYTES)
    const cipher = createCipheriv(ALGORITHM, this.key, iv)
    const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    return ['v1', iv.toString('base64'), tag.toString('base64'), encrypted.toString('base64')].join('.')
  }

  decrypt(payload: string): string {
    const [version, iv, tag, data] = payload.split('.')
    if (version !== 'v1' || !iv || !tag || !data) {
      throw new Error('Secret chiffré invalide.')
    }
    const decipher = createDecipheriv(ALGORITHM, this.key, Buffer.from(iv, 'base64'))
    decipher.setAuthTag(Buffer.from(tag, 'base64'))
    return Buffer.concat([
      decipher.update(Buffer.from(data, 'base64')),
      decipher.final(),
    ]).toString('utf8')
  }

  /** Token for the public QR install URL, valid one hour. */
  installToken(buildId: number): string {
    return createInstallToken(this.key, buildId)
  }

  verifyInstallToken(token: string, buildId: number): 'ok' | 'invalid' | 'expired' {
    return verifyInstallToken(this.key, token, buildId)
  }
}

/** Replaces every secret value in a log line with `***`. */
export function maskSecrets(line: string, secrets: string[]): string {
  let masked = line
  for (const secret of secrets) {
    if (secret.length < 3) continue
    masked = masked.split(secret).join('***')
  }
  return masked
}
