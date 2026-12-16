import { describe, expect, it } from 'vitest'
import {
  credentialsJson,
  enableLocalCredentials,
  envFileContent,
  signingInitScript,
} from './steps.js'

describe('envFileContent', () => {
  it('cite les valeurs pour survivre aux espaces et au #', () => {
    expect(
      envFileContent([
        { name: 'API_URL', value: 'https://exemple.local' },
        { name: 'MOT_DE_PASSE', value: 'a b#c' },
      ]),
    ).toBe('API_URL="https://exemple.local"\nMOT_DE_PASSE="a b#c"\n')
  })

  it('renvoie une chaîne vide sans variable', () => {
    expect(envFileContent([])).toBe('')
  })
})

describe('credentials eas-local', () => {
  it('génère credentials.json avec les secrets du keystore', () => {
    const parsed = JSON.parse(
      credentialsJson({
        filePath: '/home/test/keystores/release.jks',
        alias: 'release',
        storePassword: 'store',
        keyPassword: 'key',
      }),
    )
    expect(parsed.android.keystore).toEqual({
      keystorePath: '/home/test/keystores/release.jks',
      keystorePassword: 'store',
      keyAlias: 'release',
      keyPassword: 'key',
    })
  })

  it('force credentialsSource local sans perdre les autres options', () => {
    const result = enableLocalCredentials(
      { build: { production: { credentialsSource: 'remote', android: { buildType: 'app-bundle' } } } },
      'production',
    ) as { build: Record<string, Record<string, unknown>> }
    expect(result.build.production!.credentialsSource).toBe('local')
    expect(result.build.production!.android).toEqual({ buildType: 'app-bundle' })
  })
})

describe('signingInitScript', () => {
  it('lit les secrets depuis l’environnement, jamais en clair', () => {
    const script = signingInitScript()
    for (const name of [
      'FORGELOCAL_KEYSTORE_FILE',
      'FORGELOCAL_KEYSTORE_PASSWORD',
      'FORGELOCAL_KEY_ALIAS',
      'FORGELOCAL_KEY_PASSWORD',
    ]) {
      expect(script).toContain(name)
    }
    expect(script).toContain('com.android.application')
  })
})
