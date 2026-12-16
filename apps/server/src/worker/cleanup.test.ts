import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import type { AppConfig } from '../config.js'
import type { Db } from '../db/index.js'
import { cleanupBuilds } from './cleanup.js'

let root: string | null = null

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true })
  root = null
})

function setup(count: number): { db: Db; config: AppConfig } {
  root = mkdtempSync(join(tmpdir(), 'forgelocal-cleanup-'))
  const db = new Database(':memory:')
  db.exec(readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8'))
  db.prepare("INSERT INTO projects (name, source, source_type) VALUES ('app', '/tmp/app', 'local')").run()
  const config = {
    artifactsDir: join(root, 'artifacts'),
    logsDir: join(root, 'logs'),
    workspacesDir: join(root, 'workspaces'),
  } as AppConfig
  mkdirSync(config.logsDir, { recursive: true })
  for (let id = 1; id <= count; id += 1) {
    const artifactDir = join(config.artifactsDir, 'app', String(id))
    mkdirSync(artifactDir, { recursive: true })
    const artifact = join(artifactDir, 'app.apk')
    writeFileSync(artifact, 'apk')
    const log = join(config.logsDir, `${id}.log`)
    writeFileSync(log, 'log')
    mkdirSync(join(config.workspacesDir, String(id)), { recursive: true })
    db.prepare(
      `INSERT INTO builds (project_id, profile, format, status, artifact_path, log_path)
       VALUES (1, 'preview', 'apk', ?, ?, ?)`,
    ).run(id === count ? 'running' : 'success', artifact, log)
  }
  return { db, config }
}

describe('cleanupBuilds', () => {
  it('supprime les plus anciens builds terminés, fichiers compris', () => {
    const { db, config } = setup(5)
    expect(cleanupBuilds(db, config, 2)).toBe(2)
    const ids = (db.prepare('SELECT id FROM builds ORDER BY id').all() as Array<{ id: number }>).map(
      (row) => row.id,
    )
    expect(ids).toEqual([3, 4, 5])
    expect(existsSync(join(config.artifactsDir, 'app', '1'))).toBe(false)
    expect(existsSync(join(config.logsDir, '1.log'))).toBe(false)
    expect(existsSync(join(config.workspacesDir, '1'))).toBe(false)
    expect(existsSync(join(config.artifactsDir, 'app', '4'))).toBe(true)
    db.close()
  })

  it('ne touche pas un build en cours ni un artefact hors dossier', () => {
    const { db, config } = setup(3)
    db.prepare("UPDATE builds SET artifact_path = '/etc/hostname' WHERE id = 1").run()
    expect(cleanupBuilds(db, config, 1)).toBe(1)
    const remaining = (db.prepare('SELECT id FROM builds ORDER BY id').all() as Array<{ id: number }>).map(
      (row) => row.id,
    )
    expect(remaining).toEqual([2, 3])
    expect(existsSync('/etc/hostname')).toBe(true)
    db.close()
  })
})
