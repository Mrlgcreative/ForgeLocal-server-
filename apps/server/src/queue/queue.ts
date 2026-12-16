import { rmSync } from 'node:fs'
import { join } from 'node:path'
import type { Build, BuildStatus, BuildStep } from '@forgelocal/shared'
import type { AppConfig } from '../config.js'
import type { Db } from '../db/index.js'
import { getBuild, getProject, getSetting, getSettings, updateBuild } from '../db/index.js'
import { envVarsForBuild } from '../routes/env-vars.js'
import { getKeystoreRow } from '../routes/keystores.js'
import type { Secrets } from '../security/crypto.js'
import { BuildLog, logFilePath } from '../worker/logs.js'
import { cleanupBuilds } from '../worker/cleanup.js'
import type { BuildContext, BuildKeystore, BuildRunner } from '../worker/types.js'
import type { WsHub } from '../ws/hub.js'

interface RunningEntry {
  controller: AbortController
  timedOut: boolean
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

export class BuildQueue {
  private readonly running = new Map<number, RunningEntry>()

  constructor(
    private readonly config: AppConfig,
    private readonly db: Db,
    private readonly hub: WsHub,
    private readonly runner: BuildRunner,
    private readonly secrets: Secrets,
  ) {}

  start(): void {
    const stale = this.db.prepare("SELECT id FROM builds WHERE status = 'running'").all() as Array<{ id: number }>
    for (const { id } of stale) {
      updateBuild(this.db, id, {
        status: 'failed',
        errorSummary: 'Interrompu par un redémarrage',
        finishedAt: new Date().toISOString(),
      })
      rmSync(join(this.config.workspacesDir, String(id)), { recursive: true, force: true })
    }
    this.cleanup()
    this.pump()
  }

  enqueue(): void {
    this.cleanup()
    this.pump()
  }

  stop(): void {
    for (const entry of this.running.values()) entry.controller.abort()
  }

  cancel(buildId: number): boolean {
    const entry = this.running.get(buildId)
    if (entry) {
      entry.controller.abort()
      return true
    }
    const build = getBuild(this.db, buildId)
    if (!build || build.status !== 'queued') return false
    updateBuild(this.db, buildId, { status: 'cancelled', finishedAt: new Date().toISOString() })
    this.hub.status(buildId, 'cancelled', build.currentStep, build.progress)
    this.hub.finished(buildId, 'cancelled')
    return true
  }

  workers(): { android: 'ready' | 'busy' | 'down'; ios: 'none' } {
    return { android: this.running.size > 0 ? 'busy' : 'ready', ios: 'none' }
  }

  private cleanup(): void {
    if (getSetting(this.db, 'auto_cleanup_enabled') !== '1') return
    const raw = Number(getSetting(this.db, 'keep_builds_per_project') ?? '10')
    cleanupBuilds(this.db, this.config, Number.isInteger(raw) && raw >= 0 ? raw : 10)
  }

  private pump(): void {
    const configured = Number(getSetting(this.db, 'max_concurrent_builds') ?? '1')
    const max = Number.isInteger(configured) && configured > 0 ? configured : 1
    while (this.running.size < max) {
      const row = this.db
        .prepare("SELECT id FROM builds WHERE status = 'queued' ORDER BY id LIMIT 1")
        .get() as { id: number } | undefined
      if (!row) break
      const build = getBuild(this.db, row.id)
      if (!build) break
      void this.execute(build)
    }
    const workers = this.workers()
    this.hub.workers(workers.android, workers.ios)
  }

