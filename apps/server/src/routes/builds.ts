import type { FastifyInstance } from 'fastify'
import type { BuildList, BuildStatus, BuildWithProject } from '@forgelocal/shared'
import type { Db } from '../db/index.js'
import { getBuild, getBuildWithProject, getProject, toBuildWithProject, type BuildRow } from '../db/index.js'
import { fail } from '../lib/http.js'
import { getKeystoreRow } from './keystores.js'
import { logFilePath, readLogText } from '../worker/logs.js'
import type { AppConfig } from '../config.js'
import type { BuildQueue } from '../queue/queue.js'
import { readEasProfilesForProject } from '../worker/eas.js'
import { isSafeBranch } from '../worker/git.js'
import type { WsHub } from '../ws/hub.js'

const STATUSES: BuildStatus[] = ['queued', 'running', 'success', 'failed', 'cancelled']

interface NewBuildBody {
  projectId?: unknown
  profile?: unknown
  format?: unknown
  platform?: unknown
  branch?: unknown
  cleanCache?: unknown
  keystoreId?: unknown
}

interface ListQuery {
  project?: string
  status?: string
  from?: string
  to?: string
  page?: string
  limit?: string
}

function positiveInt(value: string | undefined, fallback: number, max: number): number {
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, max) : fallback
}

function insertBuild(
  db: Db,
  data: {
    projectId: number
    profile: string
    format: 'apk' | 'aab'
    branch: string | null
    keystoreId: number | null
    cleanCache: boolean
  },
): BuildWithProject {
  const info = db
    .prepare(
      `INSERT INTO builds (project_id, platform, profile, format, branch, keystore_id, clean_cache, status)
       VALUES (?, 'android', ?, ?, ?, ?, ?, 'queued')`,
    )
    .run(
      data.projectId,
      data.profile,
      data.format,
      data.branch,
      data.keystoreId,
      data.cleanCache ? 1 : 0,
    )
  return getBuildWithProject(db, Number(info.lastInsertRowid)) as BuildWithProject
}

