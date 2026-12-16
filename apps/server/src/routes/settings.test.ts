import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { afterEach, describe, expect, it } from 'vitest'
import { buildApp } from '../app.js'
import type { AppConfig } from '../config.js'
import { openDatabase, type Db } from '../db/index.js'
import type { BuildQueue } from '../queue/queue.js'
import type { Secrets } from '../security/crypto.js'
import type { WsHub } from '../ws/hub.js'

const dirs: string[] = []
let app: FastifyInstance | null = null
let db: Db | null = null

function testConfig(): AppConfig {
  const home = mkdtempSync(join(tmpdir(), 'forgelocal-branding-'))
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

async function createApp(): Promise<FastifyInstance> {
  const config = testConfig()
  db = openDatabase(config)
  app = await buildApp({
    config,
    db,
    queue: { enqueue() {} } as unknown as BuildQueue,
    hub: {} as WsHub,
    secrets: {} as Secrets,
  })
  return app
}

function multipart(boundary: string, filename: string, content: string): Buffer {
  return Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: image/svg+xml\r\n\r\n${content}\r\n--${boundary}--\r\n`,
  )
}

function upload(app: FastifyInstance, kind: string, filename: string, content: string) {
  const boundary = 'forgelocal-branding-test'
  return app.inject({
    method: 'POST',
    url: `/api/branding?kind=${kind}`,
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: multipart(boundary, filename, content),
  })
}

afterEach(async () => {
  await app?.close()
  db?.close()
  app = null
  db = null
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('branding', () => {
  it('uploads, serves and removes a logo', async () => {
    const instance = await createApp()
    const response = await upload(
      instance,
      'logo',
      'logo.svg',
      '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
    )
    expect(response.statusCode).toBe(201)
    const { logoUrl } = response.json()
    expect(logoUrl).toMatch(/^\/api\/branding\/file\/logo/)

    const file = await instance.inject({ method: 'GET', url: logoUrl })
    expect(file.statusCode).toBe(200)
    expect(file.headers['content-type']).toContain('image/svg+xml')
    expect(file.body).toContain('<svg')

    const removed = await instance.inject({ method: 'DELETE', url: '/api/branding/logo' })
    expect(removed.json()).toEqual({ logoUrl: null, faviconUrl: null })
    expect((await instance.inject({ method: 'GET', url: logoUrl })).statusCode).toBe(404)
  })

  it('rejects unsupported formats', async () => {
    const instance = await createApp()
    const response = await upload(instance, 'favicon', 'favicon.txt', 'nope')
    expect(response.statusCode).toBe(400)
  })
})