  private async execute(build: Build): Promise<void> {
    const controller = new AbortController()
    const entry: RunningEntry = { controller, timedOut: false }
    this.running.set(build.id, entry)
    this.hub.workers('busy', 'none')

    const project = getProject(this.db, build.projectId)
    const settings = getSettings(this.db)
    const timeoutMinutes = Number(settings.build_timeout_minutes ?? '45') || 45
    if (!project) {
      updateBuild(this.db, build.id, {
        status: 'failed',
        errorSummary: `Projet ${build.projectId} introuvable.`,
        finishedAt: new Date().toISOString(),
      })
      this.running.delete(build.id)
      this.hub.status(build.id, 'failed', null, build.progress)
      this.hub.finished(build.id, 'failed')
      this.pump()
      return
    }

    const envVars = envVarsForBuild(this.db, this.secrets, build.projectId, build.profile)
    let keystore: BuildKeystore | null = null
    const secretValues = envVars.map((entry) => entry.value)
    if (build.keystoreId !== null) {
      const row = getKeystoreRow(this.db, build.keystoreId)
      if (row) {
        keystore = {
          filePath: row.file_path,
          alias: row.alias,
          storePassword: this.secrets.decrypt(row.store_password_enc),
          keyPassword: this.secrets.decrypt(row.key_password_enc),
        }
        secretValues.push(keystore.storePassword, keystore.keyPassword)
      }
    }

    const log = new BuildLog(logFilePath(this.config, build.id), (lines) => this.hub.logs(build.id, lines), secretValues)
    log.phase = 'waiting'

    let progress = build.progress
    let status: Exclude<BuildStatus, 'queued' | 'running'> = 'failed'

    const ctx: BuildContext = {
      build,
      project,
      config: this.config,
      settings,
      signal: controller.signal,
      keystore,
      envVars,
      log: {
        info: (message) => log.info(message),
        error: (message) => log.write('error', message),
        write: (level, message) => log.write(level, message),
      },
      step: (step: BuildStep, next?: number) => {
        if (next !== undefined && next > progress) progress = Math.min(100, next)
        updateBuild(this.db, build.id, { currentStep: step, progress })
        this.hub.status(build.id, 'running', step, progress)
      },
      phase: (phase) => {
        log.phase = phase
      },
      setCommit: (sha) => updateBuild(this.db, build.id, { commitSha: sha }),
    }

    const now = new Date().toISOString()
    updateBuild(this.db, build.id, {
      status: 'running',
      startedAt: now,
      logPath: logFilePath(this.config, build.id),
      currentStep: 'prepare',
      errorSummary: null,
    })
    this.hub.status(build.id, 'running', 'prepare', progress)

    const timer = setTimeout(() => {
      entry.timedOut = true
      log.write('error', `Délai maximal de ${timeoutMinutes} minutes dépassé.`)
      controller.abort()
    }, timeoutMinutes * 60_000)
    timer.unref()

    try {
      const result = await this.runner.runAndroid(build, ctx)
      log.info('Build terminé avec succès.')
      status = 'success'
      updateBuild(this.db, build.id, {
        status,
        currentStep: 'collect',
        progress: 100,
        artifactPath: result.artifactPath,
        artifactSize: result.artifactSize,
        commitSha: result.commitSha,
        finishedAt: new Date().toISOString(),
      })
    } catch (error) {
      const aborted = isAbortError(error) || controller.signal.aborted
      status = entry.timedOut ? 'failed' : aborted ? 'cancelled' : 'failed'
      const message = entry.timedOut
        ? `Délai maximal de ${timeoutMinutes} minutes dépassé.`
        : status === 'cancelled'
          ? 'Build annulé.'
          : error instanceof Error
            ? error.message
            : 'Échec inconnu du build.'
      log.write('error', message)
      updateBuild(this.db, build.id, {
        status,
        errorSummary: log.errorSummary(message),
        finishedAt: new Date().toISOString(),
      })
    } finally {
      clearTimeout(timer)
      const final = getBuild(this.db, build.id)
      log.close()
      this.running.delete(build.id)
      this.hub.status(build.id, status, final?.currentStep ?? null, final?.progress ?? progress)
      this.hub.finished(build.id, status)

      const keepWorkspace =
        status === 'failed' && getSetting(this.db, 'keep_failed_workspaces') === '1'
      if (!keepWorkspace) {
        rmSync(join(this.config.workspacesDir, String(build.id)), { recursive: true, force: true })
      }
      this.cleanup()
      this.pump()
    }
  }
}
