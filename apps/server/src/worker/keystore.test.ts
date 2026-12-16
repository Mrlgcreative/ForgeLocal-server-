import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CREDENTIALS_FILE,
  KEYSTORE_FILE,
  ensureAndroidKeystore,
  exportProjectKeystore,
  projectKeystoreDir,
} from './keystore.js'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forgelocal-keystore-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('ensureAndroidKeystore', () => {
  it('réutilise un keystore existant sans rien modifier', () => {
    const dir = tempDir()
    writeFileSync(join(dir, KEYSTORE_FILE), 'existing-keystore')
    writeFileSync(join(dir, CREDENTIALS_FILE), '{"android":{}}', { mode: 0o600 })
    const runKeytool = vi.fn()

    const result = ensureAndroidKeystore(dir, {
      findKeytool: () => '/fake/keytool',
      runKeytool,
    })

    expect(result.created).toBe(false)
    expect(runKeytool).not.toHaveBeenCalled()
    expect(readFileSync(join(dir, KEYSTORE_FILE), 'utf8')).toBe('existing-keystore')
    expect(readFileSync(join(dir, CREDENTIALS_FILE), 'utf8')).toBe('{"android":{}}')
  })

  it('génère release.keystore et credentials.json quand ils manquent', () => {
    const dir = tempDir()
    let receivedArgs: string[] = []
    const runKeytool = (keytool: string, args: string[], cwd: string): void => {
      expect(keytool).toBe('/fake/keytool')
      expect(cwd).toBe(dir)
      receivedArgs = args
      writeFileSync(join(dir, KEYSTORE_FILE), 'generated-keystore')
    }

    const result = ensureAndroidKeystore(dir, {
      findKeytool: () => '/fake/keytool',
      runKeytool,
    })

    expect(result.created).toBe(true)
    expect(receivedArgs).toContain('-genkeypair')
    expect(receivedArgs).toContain('PKCS12')
    expect(receivedArgs).toContain('4096')
    expect(receivedArgs).toContain('upload')
    expect(receivedArgs).toContain('10000')

    const password = receivedArgs[receivedArgs.indexOf('-storepass') + 1]!
    expect(password).toMatch(/^[0-9a-f]{48}$/)
    expect(receivedArgs[receivedArgs.indexOf('-keypass') + 1]).toBe(password)

    const credentials = JSON.parse(readFileSync(join(dir, CREDENTIALS_FILE), 'utf8')) as {
      android: { keystore: Record<string, string> }
    }
    expect(credentials.android.keystore).toEqual({
      keystorePath: './release.keystore',
      keystorePassword: password,
      keyAlias: 'upload',
      keyPassword: password,
    })
    expect(statSync(join(dir, CREDENTIALS_FILE)).mode & 0o777).toBe(0o600)

    const gitignore = readFileSync(join(dir, '.gitignore'), 'utf8')
    expect(gitignore).toContain(KEYSTORE_FILE)
    expect(gitignore).toContain(CREDENTIALS_FILE)
  })

  it('refuse un état partiel sans écraser le fichier existant', () => {
    const dir = tempDir()
    writeFileSync(join(dir, KEYSTORE_FILE), 'existing-keystore')
    const runKeytool = vi.fn()

    expect(() =>
      ensureAndroidKeystore(dir, { findKeytool: () => '/fake/keytool', runKeytool }),
    ).toThrow(/existe sans/)
    expect(runKeytool).not.toHaveBeenCalled()
    expect(readFileSync(join(dir, KEYSTORE_FILE), 'utf8')).toBe('existing-keystore')
  })

  it('explique quoi installer si keytool est introuvable', () => {
    const dir = tempDir()
    expect(() => ensureAndroidKeystore(dir, { findKeytool: () => null })).toThrow(/JDK/)
  })

  it('ne recopie jamais le mot de passe dans le message d’erreur', () => {
    const dir = tempDir()
    let password = ''
    const runKeytool = (_keytool: string, args: string[]): void => {
      password = args[args.indexOf('-storepass') + 1]!
      throw Object.assign(new Error(`Command failed: keytool -storepass ${password}`), {
        status: 1,
        stderr: Buffer.from('keytool error: java.io.IOException'),
      })
    }
    let message = ''
    try {
      ensureAndroidKeystore(dir, { findKeytool: () => '/fake/keytool', runKeytool })
    } catch (error) {
      message = (error as Error).message
    }
    expect(password).toMatch(/^[0-9a-f]{48}$/)
    expect(message).toContain('java.io.IOException')
    expect(message).not.toContain(password)
    expect(() => readFileSync(join(dir, KEYSTORE_FILE))).toThrow()
    expect(() => readFileSync(join(dir, CREDENTIALS_FILE))).toThrow()
  })
})

describe('exportProjectKeystore', () => {
  it('copie le keystore et credentials.json avec des permissions 0600', () => {
    const projectDir = tempDir()
    writeFileSync(join(projectDir, KEYSTORE_FILE), 'keystore-bytes')
    writeFileSync(join(projectDir, CREDENTIALS_FILE), '{"android":{}}', { mode: 0o600 })
    const destination = join(tempDir(), 'backup')

    const result = exportProjectKeystore(
      { id: 1, source: projectDir, sourceType: 'local' },
      '/tmp/forgelocal-home',
      destination,
    )

    expect(result.directory).toBe(destination)
    expect(readFileSync(result.keystorePath, 'utf8')).toBe('keystore-bytes')
    expect(statSync(result.credentialsPath).mode & 0o777).toBe(0o600)
  })

  it('range les keystores des projets Git dans le home ForgeLocal', () => {
    expect(projectKeystoreDir({ id: 7, source: 'https://example.com/repo.git', sourceType: 'git' }, '/home/test')).toBe(
      '/home/test/keystores/auto/7',
    )
  })
})
