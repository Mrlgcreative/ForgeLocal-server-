import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AppConfig } from '../config.js'
import { getBuild, openDatabase, updateBuild, type Db } from './index.js'

const dirs: string[] = []

function testConfig(): AppConfig {
  const home = mkdtempSync(join(tmpdir(), 'forgelocal-test-'))
  dirs.push(home)
  return {
    repoRoot: home,
    home,
    dbPath: join(home, 'test.db'),
    artifactsDir: join(home, 'artifacts'),
    logsDir: join(home, 'logs'),
    workspacesDir: join(home, 'workspaces'),
    keystoresDir: join(home, 'keystores'),
    webDist: join(home, 'web'),
    host: '127.0.0.1',
    port: 0,
    fakeRunner: true,
    lan: false,
    accessToken: null,
    accessTokenFile: join(home, 'access-token'),
    forgeConsole: null,
  }
}

function seedBuild(db: Db): number {
  const project = db
    .prepare("INSERT INTO projects (name, source, source_type, default_branch) VALUES ('demo', '/tmp/demo', 'local', 'main')")
    .run()
  return Number(
    db
      .prepare("INSERT INTO builds (project_id, platform, profile, format, status) VALUES (?, 'android', 'preview', 'apk', 'queued')")
      .run(project.lastInsertRowid).lastInsertRowid,
  )
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('updateBuild', () => {
  it('never lowers progress', () => {
    const db = openDatabase(testConfig())
    const id = seedBuild(db)
    updateBuild(db, id, { status: 'running', progress: 40, currentStep: 'compile' })
    updateBuild(db, id, { progress: 25 })
    expect(getBuild(db, id)?.progress).toBe(40)
    updateBuild(db, id, { progress: 100 })
    expect(getBuild(db, id)?.progress).toBe(100)
    db.close()
  })

  it('seeds the default settings', () => {
    const db = openDatabase(testConfig())
    const rows = db.prepare('SELECT key, value FROM settings ORDER BY key').all() as Array<{ key: string; value: string }>
    expect(rows.find((row) => row.key === 'max_concurrent_builds')?.value).toBe('1')
    expect(rows.find((row) => row.key === 'keep_failed_workspaces')?.value).toBe('0')
    db.close()
  })
})
