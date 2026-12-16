import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createInstallToken, INSTALL_TOKEN_TTL_MS, verifyInstallToken } from './install-token.js'

describe('jeton d’installation', () => {
  const key = randomBytes(32)
  const now = 1_700_000_000_000

  it('valide un jeton pour le bon artefact et la bonne période', () => {
    const token = createInstallToken(key, 7, now)
    expect(verifyInstallToken(key, token, 7, now)).toBe('ok')
    expect(verifyInstallToken(key, token, 7, now + INSTALL_TOKEN_TTL_MS - 1)).toBe('ok')
  })

  it('rejette un autre artefact, une autre clé et une altération', () => {
    const token = createInstallToken(key, 7, now)
    expect(verifyInstallToken(key, token, 8, now)).toBe('invalid')
    expect(verifyInstallToken(randomBytes(32), token, 7, now)).toBe('invalid')
    const [payload, signature] = token.split('.')
    const tampered = `${payload}.${signature?.slice(0, -1)}A`
    expect(verifyInstallToken(key, tampered, 7, now)).toBe('invalid')
  })

  it('signale l’expiration et les jetons malformés', () => {
    const token = createInstallToken(key, 7, now)
    expect(verifyInstallToken(key, token, 7, now + INSTALL_TOKEN_TTL_MS + 1)).toBe('expired')
    expect(verifyInstallToken(key, 'n-importe-quoi', 7, now)).toBe('invalid')
    expect(verifyInstallToken(key, '', 7, now)).toBe('invalid')
  })
})
