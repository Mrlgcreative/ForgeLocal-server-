import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { AppConfig } from '../config.js'
import { loadOrCreateKey, maskSecrets, Secrets } from './crypto.js'

describe('Secrets', () => {
  const secrets = new Secrets(randomBytes(32))

  it('chiffre puis déchiffre une valeur', () => {
    const encrypted = secrets.encrypt('mot-de-passe-très-secret')
    expect(encrypted).not.toContain('mot-de-passe')
    expect(secrets.decrypt(encrypted)).toBe('mot-de-passe-très-secret')
  })

  it('produit un chiffré différent à chaque appel', () => {
    expect(secrets.encrypt('même valeur')).not.toBe(secrets.encrypt('même valeur'))
  })

  it('rejette un chiffré altéré', () => {
    const encrypted = secrets.encrypt('valeur')
    const parts = encrypted.split('.')
    const data = Buffer.from(parts[3]!, 'base64')
    data[0] = data[0]! ^ 0xff
    parts[3] = data.toString('base64')
    expect(() => secrets.decrypt(parts.join('.'))).toThrow()
  })

  it('rejette une autre clé et un format invalide', () => {
    const encrypted = secrets.encrypt('valeur')
    expect(() => new Secrets(randomBytes(32)).decrypt(encrypted)).toThrow()
    expect(() => secrets.decrypt('n-importe-quoi')).toThrow('Secret chiffré invalide.')
  })
})

describe('loadOrCreateKey', () => {
  it('crée secret.key en 600 puis le relit', () => {
    const home = mkdtempSync(join(tmpdir(), 'forgelocal-key-'))
    try {
      const config = { home } as AppConfig
      const first = loadOrCreateKey(config)
      const second = loadOrCreateKey(config)
      expect(second).toEqual(first)
      expect(statSync(join(home, 'secret.key')).mode & 0o777).toBe(0o600)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('maskSecrets', () => {
  it('remplace les valeurs secrètes et ignore les valeurs trop courtes', () => {
    expect(maskSecrets('token=abc123 et clé=xy', ['abc123', 'xy'])).toBe('token=*** et clé=xy')
    expect(maskSecrets('rien à masquer', ['abc123'])).toBe('rien à masquer')
  })
})
