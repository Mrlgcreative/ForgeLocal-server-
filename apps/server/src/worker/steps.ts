import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, join } from 'node:path'
import { tmpdir, userInfo } from 'node:os'
import type { AppConfig } from '../config.js'
import { spawnCommand } from '../lib/exec.js'
import { resolveLocalSource } from '../lib/paths.js'
import { cloneRepository } from './git.js'
import { readEasProfilesForProject } from './eas.js'
import {
  copyKeystore,
  ensureAndroidKeystore,
  hasKeystore,
  projectKeystoreDir,
} from './keystore.js'
import {
  artifactFileName,
  type BuildContext,
  type BuildKeystore,
  type BuildResult,
} from './types.js'

const EXCLUDED = new Set(['node_modules', 'android', 'ios', '.git', '.expo', 'dist', 'build'])

export function safeProjectSlug(name: string): string {
  return name.replace(/[^a-z0-9-_]/g, '-')
}

function workspaceOf(ctx: BuildContext): string {
  return join(ctx.config.workspacesDir, String(ctx.build.id))
}

function copyProject(source: string, destination: string): void {
  cpSync(source, destination, {
    recursive: true,
    filter: (path) => path === source || !EXCLUDED.has(basename(path)),
  })
}

/** Serializes variables for a dotenv file, quoting values so spaces and `#` survive. */
export function envFileContent(vars: Array<{ name: string; value: string }>): string {
  if (vars.length === 0) return ''
  return `${vars.map(({ name, value }) => `${name}=${JSON.stringify(value)}`).join('\n')}\n`
}

function writeEnvFile(workspace: string, vars: Array<{ name: string; value: string }>): void {
  if (vars.length === 0) return
  const file = join(workspace, '.env')
  const names = new Set(vars.map((entry) => entry.name))
  const kept = existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => line.trim().length > 0 && !names.has(line.split('=')[0]!.trim()))
    : []
  const added = envFileContent(vars).trimEnd().split('\n')
  writeFileSync(file, `${[...kept, ...added].join('\n')}\n`, { mode: 0o600 })
}

async function prepare(ctx: BuildContext): Promise<{ workspace: string; commitSha: string | null }> {
  ctx.step('prepare', 2)
  ctx.phase('spin-up')
  const workspace = workspaceOf(ctx)
  rmSync(workspace, { recursive: true, force: true })
  mkdirSync(workspace, { recursive: true })

  let commitSha: string | null = ctx.build.commitSha
  if (ctx.project.sourceType === 'local') {
    const source = resolveLocalSource(ctx.project.source)
    if (!existsSync(source)) throw new Error(`Le dossier source est introuvable : ${source}`)
    ctx.log.info(`Copie de ${source} vers ${workspace}`)
    copyProject(source, workspace)
  } else {
    const branch = ctx.build.branch || ctx.project.defaultBranch
    ctx.log.info(`Clonage de ${ctx.project.source} (branche ${branch})`)
    const sha = await cloneRepository(ctx.project.source, branch, workspace, {
      signal: ctx.signal,
      onLine: (line) => ctx.log.info(line),
    })
    commitSha = sha
    ctx.setCommit(sha)
    ctx.log.info(`Commit ${sha}`)
  }

  if (!existsSync(join(workspace, 'package.json'))) {
    throw new Error('Le projet ne contient pas de package.json à la racine.')
  }
  writeEnvFile(workspace, ctx.envVars)
  if (ctx.envVars.length > 0) {
    ctx.log.info(`${ctx.envVars.length} variable(s) d’environnement écrite(s) dans .env`)
  }
  ctx.step('prepare', 10)
  return { workspace, commitSha }
}

function detectPackageManager(workspace: string): { command: string; args: string[] } {
  if (existsSync(join(workspace, 'pnpm-lock.yaml'))) {
    return { command: 'pnpm', args: ['install', '--frozen-lockfile'] }
  }
  if (existsSync(join(workspace, 'yarn.lock'))) {
    return { command: 'yarn', args: ['install', '--frozen-lockfile'] }
  }
  // Connexions lentes : timeouts longs et retries plutôt que l'échec ETIMEDOUT par défaut
  const npmNet = ['--fetch-timeout=600000', '--fetch-retries=5', '--fetch-retry-maxtimeout=120000']
  if (existsSync(join(workspace, 'package-lock.json'))) {
    return { command: 'npm', args: ['ci', '--no-audit', '--no-fund', ...npmNet] }
  }
  return { command: 'npm', args: ['install', '--no-audit', '--no-fund', ...npmNet] }
}

