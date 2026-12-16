import { rmSync } from 'node:fs'
import { dirname, resolve, sep } from 'node:path'
import type { AppConfig } from '../config.js'
import type { Db } from '../db/index.js'

interface CleanupRow {
  id: number
  artifact_path: string | null
  log_path: string | null
}

function removeFile(path: string | null, allowedDir: string): void {
  if (!path) return
  const resolved = resolve(path)
  if (!resolved.startsWith(resolve(allowedDir) + sep)) return
  rmSync(resolved, { force: true })
}

/**
 * Deletes the oldest finished builds beyond `keepPerProject` for each project:
 * artifact, log, workspace and database row. Running or queued builds are kept.
 */
export function cleanupBuilds(db: Db, config: AppConfig, keepPerProject: number): number {
  const keep = Math.max(0, keepPerProject)
  const projects = db.prepare('SELECT id FROM projects').all() as Array<{ id: number }>
  const remove = db.prepare('DELETE FROM builds WHERE id = ?')
  let removed = 0
  for (const { id: projectId } of projects) {
    const rows = db
      .prepare(
        `SELECT id, artifact_path, log_path FROM builds
         WHERE project_id = ? AND status NOT IN ('queued', 'running')
         ORDER BY id DESC`,
      )
      .all(projectId) as CleanupRow[]
    for (const row of rows.slice(keep)) {
      if (row.artifact_path) {
        const resolved = resolve(row.artifact_path)
        if (resolved.startsWith(resolve(config.artifactsDir) + sep)) {
          rmSync(dirname(resolved), { recursive: true, force: true })
        }
      }
      removeFile(row.log_path, config.logsDir)
      rmSync(`${config.workspacesDir}/${row.id}`, { recursive: true, force: true })
      remove.run(row.id)
      removed += 1
    }
  }
  return removed
}
