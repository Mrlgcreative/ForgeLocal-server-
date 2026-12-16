import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface ForgeConsoleConfig {
  baseUrl: string
  projectKey: string
  apiKey: string
}

export interface AppConfig {
  repoRoot: string
  home: string
  dbPath: string
  artifactsDir: string
  logsDir: string
  workspacesDir: string
  keystoresDir: string
  webDist: string
  host: string
  port: number
  fakeRunner: boolean
  lan: boolean
  accessToken: string | null
  accessTokenFile: string
  forgeConsole: ForgeConsoleConfig | null
}

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '../../..')

function loadDotEnv(): void {
  const file = join(repoRoot, '.env')
  if (!existsSync(file)) return
  try {
    process.loadEnvFile(file)
  } catch {
    // A malformed .env must not prevent the server from starting.
  }
}

function detectJavaHome(): string | null {
  if (process.env.JAVA_HOME) return process.env.JAVA_HOME
  const base = '/usr/lib/jvm'
  if (!existsSync(base)) return null
  const candidates = readdirSync(base)
    .filter((name) => name.startsWith('java-17'))
    .sort()
  return candidates.length > 0 ? join(base, candidates[0]!) : null
}

function detectAndroidHome(): string | null {
  if (process.env.ANDROID_HOME) return process.env.ANDROID_HOME
  if (process.env.ANDROID_SDK_ROOT) return process.env.ANDROID_SDK_ROOT
  const fallback = join(homedir(), 'Android', 'Sdk')
  return existsSync(fallback) ? fallback : null
}

export function loadConfig(): AppConfig {
  loadDotEnv()

  const home = resolve(process.env.FORGELOCAL_HOME || join(homedir(), 'forgelocal'))
  const artifactsDir = resolve(process.env.FORGELOCAL_ARTIFACTS_DIR || join(home, 'artifacts'))
  const lan = process.env.FORGELOCAL_LAN === '1' || process.argv.includes('--lan')
  const port = Number(process.env.FORGELOCAL_PORT || 8420)

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Port invalide : ${process.env.FORGELOCAL_PORT}`)
  }
  if (!isAbsolute(artifactsDir)) {
    throw new Error(`FORGELOCAL_ARTIFACTS_DIR doit être un chemin absolu (${artifactsDir})`)
  }

  for (const dir of ['data', 'logs', 'workspaces', 'keystores']) {
    mkdirSync(join(home, dir), { recursive: true })
  }
  mkdirSync(artifactsDir, { recursive: true })

  const accessTokenFile = join(home, 'access-token')
  const accessToken = lan ? readOrCreateToken(accessTokenFile) : null
  const forgeProjectKey = process.env.FORGECONSOLE_PROJECT_KEY?.trim() ?? ''
  const forgeApiKey = process.env.FORGECONSOLE_API_KEY?.trim() ?? ''
  const forgeConsole =
    forgeProjectKey && forgeApiKey
      ? {
          baseUrl: (process.env.FORGECONSOLE_BASE_URL?.trim() || 'https://forgeconsole.app').replace(/\/+$/, ''),
          projectKey: forgeProjectKey,
          apiKey: forgeApiKey,
        }
      : null

  return {
    repoRoot,
    home,
    dbPath: join(home, 'data', 'forgelocal.db'),
    artifactsDir,
    logsDir: join(home, 'logs'),
    workspacesDir: join(home, 'workspaces'),
    keystoresDir: join(home, 'keystores'),
    webDist: join(repoRoot, 'apps', 'web', 'dist'),
    host: process.env.FORGELOCAL_HOST || (lan ? '0.0.0.0' : '127.0.0.1'),
    port,
    fakeRunner: process.env.FORGELOCAL_FAKE_RUNNER === '1',
    lan,
    accessToken,
    accessTokenFile,
    forgeConsole,
  }
}

function readOrCreateToken(file: string): string {
  if (existsSync(file)) return readFileSync(file, 'utf8').trim()
  const token = randomBytes(24).toString('base64url')
  writeFileSync(file, `${token}\n`, { mode: 0o600 })
  return token
}

export function detectedPaths(): { androidHome: string | null; javaHome: string | null } {
  return { androidHome: detectAndroidHome(), javaHome: detectJavaHome() }
}