async function install(ctx: BuildContext, workspace: string): Promise<void> {
  ctx.step('install', 12)
  ctx.phase('install-dependencies')
  if (ctx.build.cleanCache) {
    ctx.log.info('Nettoyage du cache Gradle du projet')
    rmSync(join(workspace, 'android', '.gradle'), { recursive: true, force: true })
    rmSync(join(workspace, 'android', 'build'), { recursive: true, force: true })
  }
  const { command, args } = detectPackageManager(workspace)
  ctx.log.info(`Installation des dépendances : ${command} ${args.join(' ')}`)
  ctx.step('install', 15)
  await spawnCommand(command, args, {
    cwd: workspace,
    signal: ctx.signal,
    env: buildEnv(ctx),
    onLine: (line) => ctx.log.info(line),
  })
  ctx.step('install', 30)
}

function buildEnv(ctx: BuildContext): NodeJS.ProcessEnv {
  const env = { ...process.env }
  const javaHome = ctx.settings.java_home
  const androidHome = ctx.settings.android_home
  if (javaHome) {
    env.JAVA_HOME = javaHome
    env.PATH = `${join(javaHome, 'bin')}:${env.PATH ?? ''}`
  }
  if (androidHome) {
    env.ANDROID_HOME = androidHome
    env.ANDROID_SDK_ROOT = androidHome
  }
  for (const { name, value } of ctx.envVars) env[name] = value
  // npm exports its own config as npm_config_* to lifecycle scripts. A project-scoped
  // option inherited from the shell that launched ForgeLocal breaks workspace installs.
  delete env.npm_config_allow_scripts
  delete env.NPM_CONFIG_ALLOW_SCRIPTS
  env.CI = '1'
  return env
}

function easCommand(): string[] {
  // npx --no-install avoids an interactive download in a non-interactive build.
  return ['npx', '--no-install', 'eas-cli']
}

function sweepStaleEntries(dir: string): void {
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry)
    try {
      if (Date.now() - statSync(path).mtimeMs > 6 * 60 * 60 * 1000) {
        rmSync(path, { recursive: true, force: true })
      }
    } catch {
      // entry removed concurrently - nothing to do
    }
  }
}

/** eas-cli leaves several GB per failed build behind - sweep stale ones so they don't fill the disk. */
function sweepStaleEasTempDirs(config: AppConfig): void {
  const root = join(tmpdir(), userInfo().username)
  for (const name of ['eas-build-local-nodejs', 'eas-cli-nodejs']) sweepStaleEntries(join(root, name))
  sweepStaleEntries(join(config.home, 'eas-tmp'))
}

/** Serializes local Android credentials for eas-cli (never logged). */
export function credentialsJson(keystore: BuildKeystore): string {
  return JSON.stringify(
    {
      android: {
        keystore: {
          keystorePath: keystore.filePath,
          keystorePassword: keystore.storePassword,
          keyAlias: keystore.alias,
          keyPassword: keystore.keyPassword,
        },
      },
    },
    null,
    2,
  )
}

/** Forces `credentialsSource: local` on the workspace eas.json profile. */
export function enableLocalCredentials(
  easJson: unknown,
  profile: string,
): Record<string, unknown> {
  const root =
    easJson && typeof easJson === 'object' && !Array.isArray(easJson)
      ? (easJson as Record<string, unknown>)
      : {}
  const build =
    root.build && typeof root.build === 'object' && !Array.isArray(root.build)
      ? (root.build as Record<string, unknown>)
      : {}
  const entry =
    build[profile] && typeof build[profile] === 'object' && !Array.isArray(build[profile])
      ? (build[profile] as Record<string, unknown>)
      : {}
  entry.credentialsSource = 'local'
  build[profile] = entry
  root.build = build
  return root
}

function writeLocalCredentialsSource(workspace: string, profile: string): void {
  const easFile = join(workspace, 'eas.json')
  const easJson = existsSync(easFile) ? JSON.parse(readFileSync(easFile, 'utf8')) : {}
  writeFileSync(easFile, `${JSON.stringify(enableLocalCredentials(easJson, profile), null, 2)}\n`)
}

function prepareEasCredentials(
  workspace: string,
  profile: string,
  keystore: BuildKeystore,
): string {
  const credentials = join(workspace, 'credentials.json')
  writeFileSync(credentials, credentialsJson(keystore), { mode: 0o600 })
  writeLocalCredentialsSource(workspace, profile)
  return credentials
}

/**
 * EAS local can sign without asking: reuse release.keystore/credentials.json from
 * the project, or generate a stable pair in the project folder first.
 */
function prepareAutoCredentials(ctx: BuildContext, workspace: string, profile: string): string {
  if (hasKeystore(workspace)) {
    ctx.log.info('Keystore Android existant réutilisé (release.keystore + credentials.json).')
  } else {
    const directory = projectKeystoreDir(ctx.project, ctx.config.home)
    const result = ensureAndroidKeystore(directory, {
      javaHome: ctx.settings.java_home,
      log: (message) => ctx.log.info(message),
    })
    if (!result.created) ctx.log.info('Keystore Android existant réutilisé.')
    copyKeystore(directory, workspace)
  }
  writeLocalCredentialsSource(workspace, profile)
  return join(workspace, 'credentials.json')
}