export function buildRoutes(
  app: FastifyInstance,
  db: Db,
  config: AppConfig,
  queue: BuildQueue,
  hub: WsHub,
): void {
  app.post<{ Body: NewBuildBody }>('/builds', async (request, reply) => {
    const body = request.body ?? {}
    const projectId = Number(body.projectId)
    if (!Number.isInteger(projectId) || projectId <= 0) return fail(reply, 400, 'Projet invalide.')
    const project = getProject(db, projectId)
    if (!project) return fail(reply, 404, 'Projet introuvable.')

    if (body.platform === 'ios') return fail(reply, 400, 'Un build iOS nécessite un Mac : non disponible sur cette machine.')
    if (body.platform !== undefined && body.platform !== 'android') {
      return fail(reply, 400, 'Plateforme invalide.')
    }
    if (typeof body.profile !== 'string' || body.profile.length === 0) {
      return fail(reply, 400, 'Le profil de build est obligatoire.')
    }
    if (body.format !== 'apk' && body.format !== 'aab') {
      return fail(reply, 400, 'Le format doit être « apk » ou « aab ».')
    }
    const branch = body.branch === undefined || body.branch === null || body.branch === '' ? null : body.branch
    if (branch !== null && (typeof branch !== 'string' || !isSafeBranch(branch))) {
      return fail(reply, 400, 'Nom de branche invalide.')
    }
    if (body.cleanCache !== undefined && typeof body.cleanCache !== 'boolean') {
      return fail(reply, 400, 'Le champ cleanCache doit être un booléen.')
    }

    let keystoreId: number | null = null
    if (body.keystoreId !== undefined && body.keystoreId !== null) {
      const parsed = Number(body.keystoreId)
      const keystore =
        Number.isInteger(parsed) && parsed > 0 ? getKeystoreRow(db, parsed) : null
      if (!keystore) return fail(reply, 404, 'Keystore introuvable.')
      if (keystore.project_id !== null && keystore.project_id !== projectId) {
        return fail(reply, 400, 'Ce keystore appartient à un autre projet.')
      }
      keystoreId = keystore.id
    }

    let profiles
    try {
      profiles = await readEasProfilesForProject(project, branch)
    } catch (error) {
      return fail(reply, 400, (error as Error).message)
    }
    const profile = profiles.find((entry) => entry.name === body.profile)
    if (!profile) {
      return fail(reply, 400, `Le profil « ${body.profile} » n’existe pas dans eas.json.`)
    }
    if (profile.format !== body.format) {
      return fail(
        reply,
        400,
        `Le profil « ${profile.name} » produit un ${profile.format.toUpperCase()} : choisissez ce format.`,
      )
    }
    if (profile.name === 'production' && keystoreId === null) {
      return fail(reply, 400, 'Un keystore est requis pour un profil production.')
    }

    const build = insertBuild(db, {
      projectId,
      profile: profile.name,
      format: body.format,
      branch,
      keystoreId,
      cleanCache: body.cleanCache === true,
    })
    hub.statusFor(build)
    queue.enqueue()
    return reply.code(201).send(build)
  })

  app.get<{ Querystring: ListQuery }>('/builds', async (request): Promise<BuildList> => {
    const query = request.query
    const wheres: string[] = []
    const params: unknown[] = []

    if (query.project) {
      const projectId = Number(query.project)
      if (!Number.isInteger(projectId) || projectId <= 0) return { builds: [], total: 0 }
      wheres.push('b.project_id = ?')
      params.push(projectId)
    }
    if (query.status) {
      const statuses = query.status.split(',').filter((value): value is BuildStatus => STATUSES.includes(value as BuildStatus))
      if (statuses.length > 0) {
        wheres.push(`b.status IN (${statuses.map(() => '?').join(', ')})`)
        params.push(...statuses)
      }
    }
    if (query.from) {
      wheres.push('b.created_at >= ?')
      params.push(query.from)
    }
    if (query.to) {
      wheres.push('b.created_at <= ?')
      params.push(query.to)
    }
    const where = wheres.length > 0 ? `WHERE ${wheres.join(' AND ')}` : ''
    const limit = positiveInt(query.limit, 20, 100)
    const page = positiveInt(query.page, 1, 100_000)
    const offset = (page - 1) * limit

    const total = (db.prepare(`SELECT COUNT(*) AS count FROM builds b ${where}`).get(...params) as { count: number })
      .count
    const rows = db
      .prepare(
        `SELECT b.*, p.name AS project_name FROM builds b JOIN projects p ON p.id = b.project_id
         ${where} ORDER BY b.id DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as BuildRow[]

    return { builds: rows.map(toBuildWithProject), total }
  })

  app.get<{ Params: { id: string } }>('/builds/:id', async (request, reply) => {
    const id = Number(request.params.id)
    const build = Number.isInteger(id) ? getBuildWithProject(db, id) : null
    if (!build) return fail(reply, 404, 'Build introuvable.')
    return build
  })

  app.post<{ Params: { id: string } }>('/builds/:id/cancel', async (request, reply) => {
    const id = Number(request.params.id)
    const build = Number.isInteger(id) ? getBuild(db, id) : null
    if (!build) return fail(reply, 404, 'Build introuvable.')
    if (build.status !== 'queued' && build.status !== 'running') {
      return fail(reply, 409, 'Ce build est déjà terminé.')
    }
    if (!queue.cancel(build.id)) return fail(reply, 409, 'Ce build ne peut pas être annulé.')
    return getBuildWithProject(db, build.id)
  })

  app.post<{ Params: { id: string } }>('/builds/:id/retry', async (request, reply) => {
    const id = Number(request.params.id)
    const original = Number.isInteger(id) ? getBuild(db, id) : null
    if (!original) return fail(reply, 404, 'Build introuvable.')
    if (original.status === 'queued' || original.status === 'running') {
      return fail(reply, 409, 'Ce build est encore en attente ou en cours.')
    }
    const build = insertBuild(db, {
      projectId: original.projectId,
      profile: original.profile,
      format: original.format,
      branch: original.branch,
      keystoreId: original.keystoreId,
      cleanCache: original.cleanCache,
    })
    hub.statusFor(build)
    queue.enqueue()
    return reply.code(201).send(build)
  })

  app.get<{ Params: { id: string } }>('/builds/:id/log', async (request, reply) => {
    const id = Number(request.params.id)
    const build = Number.isInteger(id) ? getBuild(db, id) : null
    if (!build) return fail(reply, 404, 'Build introuvable.')
    const file = build.logPath ?? logFilePath(config, build.id)
    const text = readLogText(file)
    if (text.length === 0 && build.status === 'queued') return fail(reply, 404, 'Aucun log pour ce build.')
    return reply.type('text/plain; charset=utf-8').send(text)
  })
}

