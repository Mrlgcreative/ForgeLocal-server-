import type { FastifyInstance } from 'fastify'
import type { EnvVar } from '@forgelocal/shared'
import type { Db } from '../db/index.js'
import { getProject } from '../db/index.js'
import { fail } from '../lib/http.js'
import type { Secrets } from '../security/crypto.js'

const MASK = '••••••••'
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

interface EnvVarRow {
  id: number
  project_id: number
  profile: string | null
  name: string
  value_enc: string
}

function toEnvVar(row: EnvVarRow): EnvVar {
  return {
    id: row.id,
    projectId: row.project_id,
    profile: row.profile,
    name: row.name,
    maskedValue: MASK,
  }
}

/** Decrypted name/value pairs for a build, used by the worker only. */
export function envVarsForBuild(
  db: Db,
  secrets: Secrets,
  projectId: number,
  profile: string,
): Array<{ name: string; value: string }> {
  const rows = db
    .prepare(
      `SELECT * FROM env_vars WHERE project_id = ? AND (profile IS NULL OR profile = ?) ORDER BY name`,
    )
    .all(projectId, profile) as EnvVarRow[]
  return rows.map((row) => ({ name: row.name, value: secrets.decrypt(row.value_enc) }))
}

export function envVarRoutes(app: FastifyInstance, db: Db, secrets: Secrets): void {
  app.get<{ Querystring: { project?: string; profile?: string } }>(
    '/env-vars',
    async (request, reply): Promise<EnvVar[] | void> => {
      const wheres: string[] = []
      const params: unknown[] = []
      if (request.query.project) {
        const projectId = Number(request.query.project)
        if (!Number.isInteger(projectId) || projectId <= 0) {
          return fail(reply, 400, 'Projet invalide.')
        }
        wheres.push('project_id = ?')
        params.push(projectId)
      }
      if (request.query.profile) {
        wheres.push('(profile IS NULL OR profile = ?)')
        params.push(request.query.profile)
      }
      const rows = db
        .prepare(
          `SELECT * FROM env_vars ${wheres.length > 0 ? `WHERE ${wheres.join(' AND ')}` : ''} ORDER BY project_id, name`,
        )
        .all(...params) as EnvVarRow[]
      return rows.map(toEnvVar)
    },
  )

  app.post<{
    Body: { projectId?: unknown; profile?: unknown; name?: unknown; value?: unknown }
  }>('/env-vars', async (request, reply) => {
    const body = request.body ?? {}
    const projectId = Number(body.projectId)
    if (!Number.isInteger(projectId) || projectId <= 0) {
      return fail(reply, 400, 'Projet invalide.')
    }
    if (!getProject(db, projectId)) return fail(reply, 404, 'Projet introuvable.')
    if (typeof body.name !== 'string' || !NAME.test(body.name)) {
      return fail(reply, 400, 'Le nom doit commencer par une lettre et ne contenir que des lettres, chiffres ou underscores.')
    }
    if (typeof body.value !== 'string' || body.value.length === 0) {
      return fail(reply, 400, 'La valeur est obligatoire.')
    }
    const profile =
      body.profile === undefined || body.profile === null || body.profile === ''
        ? null
        : body.profile
    if (profile !== null && typeof profile !== 'string') {
      return fail(reply, 400, 'Profil invalide.')
    }
    try {
      const info = db
        .prepare(
          'INSERT INTO env_vars (project_id, profile, name, value_enc) VALUES (?, ?, ?, ?)',
        )
        .run(projectId, profile, body.name, secrets.encrypt(body.value))
      const row = db
        .prepare('SELECT * FROM env_vars WHERE id = ?')
        .get(Number(info.lastInsertRowid)) as EnvVarRow
      return reply.code(201).send(toEnvVar(row))
    } catch (error) {
      if (String((error as Error).message).includes('UNIQUE')) {
        return fail(reply, 409, 'Cette variable existe déjà pour ce projet et ce profil.')
      }
      throw error
    }
  })

  app.delete<{ Params: { id: string } }>('/env-vars/:id', async (request, reply) => {
    const id = Number(request.params.id)
    if (!Number.isInteger(id) || id <= 0) return fail(reply, 404, 'Variable introuvable.')
    const info = db.prepare('DELETE FROM env_vars WHERE id = ?').run(id)
    if (info.changes === 0) return fail(reply, 404, 'Variable introuvable.')
    return reply.code(204).send()
  })
}