/** Gradle init script: reads signing material from the child process environment. */
export function signingInitScript(): string {
  return `// Généré par ForgeLocal : signature de la release avec le keystore choisi.
allprojects { current ->
  current.afterEvaluate {
    if (current.plugins.hasPlugin('com.android.application')) {
      current.android {
        signingConfigs {
          forgelocalRelease {
            storeFile file(System.getenv('FORGELOCAL_KEYSTORE_FILE'))
            storePassword System.getenv('FORGELOCAL_KEYSTORE_PASSWORD')
            keyAlias System.getenv('FORGELOCAL_KEY_ALIAS')
            keyPassword System.getenv('FORGELOCAL_KEY_PASSWORD')
          }
        }
        buildTypes {
          release {
            signingConfig signingConfigs.forgelocalRelease
          }
        }
      }
    }
  }
}
`
}

async function compileGradle(ctx: BuildContext, workspace: string): Promise<string> {
  if (!ctx.keystore) throw new Error('Le mode gradle nécessite un keystore configuré.')
  ctx.step('compile', 32)
  ctx.phase('prebuild')
  ctx.log.info('$ npx --no-install expo prebuild --platform android --no-install --clean')
  await spawnCommand(
    'npx',
    ['--no-install', 'expo', 'prebuild', '--platform', 'android', '--no-install', '--clean'],
    {
      cwd: workspace,
      signal: ctx.signal,
      env: buildEnv(ctx),
      onLine: (line) => ctx.log.info(line),
    },
  )

  const androidDir = join(workspace, 'android')
  if (!existsSync(join(androidDir, 'gradlew'))) {
    throw new Error('expo prebuild n’a pas produit le projet Android (android/gradlew manquant).')
  }

  const initScript = join(workspace, 'forgelocal-signing.gradle')
  writeFileSync(initScript, signingInitScript(), { mode: 0o600 })

  // Réseau lent : sans ça, Gradle abandonne sur un simple "Read timed out" au téléchargement des dépendances
  appendFileSync(
    join(androidDir, 'gradle.properties'),
    [
      '',
      '# ForgeLocal : timeouts réseau Gradle',
      'systemProp.org.gradle.internal.http.connectionTimeout=120000',
      'systemProp.org.gradle.internal.http.socketTimeout=120000',
      'systemProp.org.gradle.internal.repository.max.retries=6',
      '',
    ].join('\n'),
  )

  const env = buildEnv(ctx)
  env.FORGELOCAL_KEYSTORE_FILE = ctx.keystore.filePath
  env.FORGELOCAL_KEYSTORE_PASSWORD = ctx.keystore.storePassword
  env.FORGELOCAL_KEY_ALIAS = ctx.keystore.alias
  env.FORGELOCAL_KEY_PASSWORD = ctx.keystore.keyPassword

  const task = ctx.build.format === 'apk' ? 'assembleRelease' : 'bundleRelease'
  ctx.phase('run-gradlew')
  ctx.log.info(`$ ./gradlew ${task} --no-daemon --init-script forgelocal-signing.gradle`)
  let estimate = 35
  await spawnCommand(join(androidDir, 'gradlew'), [task, '--no-daemon', '--init-script', initScript], {
    cwd: androidDir,
    signal: ctx.signal,
    env,
    onLine: (line) => {
      ctx.log.info(line)
      if (/^> Task /i.test(line)) {
        estimate = Math.min(88, estimate + 2)
        ctx.step('compile', estimate)
      }
    },
  })

  const artifact =
    ctx.build.format === 'apk'
      ? join(androidDir, 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk')
      : join(androidDir, 'app', 'build', 'outputs', 'bundle', 'release', 'app-release.aab')
  if (!existsSync(artifact)) throw new Error(`Gradle n’a pas produit ${basename(artifact)}.`)
  ctx.step('compile', 90)
  return artifact
}

async function compileEasLocal(ctx: BuildContext, workspace: string): Promise<string> {
  const profiles = await readEasProfilesForProject(ctx.project, ctx.build.branch)
  const profile = profiles.find((entry) => entry.name === ctx.build.profile)
  if (!profile) {
    throw new Error(`Le profil « ${ctx.build.profile} » n’existe pas dans eas.json.`)
  }

  const output = join(workspace, artifactFileName(ctx.build.format))
  const [command, ...prefix] = easCommand()
  const args = [
    ...prefix,
    'build',
    '--platform',
    'android',
    '--profile',
    ctx.build.profile,
    '--local',
    '--non-interactive',
    '--output',
    output,
  ]
  ctx.step('compile', 32)
  ctx.phase('waiting')
  ctx.log.info(`$ ${command} ${args.join(' ')}`)
  sweepStaleEasTempDirs(ctx.config)

  const credentials = ctx.keystore
    ? prepareEasCredentials(workspace, ctx.build.profile, ctx.keystore)
    : prepareAutoCredentials(ctx, workspace, ctx.build.profile)
  const env = buildEnv(ctx)
  // /tmp est un tmpfs soumis à un quota utilisateur (12 G sur cette machine) et le build EAS pèse
  // plus que ça. Chemin dédié hors du workspace : eas-cli copie le projet, un TMPDIR interne
  // provoquerait une copie récursive dans elle-même.
  const easTmp = join(ctx.config.home, 'eas-tmp', String(ctx.build.id))
  rmSync(easTmp, { recursive: true, force: true })
  mkdirSync(easTmp, { recursive: true })
  env.TMPDIR = easTmp
  // node-fetch d'eas-cli + Happy Eyeballs : l'IPv6 d'api.expo.dev échoue par intermittence, forcer IPv4.
  env.NODE_OPTIONS = [env.NODE_OPTIONS, '--dns-result-order=ipv4first'].filter(Boolean).join(' ')
  let estimate = 32
  let tasks = 0
  try {
    await spawnCommand(command, args, {
      cwd: workspace,
      signal: ctx.signal,
      env,
      onLine: (line) => {
        ctx.log.info(line)
        if (/^> Task |^Task :/i.test(line)) {
          tasks += 1
          estimate = Math.min(88, 35 + tasks * 2)
          ctx.step('compile', estimate)
        }
      },
    })
  } finally {
    if (credentials) rmSync(credentials, { force: true })
    rmSync(easTmp, { recursive: true, force: true })
  }

  if (!existsSync(output)) {
    throw new Error(`Le build s’est terminé sans produire ${basename(output)}.`)
  }
  ctx.step('compile', 90)
  return output
}

async function compile(ctx: BuildContext, workspace: string): Promise<string> {
  return (ctx.settings.build_mode ?? 'eas-local') === 'gradle'
    ? compileGradle(ctx, workspace)
    : compileEasLocal(ctx, workspace)
}

async function sign(ctx: BuildContext, workspace: string, artifact: string): Promise<void> {
  ctx.step('sign', 92)
  ctx.phase('upload-archive')
  const androidHome = ctx.settings.android_home
  if (!androidHome) throw new Error('Android SDK introuvable : impossible de vérifier la signature.')

  if (ctx.build.format === 'apk') {
    const buildTools = join(androidHome, 'build-tools')
    const version = existsSync(buildTools) ? readdirSync(buildTools).sort().at(-1) : undefined
    if (!version) throw new Error('build-tools Android introuvable pour vérifier la signature.')
    const apksigner = join(buildTools, version, 'apksigner')
    ctx.log.info(`Vérification de la signature APK : ${apksigner}`)
    await spawnCommand(apksigner, ['verify', '--print-certs', artifact], {
      cwd: workspace,
      signal: ctx.signal,
      env: buildEnv(ctx),
      onLine: (line) => ctx.log.info(line),
    })
  } else {
    const jarsigner = ctx.settings.java_home
      ? join(ctx.settings.java_home, 'bin', 'jarsigner')
      : 'jarsigner'
    ctx.log.info('Vérification de la signature AAB')
    await spawnCommand(jarsigner, ['-verify', artifact], {
      cwd: workspace,
      signal: ctx.signal,
      env: buildEnv(ctx),
      onLine: (line) => ctx.log.info(line),
    })
  }
  ctx.step('sign', 95)
}

export function collectArtifact(
  ctx: BuildContext,
  artifact: string,
  format: string,
  commitSha: string | null,
): BuildResult {
  const size = statSync(artifact).size
  const destinationDir = join(ctx.config.artifactsDir, safeProjectSlug(ctx.project.name), String(ctx.build.id))
  mkdirSync(destinationDir, { recursive: true })
  const destination = join(destinationDir, `app.${format}`)
  renameSync(artifact, destination)
  ctx.phase('upload-archive')
  ctx.log.info(`Artefact enregistré : ${destination}`)
  ctx.step('collect', 100)
  return { artifactPath: destination, artifactSize: size, commitSha }
}

export async function runAndroidBuild(ctx: BuildContext): Promise<BuildResult> {
  const { workspace, commitSha } = await prepare(ctx)
  await install(ctx, workspace)
  const artifact = await compile(ctx, workspace)
  await sign(ctx, workspace, artifact)
  ctx.step('collect', 96)
  return collectArtifact(ctx, artifact, ctx.build.format, commitSha)
}
