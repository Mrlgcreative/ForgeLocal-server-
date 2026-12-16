import { readFileSync } from 'node:fs'
import Database from 'better-sqlite3'
import type {
  Build,
  BuildStatus,
  BuildStep,
  BuildWithProject,
  Project,
  SourceType,
} from '@forgelocal/shared'
import type { AppConfig } from '../config.js'
import { detectedPaths } from '../config.js'

export type Db = Database.Database

interface ProjectRow {
  id: number
  name: string
  source: string
  source_type: SourceType
  default_branch: string
  created_at: string
}

export interface BuildRow {
  id: number
  project_id: number
  platform: 'android' | 'ios'
  profile: string
  format: 'apk' | 'aab'
  branch: string | null
  commit_sha: string | null
  keystore_id: number | null
  clean_cache: number
  status: BuildStatus
  current_step: BuildStep | null
  progress: number
  artifact_path: string | null
  artifact_size: number | null
  log_path: string | null
  error_summary: string | null
  created_at: string
  started_at: string | null
  finished_at: string | null
  project_name?: string
}

const buildColumns: Record<keyof BuildUpdate, string> = {
  status: 'status',
  currentStep: 'current_step',
  progress: 'progress',
  artifactPath: 'artifact_path',
  artifactSize: 'artifact_size',
  logPath: 'log_path',
  errorSummary: 'error_summary',
  startedAt: 'started_at',
  finishedAt: 'finished_at',
  commitSha: 'commit_sha',
}

export interface BuildUpdate {
  status?: BuildStatus
  currentStep?: BuildStep | null
  progress?: number
  artifactPath?: string | null
  artifactSize?: number | null
  logPath?: string | null
  errorSummary?: string | null
  startedAt?: string | null
  finishedAt?: string | null
  commitSha?: string | null
}

export function openDatabase(config: AppConfig): Db {
  const db = new Database(config.dbPath)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8')
  db.exec(schema)
  const projectColumns = db.prepare('PRAGMA table_info(projects)').all() as Array<{ name: string }>
  if (!projectColumns.some((column) => column.name === 'forge_id')) {
    db.exec('ALTER TABLE projects ADD COLUMN forge_id TEXT')
  }
  seedSettings(db, config)
  return db
}

function seedSettings(db: Db, config: AppConfig): void {
  const detected = detectedPaths()
  const defaults: Record<string, string> = {
    android_home: detected.androidHome ?? '',
    java_home: detected.javaHome ?? '',
    artifacts_dir: config.artifactsDir,
    max_concurrent_builds: '1',
    auto_cleanup_enabled: '0',
    keep_builds_per_project: '10',
    build_mode: 'eas-local',
    build_timeout_minutes: '45',
    keep_failed_workspaces: '0',
  }
  const insert = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)')
  const tx = db.transaction(() => {
    for (const [key, value] of Object.entries(defaults)) insert.run(key, value)
  })
  tx()
}

export function getSettings(db: Db): Record<string, string> {
  const rows = db.prepare('SELECT key, value FROM settings').all() as Array<{ key: string; value: string }>
  return Object.fromEntries(rows.map((row) => [row.key, row.value]))
}

export function getSetting(db: Db, key: string): string | null {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined
  return row?.value ?? null
}

export function saveSettings(db: Db, values: Record<string, string>): void {
  const stmt = db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  )
  const tx = db.transaction(() => {
    for (const [key, value] of Object.entries(values)) stmt.run(key, value)
  })
  tx()
}

export function toProject(row: ProjectRow): Project {
  return {
    id: row.id,
    name: row.name,
    source: row.source,
    sourceType: row.source_type,
    defaultBranch: row.default_branch,
    createdAt: row.created_at,
  }
}

export function toBuild(row: BuildRow): Build {
  return {
    id: row.id,
    projectId: row.project_id,
    platform: row.platform,
    profile: row.profile,
    format: row.format,
    branch: row.branch,
    commitSha: row.commit_sha,
    keystoreId: row.keystore_id,
    cleanCache: row.clean_cache === 1,
    status: row.status,
    currentStep: row.current_step,
    progress: row.progress,
    artifactPath: row.artifact_path,
    artifactSize: row.artifact_size,
    logPath: row.log_path,
    errorSummary: row.error_summary,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  }
}

export function toBuildWithProject(row: BuildRow): BuildWithProject {
  return { ...toBuild(row), projectName: row.project_name ?? '' }
}

export function getProject(db: Db, id: number): Project | null {
  const row = db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as ProjectRow | undefined
  return row ? toProject(row) : null
}

export function getBuild(db: Db, id: number): Build | null {
  const row = db.prepare('SELECT * FROM builds WHERE id = ?').get(id) as BuildRow | undefined
  return row ? toBuild(row) : null
}

export function getBuildWithProject(db: Db, id: number): BuildWithProject | null {
  const row = db
    .prepare(
      'SELECT b.*, p.name AS project_name FROM builds b JOIN projects p ON p.id = b.project_id WHERE b.id = ?',
    )
    .get(id) as BuildRow | undefined
  return row ? toBuildWithProject(row) : null
}

export function getLastBuildForProject(db: Db, projectId: number): Build | null {
  const row = db
    .prepare('SELECT * FROM builds WHERE project_id = ? ORDER BY id DESC LIMIT 1')
    .get(projectId) as BuildRow | undefined
  return row ? toBuild(row) : null
}

export function updateBuild(db: Db, id: number, patch: BuildUpdate): void {
  const entries = Object.entries(patch).filter(([, value]) => value !== undefined) as Array<
    [keyof BuildUpdate, unknown]
  >
  if (entries.length === 0) return
  const params: Record<string, unknown> = { id }
  const sets = entries.map(([key, value]) => {
    params[key] = value
    const column = buildColumns[key]
    return key === 'progress' ? `${column} = MAX(${column}, @${key})` : `${column} = @${key}`
  })
  db.prepare(`UPDATE builds SET ${sets.join(', ')} WHERE id = @id`).run(params)
}
