import { timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import multipart from '@fastify/multipart'
import fastifyStatic from '@fastify/static'
import websocket from '@fastify/websocket'
import type { AppConfig } from './config.js'
import type { Db } from './db/index.js'
import { ForgeClient } from './forge/client.js'
import type { BuildQueue } from './queue/queue.js'
import type { Secrets } from './security/crypto.js'
import type { WsHub } from './ws/hub.js'
import { artifactRoutes } from './routes/artifacts.js'
import { authRoutes } from './routes/auth.js'
import { buildRoutes } from './routes/builds.js'
import { envVarRoutes } from './routes/env-vars.js'
import { keystoreRoutes } from './routes/keystores.js'
import { projectRoutes } from './routes/projects.js'
import { settingsRoutes } from './routes/settings.js'
import { systemRoutes } from './routes/system.js'

export interface AppDeps {
  config: AppConfig
  db: Db
  queue: BuildQueue
  hub: WsHub
  secrets: Secrets
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const { config, db, queue, hub, secrets } = deps
  const forge = config.forgeConsole ? new ForgeClient(config.forgeConsole) : null
  const app = Fastify({ logger: { level: process.env.FORGELOCAL_LOG_LEVEL ?? 'info' } })

  await app.register(websocket)
  await app.register(multipart, { limits: { fileSize: 10 * 1024 * 1024, files: 1 } })

  app.addHook('onRequest', async (request, reply) => {
    const expected = config.accessToken
    if (!expected) return
    const url = request.raw.url ?? ''
    const pathname = url.split('?')[0] ?? ''
    if (/^\/api\/artifacts\/\d+\/install$/.test(pathname)) return
    if (pathname.startsWith('/api/branding/file/')) return
    if (!url.startsWith('/api') && !url.startsWith('/ws')) return
    const header = request.headers.authorization
    const query = request.query as { token?: unknown }
    const provided = header?.startsWith('Bearer ')
      ? header.slice(7)
      : typeof query.token === 'string'
        ? query.token
        : ''
    if (!safeEqual(provided, expected)) {
      return reply.code(401).send({ error: 'Jeton d’accès requis ou invalide.' })
    }
  })

  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    request.log.error(error)
    if (reply.sent) return
    const code = error.statusCode && error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 500
    reply.code(code).send({ error: error.message || 'Erreur interne du serveur.' })
  })

  await app.register(
    async (api) => {
      systemRoutes(api, config)
      authRoutes(api, forge)
      projectRoutes(api, db, forge)
      buildRoutes(api, db, config, queue, hub)
      artifactRoutes(api, db, config, secrets)
      settingsRoutes(api, db, queue, config)
      keystoreRoutes(api, db, config, secrets)
      envVarRoutes(api, db, secrets)
    },
    { prefix: '/api' },
  )

  app.get('/ws', { websocket: true }, (socket) => {
    hub.attach(socket)
  })

  if (existsSync(join(config.webDist, 'index.html'))) {
    await app.register(fastifyStatic, { root: config.webDist })
    app.setNotFoundHandler((request, reply) => {
      const url = request.raw.url ?? ''
      if (url.startsWith('/api') || url.startsWith('/ws') || (request.method !== 'GET' && request.method !== 'HEAD')) {
        return reply.code(404).send({ error: 'Route introuvable.' })
      }
      return reply.sendFile('index.html')
    })
  } else {
    app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: 'Route introuvable.' }))
  }

  return app
}
