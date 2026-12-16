import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  accessSync,
  appendFileSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import type { Project } from '@forgelocal/shared'
import { findOnPath } from '../lib/exec.js'
import { resolveLocalSource } from '../lib/paths.js'

export const KEYSTORE_FILE = 'release.keystore'
export const CREDENTIALS_FILE = 'credentials.json'
export const KEY_ALIAS = 'upload'

export interface KeystoreOptions {
  javaHome?: string | null
  log?: (message: string) => void
  /** Test seams: never run keytool in unit tests. */
  findKeytool?: (javaHome?: string | null) => string | null
  runKeytool?: (keytool: string, args: string[], cwd: string) => void
}

export interface AutoKeystore {
  created: boolean
  directory: string
  keystorePath: string
  credentialsPath: string
}

export function generateKeystorePassword(): string {
  // 24 bytes = 48 hexadecimal characters.
  return randomBytes(24).toString('hex')
}

export function findKeytool(javaHome?: string | null): string | null {
  if (javaHome) {
    const candidate = join(javaHome, 'bin', 'keytool')
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // Fall back to PATH.
    }
  }
  return findOnPath('keytool')
}

function runKeytool(keytool: string, args: string[], cwd: string): void {
  execFileSync(keytool, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
}

export function hasKeystore(directory: string): boolean {
  return (
    existsSync(join(directory, KEYSTORE_FILE)) &&
    existsSync(join(directory, CREDENTIALS_FILE))
  )
}

export function projectCredentialsJson(password: string): string {
  return `${JSON.stringify(
    {
      android: {
        keystore: {
          keystorePath: `./${KEYSTORE_FILE}`,
          keystorePassword: password,
          keyAlias: KEY_ALIAS,
          keyPassword: password,
        },
      },
    },
    null,
    2,
  )}\n`
}

export function ensureGitignoreEntries(directory: string): void {
  const file = join(directory, '.gitignore')
  const current = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const lines = new Set(current.split(/\r?\n/).map((line) => line.trim()))
  const missing = [KEYSTORE_FILE, CREDENTIALS_FILE].filter((entry) => !lines.has(entry))
  if (missing.length === 0) return
  const separator = current.length > 0 && !current.endsWith('\n') ? '\n' : ''
  appendFileSync(file, `${separator}${missing.join('\n')}\n`)
}

function redact(text: string, secret?: string): string {
  return secret ? text.split(secret).join('***') : text
}

/**
 * execFileSync errors embed the full command line (including -storepass) in
 * `message`, so only stderr is ever surfaced, with the password redacted.
 */
function errorMessage(error: unknown, secret?: string): string {
  if (!(error instanceof Error)) return redact(String(error), secret)
  const execError = error as Error & { stderr?: Buffer | string; status?: number | null }
  if (execError.stderr !== undefined || execError.status !== undefined) {
    const detail = execError.stderr
      ? execError.stderr.toString().trim().split('\n').at(-1) ?? ''
      : ''
    return redact(detail ? `keytool a échoué : ${detail}` : 'keytool a échoué.', secret)
  }
  return redact(error.message, secret)
}

/**
 * Generates release.keystore + credentials.json when they are both missing.
 * An existing pair is reused untouched; a partial pair is an error because
 * overwriting the keystore would make Play Store updates impossible.
 */
export function ensureAndroidKeystore(
  directory: string,
  options: KeystoreOptions = {},
): AutoKeystore {
  const keystorePath = join(directory, KEYSTORE_FILE)
  const credentialsPath = join(directory, CREDENTIALS_FILE)
  const hasKeystoreFile = existsSync(keystorePath)
  const hasCredentialsFile = existsSync(credentialsPath)

  if (hasKeystoreFile && hasCredentialsFile) {
    return { created: false, directory, keystorePath, credentialsPath }
  }
  if (hasKeystoreFile || hasCredentialsFile) {
    const present = hasKeystoreFile ? KEYSTORE_FILE : CREDENTIALS_FILE
    const missing = hasKeystoreFile ? CREDENTIALS_FILE : KEYSTORE_FILE
    throw new Error(
      `${present} existe sans ${missing}. Restaurez le fichier manquant depuis votre sauvegarde, ` +
        'ou supprimez les deux pour régénérer un keystore (les mises à jour Play Store seront alors perdues).',
    )
  }

  const keytool = (options.findKeytool ?? findKeytool)(options.javaHome)
  if (!keytool) {
    throw new Error(
      'keytool est introuvable. Installez un JDK (par exemple « sudo apt install openjdk-17-jdk ») ' +
        'ou renseignez JAVA_HOME dans Paramètres, puis relancez le build.',
    )
  }

  mkdirSync(directory, { recursive: true })
  const password = generateKeystorePassword()
  const args = [
    '-genkeypair',
    '-noprompt',
    '-storetype',
    'PKCS12',
    '-keystore',
    KEYSTORE_FILE,
    '-storepass',
    password,
    '-alias',
    KEY_ALIAS,
    '-keyalg',
    'RSA',
    '-keysize',
    '4096',
    '-validity',
    '10000',
    '-keypass',
    password,
    '-dname',
    'CN=ForgeLocal, OU=Android, O=ForgeLocal, L=Local, ST=Local, C=FR',
  ]

  try {
    ;(options.runKeytool ?? runKeytool)(keytool, args, directory)
    if (!existsSync(keystorePath)) {
      throw new Error('keytool n’a produit aucun fichier release.keystore.')
    }
  } catch (error) {
    rmSync(keystorePath, { force: true })
    throw new Error(`Génération du keystore impossible : ${errorMessage(error, password)}`)
  }

  try {
    writeFileSync(credentialsPath, projectCredentialsJson(password), { mode: 0o600 })
    chmodSync(credentialsPath, 0o600)
  } catch (error) {
    // Never leave a keystore without its password or vice versa.
    rmSync(keystorePath, { force: true })
    rmSync(credentialsPath, { force: true })
    throw new Error(`Écriture de credentials.json impossible : ${errorMessage(error, password)}`)
  }

  try {
    ensureGitignoreEntries(directory)
  } catch (error) {
    // A read-only .gitignore must not destroy an otherwise valid keystore.
    options.log?.(`Attention : .gitignore non mis à jour (${errorMessage(error)}).`)
  }

  options.log?.(`Keystore Android généré dans ${directory} (alias ${KEY_ALIAS}).`)
  return { created: true, directory, keystorePath, credentialsPath }
}

export function copyKeystore(source: string, destination: string): void {
  if (!hasKeystore(source)) {
    throw new Error(`Keystore incomplet dans ${source} (${KEYSTORE_FILE} et ${CREDENTIALS_FILE} requis).`)
  }
  mkdirSync(destination, { recursive: true })
  for (const name of [KEYSTORE_FILE, CREDENTIALS_FILE]) {
    const from = resolve(source, name)
    const to = resolve(destination, name)
    if (from !== to) copyFileSync(from, to)
    chmodSync(to, 0o600)
  }
}

/** Local projects keep the keystore in their own folder; clones use ForgeLocal's home. */
export function projectKeystoreDir(
  project: Pick<Project, 'id' | 'source' | 'sourceType'>,
  home: string,
): string {
  return project.sourceType === 'local'
    ? resolveLocalSource(project.source)
    : join(home, 'keystores', 'auto', String(project.id))
}

export function exportProjectKeystore(
  project: Pick<Project, 'id' | 'source' | 'sourceType'>,
  home: string,
  destination: string,
): { directory: string; keystorePath: string; credentialsPath: string } {
  const source = projectKeystoreDir(project, home)
  if (!hasKeystore(source)) {
    throw new Error(
      'Aucun keystore généré pour ce projet. Lancez un build EAS local pour le créer.',
    )
  }
  const directory = resolve(destination)
  copyKeystore(source, directory)
  return {
    directory,
    keystorePath: join(directory, KEYSTORE_FILE),
    credentialsPath: join(directory, CREDENTIALS_FILE),
  }
}
