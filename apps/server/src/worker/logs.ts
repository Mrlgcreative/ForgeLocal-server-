import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BUILD_PHASES, type BuildPhase, type LogLevel, type LogLine } from '@forgelocal/shared'
import { maskSecrets } from '../security/crypto.js'
import type { AppConfig } from '../config.js'

const MAX_BATCH = 5
const FLUSH_INTERVAL_MS = 100

/** Les logs d'EAS Build préfixent chaque phase par un tag `[TAG]`. */
const PHASE_BY_TAG: Record<string, BuildPhase> = {
  START_BUILD: 'spin-up',
  SETUP_WORKINGDIR: 'spin-up',
  PREPARE_PROJECT: 'prepare-project',
  READ_EAS_JSON: 'read-eas-json',
  READ_PACKAGE_JSON: 'read-package-json',
  INSTALL_DEPENDENCIES: 'install-dependencies',
  READ_APP_CONFIG: 'read-app-config',
  RUN_EXPO_DOCTOR: 'run-expo-doctor',
  PREBUILD: 'prebuild',
  RESTORE_CACHE: 'restore-cache',
  PREPARE_CREDENTIALS: 'prepare-credentials',
  CONFIGURE_ANDROID_VERSION: 'configure-android-version',
  EAGER_BUNDLE: 'bundle-js',
  RUN_GRADLEW: 'run-gradlew',
  GRADLE_BUILD_PROFILE: 'gradle-build-profile',
  UPLOAD_APPLICATION_ARCHIVE: 'upload-archive',
  PREPARE_ARTIFACTS: 'upload-archive',
  SAVE_CACHE: 'save-cache',
  CACHE_STATS: 'cache-stats',
}

export function classifyLine(line: string): LogLevel {
  if (/\bBUILD FAILED\b/i.test(line)) return 'error'
  if (/\bFAILURE:/i.test(line)) return 'error'
  if (/(^|\s)error:/i.test(line)) return 'error'
  if (/\bException\b/i.test(line) || /^fatal:/i.test(line) || /Traceback \(most recent call last\)/.test(line)) {
    return 'error'
  }
  if (/\bBUILD SUCCESS(?:FUL)?\b|Build finished|Successfully (?:installed|built)|✓/i.test(line)) return 'ok'
  if (/\bwarning:/i.test(line) || /\bdeprecat(?:ed|ion)\b/i.test(line) || /^\s*warn\b/i.test(line)) return 'warn'
  return 'info'
}

export function logFilePath(config: AppConfig, buildId: number): string {
  return join(config.logsDir, `${buildId}.log`)
}

export class BuildLog {
  readonly file: string
  /** Phase courante, estampillée sur chaque ligne écrite. */
  phase: BuildPhase | undefined
  private queue: LogLine[] = []
  private timer: NodeJS.Timeout | null = null
  private readonly errorLines: string[] = []

  constructor(
    file: string,
    private readonly onBatch: (lines: LogLine[]) => void,
    private readonly secrets: string[] = [],
  ) {
    this.file = file
    writeFileSync(file, '')
  }

  write(level: LogLevel, message: string): void {
    const tag = /^\[([A-Z0-9_]+)\]/.exec(message)?.[1]
    if (tag && PHASE_BY_TAG[tag]) this.phase = PHASE_BY_TAG[tag]
    const masked = maskSecrets(message, this.secrets)
    const line: LogLine = {
      ts: new Date().toISOString(),
      level,
      line: masked,
      ...(this.phase ? { phase: this.phase } : {}),
    }
    if (level === 'error') {
      this.errorLines.push(masked)
      if (this.errorLines.length > 5) this.errorLines.shift()
    }
    appendFileSync(this.file, `${JSON.stringify(line)}\n`)
    this.queue.push(line)
    if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), FLUSH_INTERVAL_MS)
      this.timer.unref()
    }
  }

  info(message: string): void {
    this.write(classifyLine(message), message)
  }

  errorSummary(fallback: string): string {
    if (this.errorLines.length === 0) return fallback
    return this.errorLines.join('\n').slice(0, 2000)
  }

  close(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.flush(true)
  }

  private flush(all = false): void {
    this.timer = null
    if (this.queue.length === 0) return
    const batch = this.queue.splice(0, all ? this.queue.length : MAX_BATCH)
    this.onBatch(batch)
    if (this.queue.length > 0 && !all) {
      this.timer = setTimeout(() => this.flush(), FLUSH_INTERVAL_MS)
      this.timer.unref()
    }
  }
}

export function readLogLines(file: string): LogLine[] {
  if (!existsSync(file)) return []
  const lines: LogLine[] = []
  for (const raw of readFileSync(file, 'utf8').split('\n')) {
    if (!raw.trim()) continue
    try {
      const parsed = JSON.parse(raw) as Partial<LogLine>
      if (typeof parsed.line === 'string' && typeof parsed.ts === 'string') {
        const level = parsed.level
        const phase = parsed.phase
        lines.push({
          ts: parsed.ts,
          level: level === 'ok' || level === 'warn' || level === 'error' ? level : 'info',
          line: parsed.line,
          ...(phase && (BUILD_PHASES as readonly string[]).includes(phase) ? { phase } : {}),
        })
      }
    } catch {
      lines.push({ ts: '', level: classifyLine(raw), line: raw })
    }
  }
  return lines
}

export function readLogText(file: string): string {
  return readLogLines(file)
    .map((entry) => (entry.ts ? `${entry.ts} ${entry.line}` : entry.line))
    .join('\n')
}
