import { execFile } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { statfs } from 'node:fs/promises'
import { cpus, freemem, totalmem } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { SystemCheck, SystemCheckItem } from '@forgelocal/shared'
import type { AppConfig } from '../config.js'
import { detectedPaths } from '../config.js'
import { findOnPath } from '../lib/exec.js'

const run = promisify(execFile)

async function version(command: string, args: string[]): Promise<string | null> {
  try {
    const { stdout, stderr } = await run(command, args, { timeout: 10_000 })
    return `${stdout}${stderr}`.trim()
  } catch {
    return null
  }
}

function item(
  id: string,
  label: string,
  state: SystemCheckItem['state'],
  value: string | null,
  message: string,
): SystemCheckItem {
  return { id, label, state, value, message }
}

async function checkNode(): Promise<SystemCheckItem> {
  const major = Number(process.versions.node.split('.')[0])
  return major >= 20
    ? item('node', 'Node.js', 'ok', `v${process.versions.node}`, 'Node.js 20 ou plus est installé.')
    : item('node', 'Node.js', 'missing', `v${process.versions.node}`, 'Node.js 20 ou plus est requis.')
}

async function checkJava(javaHome: string | null): Promise<SystemCheckItem> {
  const java = javaHome ? join(javaHome, 'bin', 'java') : findOnPath('java')
  if (!java) {
    return item('java', 'Java 17', 'missing', null, 'Java 17 est introuvable. Installez openjdk-17-jdk.')
  }
  const output = await version(java, ['-version'])
  if (!output) {
    return item('java', 'Java 17', 'missing', null, `Impossible d'exécuter ${java}.`)
  }
  const match = output.match(/version "([^"]+)"/)
  const raw = match?.[1] ?? output.split('\n')[0] ?? ''
  const major = Number(raw.split('.')[0])
  if (major === 17) {
    return item('java', 'Java 17', 'ok', `Java ${raw}`, 'Java 17 est prêt pour Gradle.')
  }
  return item(
    'java',
    'Java 17',
    'warn',
    `Java ${raw}`,
    `Java 17 est attendu (trouvé ${raw}). Renseignez le chemin de Java 17 dans les réglages.`,
  )
}

async function checkAndroid(androidHome: string | null): Promise<SystemCheckItem[]> {
  if (!androidHome || !existsSync(androidHome)) {
    return [
      item(
        'android-home',
        'Android SDK',
        'missing',
        androidHome,
        'SDK Android introuvable. Installez cmdline-tools puis définissez ANDROID_HOME.',
      ),
    ]
  }

  const results: SystemCheckItem[] = []
  for (const dir of ['platform-tools', 'build-tools', 'platforms'] as const) {
    const path = join(androidHome, dir)
    let state: SystemCheckItem['state'] = existsSync(path) ? 'ok' : 'missing'
    let value: string | null = path
    if (state === 'ok') {
      if (dir === 'platform-tools') {
        value = existsSync(join(path, 'adb')) ? 'adb' : path
      } else {
        const entries = readdirSync(path)
          .filter((entry) => !entry.startsWith('.'))
          .sort()
        value = entries.at(-1) ?? path
        if (entries.length === 0) state = 'warn'
      }
    }
    results.push(
      item(
        `android-${dir}`,
        dir === 'platform-tools' ? 'Android platform-tools' : dir === 'build-tools' ? 'Android build-tools' : 'Android platforms',
        state,
        value,
        state === 'ok'
          ? `${dir} est présent dans le SDK.`
          : `Le dossier ${dir} est manquant dans ${androidHome}. Lancez sdkmanager.`,
      ),
    )
  }

  const licenses = join(androidHome, 'licenses')
  const accepted = existsSync(licenses) && readdirSync(licenses).length > 0
  results.push(
    item(
      'android-licenses',
      'Licences Android',
      accepted ? 'ok' : 'missing',
      licenses,
      accepted ? 'Les licences du SDK sont acceptées.' : 'Lancez « sdkmanager --licenses » et acceptez les licences.',
    ),
  )
  return results
}

async function checkEas(): Promise<SystemCheckItem> {
  const direct = findOnPath('eas')
  const output = direct ? await version(direct, ['--version']) : null
  if (output) {
    const v = output.match(/\d+\.\d+\.\d+[\w.-]*/)?.[0] ?? output.split('\n')[0] ?? null
    return item('eas', 'eas-cli', 'ok', v, 'eas-cli est installé pour les builds locaux.')
  }
  const npx = await version('npx', ['--no-install', 'eas-cli', '--version'])
  const v = npx?.match(/\d+\.\d+\.\d+[\w.-]*/)?.[0] ?? null
  if (v) return item('eas', 'eas-cli', 'ok', `${v} (npx)`, 'eas-cli est disponible via npx.')
  return item('eas', 'eas-cli', 'missing', null, 'eas-cli introuvable. Installez-le avec « npm install -g eas-cli ».')
}

async function checkGit(): Promise<SystemCheckItem> {
  const output = await version('git', ['--version'])
  const v = output?.match(/\d+\.\d+\.\d+/)?.[0] ?? null
  return v
    ? item('git', 'Git', 'ok', v, 'Git est installé pour les sources distantes.')
    : item('git', 'Git', 'missing', null, 'Git est requis pour les projets distants.')
}

async function checkDisk(config: AppConfig): Promise<SystemCheckItem> {
  try {
    const stats = await statfs(config.home)
    const freeGb = (stats.bsize * stats.bavail) / 1024 ** 3
    const label = `${freeGb.toFixed(1)} Go libres`
    return freeGb < 20
      ? item('disk', 'Espace disque', 'warn', label, 'Moins de 20 Go libres : un build Gradle peut échouer faute de place.')
      : item('disk', 'Espace disque', 'ok', label, 'Espace disque suffisant pour un build.')
  } catch {
    return item('disk', 'Espace disque', 'warn', null, 'Espace disque indéterminé.')
  }
}

function checkMemory(): SystemCheckItem {
  const freeGb = freemem() / 1024 ** 3
  const totalGb = totalmem() / 1024 ** 3
  const cpuCount = cpus().length
  const value = `${freeGb.toFixed(1)} Go libres sur ${totalGb.toFixed(1)} Go · ${cpuCount} cœurs`
  return freeGb < 2 || cpuCount < 2
    ? item('memory', 'Mémoire', 'warn', value, 'Mémoire ou CPU limités : Gradle peut être lent ou échouer.')
    : item('memory', 'Mémoire', 'ok', value, 'Mémoire suffisante pour Gradle.')
}

export async function systemCheck(config: AppConfig): Promise<SystemCheck> {
  const { androidHome, javaHome } = detectedPaths()
  const items = [
    await checkNode(),
    await checkJava(javaHome),
    ...(await checkAndroid(androidHome)),
    await checkEas(),
    await checkGit(),
    await checkDisk(config),
    checkMemory(),
  ]
  return { ready: items.every((entry) => entry.state !== 'missing'), items }
}
