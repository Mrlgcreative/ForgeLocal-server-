import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../app.js'
import type { AppConfig } from '../config.js'
import { openDatabase, type Db } from '../db/index.js'
import type { BuildQueue } from '../queue/queue.js'
import type { Secrets } from '../security/crypto.js'
import type { WsHub } from '../ws/hub.js'

interface Recorded {
  method: string
  url: string
  apiKey: string | undefined
  auth: string | undefined
  body: string
}

const dirs: string[] = []
let app: FastifyInstance | null = null
let db: Db | null = null
let server: Server | null = null
let remoteProjects: Array<Record<string, unknown>> = []
let requests: Recorded[] = []

function readBody(request: import('node:http').IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = ''
    request.on('data', (chunk) => (body += chunk))
    request.on('end', () => resolve(body))
  })
}

function startFakeForge(): Promise<string> {
  server = createServer((request, response) => {
    void readBody(request).then((body) => {
      const url = request.url ?? ''
      requests.push({
        method: request.method ?? '',
        url,
        apiKey: request.headers['x-api-key'] as string | undefined,
        auth: request.headers.authorization,
        body,
      })
      const json = (status: number, data: unknown) => {
        response.writeHead(status, { 'content-type': 'application/json' })
        response.end(JSON.stringify(data))
      }
      if (url.endsWith('/auth/login') && request.method === 'POST') {
        const input = JSON.parse(body) as { email: string; password: string }
        if (input.email === 'a@b.c' && input.password === 'secret') return json(200, { token: 'jwt-token' })
        return json(401, { error: 'Invalid credentials' })
      }
      if (url.endsWith('/auth/signup') && request.method === 'POST') return json(200, { ok: true })
      if (url.endsWith('/auth/me') && request.method === 'GET') {
        if (request.headers.authorization === 'Bearer jwt-token') return json(200, { id: 'u1', email: 'a@b.c' })
        return json(401, { error: 'Unauthorized' })
      }
      if (url.endsWith('/projects') && request.method === 'POST') {
        const row = JSON.parse(body) as Record<string, unknown>
        const id = `p${remoteProjects.length + 1}`
        remoteProjects.push({ id, ...row })
        return json(201, { data: { id, ...row } })
      }
      if (/\/projects\/[^/]+$/.test(url) && request.method === 'DELETE') {
        const id = url.split('/').pop()
        remoteProjects = remoteProjects.filter((row) => row.id !== id)
        return json(200, { ok: true })
      }
      return json(404, { error: 'Not found' })
    })
  })
  return new Promise((resolve) => {
    server!.listen(0, '127.0.0.1', () => {
      const address = server!.address()
      if (!address || typeof address === 'string') throw new Error('Adresse du faux ForgeConsole introuvable.')
      resolve(`http://127.0.0.1:${address.port}`)
    })
  })
}

function testConfig(baseUrl: string): AppConfig {
  const home = mkdtempSync(join(tmpdir(), 'forgelocal-forge-'))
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
    forgeConsole: { baseUrl, projectKey: 'localbuilder-xffd', apiKey: 'test-key' },
  }
}

async function createApp(baseUrl: string): Promise<FastifyInstance> {
  const config = testConfig(baseUrl)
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

async function login(instance: FastifyInstance): Promise<string> {
  const response = await instance.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email: 'a@b.c', password: 'secret' },
  })
  expect(response.statusCode).toBe(200)
  const cookie = response.headers['set-cookie']
  expect(typeof cookie).toBe('string')
  return (cookie as string).split(';')[0]!
}

beforeEach(async () => {
  remoteProjects = []
  requests = []
})

afterEach(async () => {
  await app?.close()
  db?.close()
  app = null
  db = null
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
  server = null
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('ForgeConsole', () => {
  it('logs in with the session cookie and rejects bad credentials', async () => {
    const instance = await createApp(await startFakeForge())
    const status = await instance.inject({ method: 'GET', url: '/api/auth/status' })
    expect(status.json()).toEqual({ configured: true, user: null })

    const bad = await instance.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'a@b.c', password: 'wrong' },
    })
    expect(bad.statusCode).toBe(401)

    const cookie = await login(instance)
    const me = await instance.inject({
      method: 'GET',
      url: '/api/auth/status',
      headers: { cookie },
    })
    expect(me.json()).toEqual({ configured: true, user: { id: 'u1', email: 'a@b.c' } })

    const stale = await instance.inject({
      method: 'GET',
      url: '/api/auth/status',
      headers: { cookie: 'forgelocal_session=stale' },
    })
    expect(stale.json()).toEqual({ configured: true, user: null })
    expect(String(stale.headers['set-cookie'])).toContain('Max-Age=0')
  })

  it('renvoie une erreur claire quand ForgeConsole est injoignable', async () => {
    const instance = await createApp('http://127.0.0.1:1')
    const response = await instance.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'a@b.c', password: 'secret' },
    })
    expect(response.statusCode).toBe(502)
    expect((response.json() as { error: string }).error).toContain('injoignable')
  })

  it('mirrors project creation and deletion to ForgeConsole', async () => {
    const instance = await createApp(await startFakeForge())
    const cookie = await login(instance)

    const created = await instance.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { cookie },
      payload: { name: 'synced', source: 'https://example.com/repo.git' },
    })
    expect(created.statusCode).toBe(201)
    expect(remoteProjects).toHaveLength(1)
    expect(remoteProjects[0]).toMatchObject({
      owner_id: 'u1',
      local_id: 1,
      name: 'synced',
      source_type: 'git',
    })
    const insert = requests.find((entry) => entry.method === 'POST' && entry.url.endsWith('/projects'))
    expect(insert?.apiKey).toBe('test-key')
    const local = db!.prepare('SELECT forge_id FROM projects WHERE name = ?').get('synced') as {
      forge_id: string | null
    }
    expect(local.forge_id).toBe('p1')

    const removed = await instance.inject({
      method: 'DELETE',
      url: '/api/projects/1',
      headers: { cookie },
    })
    expect(removed.statusCode).toBe(204)
    expect(remoteProjects).toHaveLength(0)
  })

  it('requires a session for project mutations and backfills legacy projects', async () => {
    const instance = await createApp(await startFakeForge())
    db!
      .prepare(
        "INSERT INTO projects (name, source, source_type, default_branch) VALUES ('legacy', 'https://example.com/legacy.git', 'git', 'main')",
      )
      .run()

    const denied = await instance.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { name: 'nope', source: 'https://example.com/nope.git' },
    })
    expect(denied.statusCode).toBe(401)

    const cookie = await login(instance)
    const list = await instance.inject({
      method: 'GET',
      url: '/api/projects',
      headers: { cookie },
    })
    expect(list.statusCode).toBe(200)
    expect(remoteProjects.some((row) => row.name === 'legacy' && row.owner_id === 'u1')).toBe(true)
    const row = db!.prepare("SELECT forge_id FROM projects WHERE name = 'legacy'").get() as {
      forge_id: string | null
    }
    expect(row.forge_id).toBeTruthy()
  })
})
